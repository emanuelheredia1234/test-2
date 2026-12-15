import { Minimize2, MousePointer2, RefreshCw, RotateCw, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { BrowserStatus } from '../../../../shared/types';
import { api } from '../../lib/api';
import type { Point } from '../../lib/coords';
import { viewportToPercent } from '../../lib/coords';
import { cx } from '../../lib/cx';
import { useAsyncAction } from '../../lib/hooks';
import { live, useLive } from '../../lib/live';
import { truncate } from '../../lib/format';
import type { Zoom } from '../../lib/zoom';
import { Button } from '../ui/Button';
import type { LiveStream } from './useLiveStream';
import { useStageInput } from './useStageInput';

const CURSOR_MS = 3500;

function AgentCursor({ viewport }: { viewport: { width: number; height: number } }) {
  const action = useLive((s) => s.lastAction);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!action) return;
    const left = action.at + CURSOR_MS - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => setTick((n) => n + 1), left);
    return () => clearTimeout(t);
  }, [action]);
  if (!action || action.x === null || action.y === null || Date.now() - action.at > CURSOR_MS) return null;
  const pos = viewportToPercent({ x: action.x, y: action.y }, viewport);
  const rightSide = pos.left > 60;
  return (
    <div
      className="pointer-events-none absolute z-10 animate-fade transition-[left,top] duration-300 ease-out"
      style={{ left: `${pos.left}%`, top: `${pos.top}%` }}
      aria-hidden
    >
      <MousePointer2 className="-ml-0.5 -mt-0.5 size-6 fill-[var(--rm-accent)] text-white drop-shadow" strokeWidth={1.5} />
      {action.label ? (
        <span
          className={cx(
            'absolute top-5 max-w-[14rem] truncate rounded-md bg-[#111]/85 px-2 py-1 text-xs font-medium text-white',
            rightSide ? 'right-2' : 'left-4',
          )}
        >
          {truncate(action.label, 60)}
        </span>
      ) : null}
    </div>
  );
}

function StatusOverlay({ stream, browser }: { stream: LiveStream; browser: BrowserStatus | null }) {
  const restart = useAsyncAction(async () => live.setBrowser(await api.browser.restart()), {
    errorPrefix: 'Could not restart the browser',
  });
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (stream.state !== 'reconnecting') return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [stream.state]);

  if (stream.frame && stream.state === 'reconnecting') {
    const secs = stream.retryAt ? Math.max(0, Math.ceil((stream.retryAt - now) / 1000)) : 0;
    return (
      <div className="absolute inset-x-0 top-0 z-20 flex justify-center p-2" role="status" aria-live="polite">
        <span className="inline-flex items-center gap-2 rounded-full bg-[#111]/85 py-1 pl-3 pr-1 text-sm text-white">
          <WifiOff className="size-4" aria-hidden />
          {secs > 0 ? `Reconnecting in ${secs} s` : 'Reconnecting…'}
          <button
            type="button"
            onClick={stream.retryNow}
            className="min-h-9 rounded-full px-3 font-semibold text-white hover:bg-white/15 pointer-coarse:min-h-11"
          >
            Retry now
          </button>
        </span>
      </div>
    );
  }
  if (stream.frame) return null;

  let text = 'Connecting to the browser…';
  let error: string | null = null;
  if (stream.state === 'reconnecting') text = 'Cannot reach the browser view. Retrying…';
  else if (browser && !browser.running) {
    if (browser.lastError) {
      text = 'The browser is not running';
      error = browser.lastError;
    } else {
      text = 'Starting the browser…';
    }
  }
  return (
    <div className="absolute inset-0 z-20 grid place-items-center p-4 text-center text-white/85" role="status" aria-live="polite">
      <div className="flex max-w-sm flex-col items-center gap-2">
        <span className="h-1 w-24 overflow-hidden rounded-full bg-white/15">
          {!error ? <span className="block h-full w-1/3 animate-pulse rounded-full bg-white/60" /> : null}
        </span>
        <p className="text-sm font-medium">{text}</p>
        {error ? <p className="text-xs text-white/70">{truncate(error, 220)}</p> : null}
        {error ? (
          <Button size="sm" icon={RotateCw} loading={restart.busy} onClick={() => void restart.run()}>
            Restart browser
          </Button>
        ) : stream.state === 'reconnecting' ? (
          <Button size="sm" icon={RefreshCw} onClick={stream.retryNow}>
            Retry now
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The live browser picture plus everything layered on it: the agent's cursor, tap confirmations, connection
 * states and the input surface. Sized to the browser's aspect ratio and capped to the screen height.
 */
export function LiveStage({
  stream,
  browser,
  driving,
  zoom,
  setZoom,
  surfaceRef,
  frameRef,
  fullscreen = false,
  keepFocusElsewhere,
  children,
}: {
  stream: LiveStream;
  browser: BrowserStatus | null;
  driving: boolean;
  zoom: Zoom;
  setZoom: (z: Zoom) => void;
  surfaceRef: RefObject<HTMLDivElement | null>;
  /** The element that goes full screen (the stage frame). */
  frameRef?: RefObject<HTMLDivElement | null>;
  fullscreen?: boolean;
  /** True while the soft keyboard is open: taps must not steal its focus (that would close it). */
  keepFocusElsewhere?: boolean;
  children?: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const viewport = browser?.viewport ?? { width: 1280, height: 800 };
  const aspect = stream.frame ? stream.frame.width / stream.frame.height : viewport.width / viewport.height;
  const [ripples, setRipples] = useState<{ id: number; p: Point }[]>([]);
  const rippleId = useRef(0);

  const { handlers, attachWheel } = useStageInput({
    enabled: driving,
    canvasRef: stream.canvasRef,
    boxRef,
    viewport,
    send: stream.send,
    zoom,
    setZoom,
    onClickFeedback: (p) => {
      const id = ++rippleId.current;
      setRipples((r) => [...r.slice(-3), { id, p }]);
      setTimeout(() => setRipples((r) => r.filter((x) => x.id !== id)), 650);
    },
    onEscapeFocus: () => surfaceRef.current?.blur(),
  });

  const surfaceCallback = useCallback(
    (el: HTMLDivElement | null) => {
      surfaceRef.current = el;
      const detach = attachWheel(el);
      return () => {
        detach?.();
        surfaceRef.current = null;
      };
    },
    [attachWheel, surfaceRef],
  );

  const label = driving
    ? `Live browser${browser?.title ? `: ${browser.title}` : ''}. You are driving: taps and keys go to this page.`
    : `Live view of the agent's browser${browser?.title ? `: ${browser.title}` : ''}`;

  return (
    <div ref={frameRef} className={cx(fullscreen && 'flex items-center justify-center bg-[#0f0f0e]')}>
    <div
      ref={boxRef}
      className={cx(
        'relative mx-auto w-full touch-manipulation select-none overflow-hidden bg-[#0f0f0e]',
        !fullscreen && 'sm:rounded-card',
      )}
      style={{
        aspectRatio: String(aspect),
        maxWidth: fullscreen
          ? `min(100vw, ${(100 * aspect).toFixed(2)}vh)`
          : `calc(max(14rem, 100dvh - var(--live-chrome, 18rem)) * ${aspect.toFixed(4)})`,
      }}
    >
      <div
        className="absolute inset-0 origin-top-left"
        style={zoom.scale > 1 ? { transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` } : undefined}
      >
        <canvas
          ref={stream.canvasRef}
          aria-hidden
          className={cx(
            'absolute inset-0 size-full object-contain transition-opacity',
            stream.state === 'reconnecting' && stream.frame ? 'opacity-60' : 'opacity-100',
          )}
        />
        {!driving ? <AgentCursor viewport={viewport} /> : null}
        {ripples.map((r) => {
          const pos = viewportToPercent(r.p, viewport);
          return <span key={r.id} className="rm-ripple" style={{ left: `${pos.left}%`, top: `${pos.top}%` }} aria-hidden />;
        })}
        <div
          ref={surfaceCallback}
          role={driving ? 'application' : 'img'}
          aria-label={label}
          aria-roledescription={driving ? 'remote browser' : undefined}
          tabIndex={driving ? 0 : -1}
          className={cx(
            'absolute inset-0 outline-none',
            driving ? 'cursor-default touch-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--rm-accent)]' : 'touch-pan-y',
          )}
          {...handlers}
          onMouseDown={(e) => {
            if (keepFocusElsewhere) e.preventDefault();
          }}
        />
      </div>
      {children}
      <StatusOverlay stream={stream} browser={browser} />
      {fullscreen ? (
        <button
          type="button"
          onClick={() => void document.exitFullscreen()}
          aria-label="Exit full screen"
          className="absolute right-2 top-2 z-30 grid size-11 place-items-center rounded-full bg-[#111]/70 text-white hover:bg-[#111]/90"
        >
          <Minimize2 className="size-5" aria-hidden />
        </button>
      ) : null}
    </div>
    </div>
  );
}
