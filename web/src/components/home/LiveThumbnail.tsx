import { Hand, Monitor, MonitorPlay } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../../lib/cx';
import { createFrameSink } from '../../lib/frames';
import { hostOf } from '../../lib/format';
import { live, useLive } from '../../lib/live';
import { LiveSocket } from '../../lib/liveSocket';

/**
 * A small, data-frugal view of the cloud browser: it fetches one low-quality frame at a time (every few
 * seconds while the agent works, less often otherwise) and opens the Live screen on tap. It never starts
 * the browser by itself.
 */
export function LiveThumbnail({ className }: { className?: string }) {
  const browser = useLive((s) => s.browser);
  const phase = useLive((s) => s.agent?.phase);
  const running = browser?.running ?? false;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const phaseRef = useRef(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    if (!running) return;
    const sink = createFrameSink(
      () => canvasRef.current,
      () => setHasFrame(true),
    );
    const socket = new LiveSocket({
      mode: 'snapshot',
      quality: 30,
      snapshotEveryMs: () => (phaseRef.current === 'working' ? 4000 : 20_000),
      onFrame: (jpeg) => sink.push(jpeg),
      onStatus: (status) => live.setBrowser(status),
    });
    socket.start();
    return () => {
      socket.stop();
      sink.dispose();
    };
  }, [running]);

  const driving = browser?.control === 'human';
  return (
    <Link
      to="/live"
      aria-label={`Open the live browser${browser?.title ? `: ${browser.title}` : ''}`}
      className={cx(
        'group flex flex-col overflow-hidden rounded-card border border-line bg-surface shadow-card transition-colors hover:border-line-strong',
        className,
      )}
    >
      <div className="relative aspect-[16/10] w-full bg-surface-2">
        <canvas
          ref={canvasRef}
          aria-hidden
          className={cx('absolute inset-0 size-full object-contain transition-opacity', hasFrame && running ? 'opacity-100' : 'opacity-0')}
        />
        {!running || !hasFrame ? (
          <div className="absolute inset-0 grid place-items-center text-ink-3">
            <span className="flex flex-col items-center gap-1.5 px-4 text-center text-sm">
              <Monitor className="size-6" aria-hidden />
              {running ? 'Loading the browser view…' : 'The browser starts when the agent needs it'}
            </span>
          </div>
        ) : null}
        {driving ? (
          <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-xs font-semibold text-warn">
            <Hand className="size-3.5" aria-hidden />
            You&rsquo;re driving
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        <MonitorPlay className="size-4 shrink-0 text-accent" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-ink">{browser?.title || 'Live browser'}</span>
          {browser?.url ? <span className="block truncate text-xs text-ink-3">{hostOf(browser.url)}</span> : null}
        </span>
        <span className="text-sm font-medium text-accent group-hover:underline">Open</span>
      </div>
    </Link>
  );
}
