import { useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useElementWidth } from '../../lib/hooks';

export interface SparkPoint {
  label: string;
  value: number;
}

const HEIGHT = 36;
const PAD_X = 5; // room for the 8 px end dot and its ring
const PAD_TOP = 5;
const PAD_BOTTOM = 3;

/**
 * Trend line for a stat tile: 2 px line in the accent, flat 10 % area wash, end dot with a 2 px surface ring,
 * zero-based y. Pointer/keyboard move a crosshair and report the focused point through `onFocusPoint`
 * (the tile shows it); a visually hidden table carries every value for assistive tech.
 */
export function Sparkline({
  points,
  name,
  format,
  onFocusPoint,
}: {
  points: readonly SparkPoint[];
  name: string;
  format: (v: number) => string;
  onFocusPoint?: (p: SparkPoint | null) => void;
}) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const n = points.length;
  const max = Math.max(1, ...points.map((p) => p.value));
  const innerW = Math.max(0, width - PAD_X * 2);
  const x = (i: number) => PAD_X + (n <= 1 ? innerW : (i / (n - 1)) * innerW);
  const y = (v: number) => PAD_TOP + (1 - v / max) * (HEIGHT - PAD_TOP - PAD_BOTTOM);
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = n > 1 ? `${line} L${x(n - 1).toFixed(1)},${HEIGHT} L${x(0).toFixed(1)},${HEIGHT} Z` : '';
  const focus = active ?? n - 1;

  const setIndex = (i: number | null) => {
    setActive(i);
    onFocusPoint?.(i === null ? null : points[i] ?? null);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!n || innerW <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const t = (e.clientX - rect.left - PAD_X) / innerW;
    setIndex(Math.min(n - 1, Math.max(0, Math.round(t * (n - 1)))));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!n) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const cur = active ?? n - 1;
      setIndex(Math.min(n - 1, Math.max(0, cur + (e.key === 'ArrowLeft' ? -1 : 1))));
    } else if (e.key === 'Escape') {
      setIndex(null);
    }
  };

  return (
    <div
      ref={ref}
      className="relative h-9 w-full touch-pan-y outline-offset-4"
      tabIndex={n ? 0 : -1}
      aria-label={`${name}, daily trend. Use the arrow keys to read each day.`}
      onPointerMove={onMove}
      onPointerDown={onMove}
      onPointerLeave={() => setIndex(null)}
      onBlur={() => setIndex(null)}
      onKeyDown={onKey}
    >
      {width > 0 && n > 0 ? (
        <svg width={width} height={HEIGHT} aria-hidden className="block overflow-visible">
          <line x1={PAD_X} x2={width - PAD_X} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} stroke="var(--rm-chart-grid)" strokeWidth={1} />
          {area ? <path d={area} fill="var(--rm-accent)" fillOpacity={0.1} /> : null}
          <path d={line} fill="none" stroke="var(--rm-accent)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          {active !== null ? (
            <line x1={x(active)} x2={x(active)} y1={0} y2={HEIGHT} stroke="var(--rm-chart-axis)" strokeWidth={1} />
          ) : null}
          <circle cx={x(focus)} cy={y(points[focus].value)} r={4} fill="var(--rm-accent)" stroke="var(--rm-surface)" strokeWidth={2} />
        </svg>
      ) : null}
      <table className="sr-only">
        <caption>{name} by day</caption>
        <tbody>
          {points.map((p) => (
            <tr key={p.label}>
              <th scope="row">{p.label}</th>
              <td>{format(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
