import {
  useCallback,
  useEffect,
  useRef,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type { LiveClientMessage, MouseButton } from '../../../../shared/api';
import { clientToViewport, distance, viewportPerClientPx, wheelDeltaPx, type Point, type Size } from '../../lib/coords';
import { isReservedShortcut, keyMessage, modifiersOf } from '../../lib/keys';
import { pinchZoom, type PinchStart, type Zoom } from '../../lib/zoom';

/** Finger travel (CSS px) before a touch counts as a scroll instead of a tap. */
const TAP_SLOP = 10;
/** Mouse travel before a press becomes a drag (text selection, sliders). */
const DRAG_SLOP = 4;
const DOUBLE_CLICK_MS = 400;
const ESCAPE_TWICE_MS = 600;

type Gesture =
  | { kind: 'touch'; id: number; start: Point; last: Point; lastT: number; scrolling: boolean; vx: number; vy: number }
  | { kind: 'mouse'; id: number; button: MouseButton; start: Point; dragging: boolean; modifiers: number }
  | { kind: 'pinch'; start: PinchStart };

const BUTTONS: Record<number, MouseButton> = { 0: 'left', 1: 'middle', 2: 'right' };

export interface StageInputOptions {
  /** Input is forwarded only while the owner holds control. */
  enabled: boolean;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** The un-zoomed box the stage is clipped to (for pinch maths). */
  boxRef: RefObject<HTMLDivElement | null>;
  viewport: Size;
  send: (msg: LiveClientMessage) => boolean;
  zoom: Zoom;
  setZoom: (z: Zoom) => void;
  /** Visual confirmation of a click, in viewport px. */
  onClickFeedback?: (p: Point) => void;
  /** Escape pressed twice: give keyboard focus back to the page. */
  onEscapeFocus?: () => void;
}

/**
 * Turns pointer/touch/wheel/keyboard input on the live view into /ws/live messages in viewport coordinates:
 * touch tap = click, one-finger drag = scroll (with momentum), two fingers = local pinch zoom/pan; mouse
 * click/drag/double-click/right-click, wheel and physical keys pass straight through.
 */
export function useStageInput(opts: StageInputOptions) {
  const optsRef = useRef(opts);
  useEffect(() => {
    optsRef.current = opts;
  });
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  const wheel = useRef<{ dx: number; dy: number; at: Point } | null>(null);
  const move = useRef<Point | null>(null);
  const frame = useRef<number | null>(null);
  const momentum = useRef<number | null>(null);
  const lastClick = useRef<{ p: Point; t: number } | null>(null);
  const lastEscape = useRef(0);

  const toViewport = useCallback((clientX: number, clientY: number, clamp = false): Point | null => {
    const { canvasRef, viewport } = optsRef.current;
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const frameSize = canvas.width > 0 ? { width: canvas.width, height: canvas.height } : viewport;
    return clientToViewport({ x: clientX, y: clientY }, rect, frameSize, viewport, clamp);
  }, []);

  const scale = useCallback((): number => {
    const { canvasRef, viewport } = optsRef.current;
    const canvas = canvasRef.current;
    if (!canvas) return 1;
    const frameSize = canvas.width > 0 ? { width: canvas.width, height: canvas.height } : viewport;
    return viewportPerClientPx(canvas.getBoundingClientRect(), frameSize, viewport);
  }, []);

  const flush = useCallback(() => {
    frame.current = null;
    const { send } = optsRef.current;
    if (wheel.current) {
      const w = wheel.current;
      wheel.current = null;
      if (Math.abs(w.dx) >= 0.5 || Math.abs(w.dy) >= 0.5) {
        send({ type: 'wheel', x: w.at.x, y: w.at.y, deltaX: Math.round(w.dx), deltaY: Math.round(w.dy) });
      }
    }
    if (move.current) {
      const p = move.current;
      move.current = null;
      send({ type: 'mouse', action: 'move', x: p.x, y: p.y });
    }
  }, []);

  const schedule = useCallback(() => {
    if (frame.current === null) frame.current = requestAnimationFrame(flush);
  }, [flush]);

  const queueWheel = useCallback(
    (at: Point, dx: number, dy: number) => {
      const w = wheel.current ?? { dx: 0, dy: 0, at };
      wheel.current = { dx: w.dx + dx, dy: w.dy + dy, at };
      schedule();
    },
    [schedule],
  );

  const stopMomentum = useCallback(() => {
    if (momentum.current !== null) cancelAnimationFrame(momentum.current);
    momentum.current = null;
  }, []);

  useEffect(
    () => () => {
      stopMomentum();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [stopMomentum],
  );

  const boxPoint = (clientX: number, clientY: number): Point => {
    const box = optsRef.current.boxRef.current?.getBoundingClientRect();
    return { x: clientX - (box?.left ?? 0), y: clientY - (box?.top ?? 0) };
  };

  const startPinch = () => {
    const pts = [...pointers.current.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    gesture.current = {
      kind: 'pinch',
      start: { zoom: optsRef.current.zoom, mid: boxPoint((a.x + b.x) / 2, (a.y + b.y) / 2), dist: distance(a, b) },
    };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    stopMomentum();
    const { enabled } = optsRef.current;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.pointerType === 'touch') {
      if (pointers.current.size >= 2) {
        startPinch();
        return;
      }
      if (!enabled) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const p = { x: e.clientX, y: e.clientY };
      gesture.current = { kind: 'touch', id: e.pointerId, start: p, last: p, lastT: e.timeStamp, scrolling: false, vx: 0, vy: 0 };
      return;
    }
    if (!enabled) return;
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    gesture.current = {
      kind: 'mouse',
      id: e.pointerId,
      button: BUTTONS[e.button] ?? 'left',
      start: { x: e.clientX, y: e.clientY },
      dragging: false,
      modifiers: modifiersOf(e),
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const { enabled, send } = optsRef.current;

    if (g?.kind === 'pinch') {
      const pts = [...pointers.current.values()];
      if (pts.length < 2) return;
      const [a, b] = pts;
      const box = optsRef.current.boxRef.current;
      if (!box) return;
      optsRef.current.setZoom(
        pinchZoom(g.start, boxPoint((a.x + b.x) / 2, (a.y + b.y) / 2), distance(a, b), box.clientWidth, box.clientHeight),
      );
      return;
    }
    if (!enabled) return;

    if (g?.kind === 'touch' && g.id === e.pointerId) {
      const p = { x: e.clientX, y: e.clientY };
      if (!g.scrolling && distance(p, g.start) > TAP_SLOP) g.scrolling = true;
      if (g.scrolling) {
        const k = scale();
        const dt = Math.max(1, e.timeStamp - g.lastT);
        const dx = (g.last.x - p.x) * k;
        const dy = (g.last.y - p.y) * k;
        g.vx = 0.8 * (dx / dt) + 0.2 * g.vx;
        g.vy = 0.8 * (dy / dt) + 0.2 * g.vy;
        const at = toViewport(p.x, p.y, true);
        if (at) queueWheel(at, dx, dy);
      }
      g.last = p;
      g.lastT = e.timeStamp;
      return;
    }

    if (g?.kind === 'mouse' && g.id === e.pointerId) {
      const p = toViewport(e.clientX, e.clientY, true);
      if (!p) return;
      if (!g.dragging && distance({ x: e.clientX, y: e.clientY }, g.start) > DRAG_SLOP) {
        g.dragging = true;
        const from = toViewport(g.start.x, g.start.y, true);
        if (from) {
          send({ type: 'mouse', action: 'move', x: from.x, y: from.y });
          send({ type: 'mouse', action: 'down', x: from.x, y: from.y, button: g.button, modifiers: g.modifiers || undefined });
        }
      }
      move.current = p;
      schedule();
      return;
    }

    if (!g && e.pointerType === 'mouse') {
      // Hover, so menus and tooltips on the page react.
      const p = toViewport(e.clientX, e.clientY);
      if (p) {
        move.current = p;
        schedule();
      }
    }
  };

  const runMomentum = (vx: number, vy: number, at: Point) => {
    let x = vx;
    let y = vy;
    const step = () => {
      x *= 0.92;
      y *= 0.92;
      if (Math.hypot(x, y) < 0.05) {
        momentum.current = null;
        return;
      }
      queueWheel(at, x * 16, y * 16);
      momentum.current = requestAnimationFrame(step);
    };
    momentum.current = requestAnimationFrame(step);
  };

  const endPointer = (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    const { send, onClickFeedback } = optsRef.current;
    if (!g) return;

    if (g.kind === 'pinch') {
      if (pointers.current.size < 2) gesture.current = null;
      return;
    }
    if (g.id !== e.pointerId) return;
    gesture.current = null;
    if (cancelled) {
      if (g.kind === 'mouse' && g.dragging) {
        const p = toViewport(e.clientX, e.clientY, true);
        if (p) send({ type: 'mouse', action: 'up', x: p.x, y: p.y, button: g.button });
      }
      return;
    }

    if (g.kind === 'touch') {
      if (g.scrolling) {
        const at = toViewport(g.last.x, g.last.y, true);
        if (at && Math.hypot(g.vx, g.vy) > 0.3) runMomentum(g.vx, g.vy, at);
        return;
      }
      const p = toViewport(g.start.x, g.start.y);
      if (p) {
        send({ type: 'mouse', action: 'click', x: p.x, y: p.y, button: 'left' });
        onClickFeedback?.(p);
      }
      return;
    }

    const p = toViewport(e.clientX, e.clientY, true);
    if (!p) return;
    if (g.dragging) {
      send({ type: 'mouse', action: 'up', x: p.x, y: p.y, button: g.button, modifiers: g.modifiers || undefined });
      return;
    }
    const now = e.timeStamp;
    const prev = lastClick.current;
    const isDouble = g.button === 'left' && prev !== null && now - prev.t < DOUBLE_CLICK_MS && distance(prev.p, p) < 8;
    send({
      type: 'mouse',
      action: isDouble ? 'dblclick' : 'click',
      x: p.x,
      y: p.y,
      button: g.button,
      modifiers: g.modifiers || undefined,
    });
    lastClick.current = isDouble ? null : { p, t: now };
    onClickFeedback?.(p);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLElement>) => endPointer(e, false);
  const onPointerCancel = (e: ReactPointerEvent<HTMLElement>) => endPointer(e, true);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    const { enabled, send, onEscapeFocus } = optsRef.current;
    if (!enabled || isReservedShortcut(e)) return;
    if (e.key === 'Escape') {
      const now = e.timeStamp;
      if (now - lastEscape.current < ESCAPE_TWICE_MS) {
        lastEscape.current = 0;
        e.preventDefault();
        onEscapeFocus?.();
        return;
      }
      lastEscape.current = now;
    }
    const msg = keyMessage(e, 'down');
    if (!msg) return;
    e.preventDefault();
    send(msg);
  };

  const onKeyUp = (e: ReactKeyboardEvent<HTMLElement>) => {
    const { enabled, send } = optsRef.current;
    if (!enabled || isReservedShortcut(e)) return;
    const msg = keyMessage(e, 'up');
    if (!msg) return;
    e.preventDefault();
    send(msg);
  };

  const onPaste = (e: ReactClipboardEvent<HTMLElement>) => {
    const { enabled, send } = optsRef.current;
    if (!enabled) return;
    const text = e.clipboardData.getData('text/plain');
    if (text) {
      e.preventDefault();
      send({ type: 'text', text });
    }
  };

  /** Wheel needs a non-passive native listener so the dashboard itself does not scroll. */
  const attachWheel = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      const onWheel = (e: WheelEvent) => {
        if (!optsRef.current.enabled || e.ctrlKey) return; // ctrl+wheel = browser zoom, leave it alone
        const p = toViewport(e.clientX, e.clientY, true);
        if (!p) return;
        e.preventDefault();
        const page = optsRef.current.viewport.height;
        queueWheel(p, wheelDeltaPx(e.deltaX, e.deltaMode, page), wheelDeltaPx(e.deltaY, e.deltaMode, page));
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    },
    [queueWheel, toViewport],
  );

  return {
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onKeyDown,
      onKeyUp,
      onPaste,
      onContextMenu: (e: ReactMouseEvent) => {
        if (optsRef.current.enabled) e.preventDefault();
      },
    },
    attachWheel,
  };
}
