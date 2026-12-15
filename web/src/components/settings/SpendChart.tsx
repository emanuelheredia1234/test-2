import { useState, type KeyboardEvent } from 'react';
import { formatDay, formatUsd } from '../../lib/format';
import { useElementWidth } from '../../lib/hooks';
import { niceScale } from './logic';

export interface SpendPoint {
  day: string;
  costUsd: number;
}

const HEIGHT = 148;
const PAD_TOP = 18;
const PAD_BOTTOM = 22;
const AXIS_W = 44;
const BAR_MAX = 24;

function axisLabel(v: number): string {
  return v === 0 ? '$0' : formatUsd(v, { whole: true }).replace(/\.00$/, '');
}

/**
 * Daily AI spend (dataviz column chart): one series in the accent, ≤ 24 px columns with a 4 px rounded top and a
 * square baseline, hairline grid, the daily budget as a dashed reference line named at its end. Hover, tap or
 * arrow keys read one day; a visually hidden table carries every value.
 */
export function SpendChart({ points, budget }: { points: readonly SpendPoint[]; budget: number }) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const n = points.length;
  const peak = Math.max(0, ...points.map((p) => p.costUsd));
  const { max, step } = niceScale(Math.max(peak, budget) * 1.05 || 1);
  const plotW = Math.max(0, width - AXIS_W);
  const plotH = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const slot = n ? plotW / n : 0;
  const barW = Math.max(2, Math.min(BAR_MAX, slot * 0.62));
  const y = (v: number) => PAD_TOP + (1 - v / max) * plotH;
  const ticks: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  const shown = active ?? n - 1;
  const focus = points[shown];

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!n) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const cur = active ?? n - 1;
      setActive(Math.min(n - 1, Math.max(0, cur + (e.key === 'ArrowLeft' ? -1 : 1))));
    } else if (e.key === 'Escape') setActive(null);
  };

  const pickAt = (clientX: number, el: HTMLElement) => {
    if (!n || slot <= 0) return;
    const x = clientX - el.getBoundingClientRect().left - AXIS_W;
    setActive(Math.min(n - 1, Math.max(0, Math.floor(x / slot))));
  };

  // Label the first, middle and last day so the axis stays readable at 360 px.
  const labelled = new Set([0, Math.floor((n - 1) / 2), n - 1]);

  return (
    <div className="flex flex-col gap-2">
      <p className="flex min-h-5 items-baseline gap-2 text-sm" aria-live="off">
        {focus ? (
          <>
            <span className="text-ink-3">{shown === n - 1 && active === null ? 'Today' : formatDay(focus.day, 'date')}</span>
            <span className="font-semibold text-ink">{formatUsd(focus.costUsd)}</span>
          </>
        ) : null}
      </p>
      <div
        ref={ref}
        className="relative w-full touch-pan-y outline-offset-4"
        style={{ height: HEIGHT }}
        tabIndex={n ? 0 : -1}
        aria-label="AI spend per day. Use the arrow keys to read each day."
        onKeyDown={onKey}
        onPointerMove={(e) => pickAt(e.clientX, e.currentTarget)}
        onPointerDown={(e) => pickAt(e.clientX, e.currentTarget)}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
      >
        {width > 0 && n > 0 ? (
          <svg width={width} height={HEIGHT} aria-hidden className="block overflow-visible">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={AXIS_W} x2={width} y1={y(t) + 0.5} y2={y(t) + 0.5} stroke="var(--rm-chart-grid)" strokeWidth={1} />
                <text x={AXIS_W - 8} y={y(t) + 4} textAnchor="end" className="fill-ink-3 text-[11px] tabular-nums">
                  {axisLabel(t)}
                </text>
              </g>
            ))}
            {points.map((p, i) => {
              const cx = AXIS_W + slot * i + slot / 2;
              const top = y(p.costUsd);
              const h = Math.max(0, HEIGHT - PAD_BOTTOM - top);
              const r = Math.min(4, barW / 2, h);
              const x0 = cx - barW / 2;
              const base = HEIGHT - PAD_BOTTOM;
              const path =
                h <= 0
                  ? ''
                  : `M${x0},${base} L${x0},${top + r} Q${x0},${top} ${x0 + r},${top} L${x0 + barW - r},${top} Q${x0 + barW},${top} ${x0 + barW},${top + r} L${x0 + barW},${base} Z`;
              const dim = active !== null && active !== i;
              return (
                <g key={p.day}>
                  {active === i ? (
                    <rect x={AXIS_W + slot * i} y={PAD_TOP} width={slot} height={plotH} fill="var(--rm-surface-2)" />
                  ) : null}
                  {path ? <path d={path} fill="var(--rm-accent)" opacity={dim ? 0.45 : 1} /> : null}
                  {labelled.has(i) ? (
                    <text
                      x={cx}
                      y={HEIGHT - 6}
                      textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}
                      dx={i === 0 ? -barW / 2 : i === n - 1 ? barW / 2 : 0}
                      className="fill-ink-3 text-[11px]"
                    >
                      {i === n - 1 ? 'Today' : formatDay(p.day, 'date')}
                    </text>
                  ) : null}
                </g>
              );
            })}
            <line x1={AXIS_W} x2={width} y1={HEIGHT - PAD_BOTTOM + 0.5} y2={HEIGHT - PAD_BOTTOM + 0.5} stroke="var(--rm-chart-axis)" strokeWidth={1} />
            {budget > 0 ? (
              <g>
                <line
                  x1={AXIS_W}
                  x2={width}
                  y1={y(budget)}
                  y2={y(budget)}
                  stroke="var(--rm-ink-2)"
                  strokeWidth={1.5}
                  strokeDasharray="6 4"
                />
                <text x={width} y={y(budget) - 5} textAnchor="end" className="fill-ink-2 text-[11px] font-medium">
                  Daily budget {formatUsd(budget)}
                </text>
              </g>
            ) : null}
          </svg>
        ) : null}
      </div>
      <table className="sr-only">
        <caption>AI spend per day{budget > 0 ? `, daily budget ${formatUsd(budget)}` : ''}</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Spend</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.day}>
              <th scope="row">{formatDay(p.day, 'date')}</th>
              <td>{formatUsd(p.costUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
