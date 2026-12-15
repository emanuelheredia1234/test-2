export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/**
 * Where content of `content` size is drawn inside `box` with `object-fit: contain` (centred, letterboxed).
 * Works on transformed boxes too, since getBoundingClientRect() already includes CSS transforms.
 */
export function containRect(box: Rect, content: Size): Rect {
  if (content.width <= 0 || content.height <= 0 || box.width <= 0 || box.height <= 0) return { ...box };
  const scale = Math.min(box.width / content.width, box.height / content.height);
  const width = content.width * scale;
  const height = content.height * scale;
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
  };
}

/**
 * Client (CSS px of the dashboard) → browser viewport CSS px, which is what the live protocol expects.
 * `frame` is the decoded frame size (the canvas' intrinsic size); the frame always shows the whole viewport,
 * possibly scaled, so the mapping is linear over the drawn area. Returns null outside the drawn frame unless
 * `clamp` is set (drags that leave the picture keep their last edge position).
 */
export function clientToViewport(
  client: Point,
  element: Rect,
  frame: Size,
  viewport: Size,
  clamp = false,
): Point | null {
  const drawn = containRect(element, frame.width > 0 ? frame : viewport);
  if (drawn.width <= 0 || drawn.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return null;
  let fx = (client.x - drawn.left) / drawn.width;
  let fy = (client.y - drawn.top) / drawn.height;
  const inside = fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1;
  if (!inside && !clamp) return null;
  fx = Math.min(1, Math.max(0, fx));
  fy = Math.min(1, Math.max(0, fy));
  return {
    x: Math.min(viewport.width - 1, Math.round(fx * viewport.width)),
    y: Math.min(viewport.height - 1, Math.round(fy * viewport.height)),
  };
}

/** Viewport CSS px per on-screen CSS px (how far the remote page moves for one pixel of finger travel). */
export function viewportPerClientPx(element: Rect, frame: Size, viewport: Size): number {
  const drawn = containRect(element, frame.width > 0 ? frame : viewport);
  return drawn.width > 0 ? viewport.width / drawn.width : 1;
}

/** Viewport point → percentage position inside the drawn frame (for overlays laid over the canvas box). */
export function viewportToPercent(point: Point, viewport: Size): { left: number; top: number } {
  return {
    left: viewport.width > 0 ? (point.x / viewport.width) * 100 : 0,
    top: viewport.height > 0 ? (point.y / viewport.height) * 100 : 0,
  };
}

/** Converts a WheelEvent delta into pixels whatever its deltaMode (0 px, 1 lines, 2 pages). */
export function wheelDeltaPx(delta: number, mode: number, pageHeight: number): number {
  if (mode === 1) return delta * 40;
  if (mode === 2) return delta * pageHeight;
  return delta;
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
