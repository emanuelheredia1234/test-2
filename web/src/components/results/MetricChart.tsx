import { useId, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { formatDay } from '../../lib/format';
import { useElementWidth } from '../../lib/hooks';
import { niceTicks } from './resultsLogic';

export interface ChartPoint {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  value: number;
}

const PAD_TOP = 12;
const PAD_RIGHT = 10;
const AXIS_H = 26;
const TICK_GAP = 8;

/**
 * Single-series daily trend (dataviz line spec): 2 px accent line over a 10 % wash, zero-based y with clean
 * ticks on hairline grid, end dot with a surface ring, a crosshair that snaps to the nearest day with a
 * tooltip (pointer, touch and arrow keys), and a table twin (visually hidden unless `showTable`).
 */
export function MetricChart({
  points,
  name,
  format,
  formatTick,
  height = 220,
  showTable = false,
  integer = false,
}: {
  points: readonly ChartPoint[];
  name: string;
  /** Full value for tooltips and the table ("$1,284.00", "1,284"). */
  format: (v: number) => string;
  /** Compact value for the y axis. */
  formatTick: (v: number) => string;
  height?: number;
  showTable?: boolean;
  /** Whole-number values (counts): the y axis gets whole-number ticks. */
  integer?: boolean;
}) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const tableId = useId();
  const n = points.length;
  const max = Math.max(0, ...points.map((p) => p.value));
  const ticks = niceTicks(max, 4, integer);
  const top = ticks[ticks.length - 1] || 1;
  const labelW = Math.max(...ticks.map((t) => formatTick(t).length)) * 7 + TICK_GAP;
  const left = Math.max(24, labelW);
  const plotW = Math.max(0, width - left - PAD_RIGHT);
  const plotH = Math.max(0, height - PAD_TOP - AXIS_H);
  const x = (i: number) => left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const y = (v: number) => PAD_TOP + (1 - v / top) * plotH;
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = n > 1 ? `${line} L${x(n - 1).toFixed(1)},${y(0).toFixed(1)} L${x(0).toFixed(1)},${y(0).toFixed(1)} Z` : '';

  // x labels: every weekday for a week, otherwise ~4 evenly spaced dates that never collide.
  const weekly = n <= 8;
  const xLabelEvery = weekly ? 1 : Math.max(1, Math.ceil((n - 1) / Math.max(1, Math.floor(plotW / 78))));
  const xLabels: number[] = [];
  if (n) {
    for (let i = 0; i < n; i += xLabelEvery) xLabels.push(i);
    if (!weekly && xLabels[xLabels.length - 1] !== n - 1) {
      if (n - 1 - xLabels[xLabels.length - 1] < xLabelEvery * 0.6) xLabels.pop();
      xLabels.push(n - 1);
    }
  }

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    if (!n || plotW <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const t = (e.clientX - rect.left - left) / plotW;
    setActive(Math.min(n - 1, Math.max(0, Math.round(t * (n - 1)))));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!n) return;
    const cur = active ?? n - 1;
    let next: number | null = cur;
    if (e.key === 'ArrowLeft') next = Math.max(0, cur - 1);
    else if (e.key === 'ArrowRight') next = Math.min(n - 1, cur + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') next = null;
    else return;
    e.preventDefault();
    setActive(next);
  };

  const focus = active ?? n - 1;
  const tipLeft = active !== null ? Math.min(Math.max(x(active), 70), Math.max(70, width - 70)) : 0;
  const total = points.reduce((a, p) => a + p.value, 0);

  return (
    <div className="flex flex-col gap-3">
      <div
        ref={ref}
        role="group"
        aria-roledescription="chart"
        tabIndex={n ? 0 : -1}
        aria-label={`${name}: ${format(total)} over ${n} days. Arrow keys read each day; the table below lists every value.`}
        className="relative w-full touch-pan-y select-none rounded-md outline-offset-4"
        style={{ height }}
        onPointerMove={pick}
        onPointerDown={pick}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setActive(null);
        }}
        onBlur={() => setActive(null)}
        onKeyDown={onKey}
      >
        {width > 0 && n > 0 ? (
          <svg width={width} height={height} aria-hidden className="block">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={left} x2={width - PAD_RIGHT} y1={y(t) + 0.5} y2={y(t) + 0.5} stroke="var(--rm-chart-grid)" strokeWidth={1} />
                <text
                  x={left - TICK_GAP}
                  y={y(t)}
                  dy="0.32em"
                  textAnchor="end"
                  className="fill-ink-3 text-[11px] tabular-nums"
                >
                  {formatTick(t)}
                </text>
              </g>
            ))}
            <line x1={left} x2={width - PAD_RIGHT} y1={y(0) + 0.5} y2={y(0) + 0.5} stroke="var(--rm-chart-axis)" strokeWidth={1} />
            {xLabels.map((i) => (
              <text
                key={points[i].day}
                x={x(i)}
                y={height - 8}
                // The last label ends at the right edge (centred, "Wed" was cut to "Wec").
                textAnchor={i === n - 1 ? 'end' : weekly ? 'middle' : i === 0 ? 'start' : 'middle'}
                className="fill-ink-3 text-[11px]"
              >
                {formatDay(points[i].day, weekly ? 'weekday' : 'date')}
              </text>
            ))}
            {area ? <path d={area} fill="var(--rm-accent)" fillOpacity={0.1} /> : null}
            <path d={line} fill="none" stroke="var(--rm-accent)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
            {active !== null ? (
              <line x1={x(active)} x2={x(active)} y1={PAD_TOP - 4} y2={y(0)} stroke="var(--rm-chart-axis)" strokeWidth={1} />
            ) : null}
            {n > 0 ? (
              <circle cx={x(focus)} cy={y(points[focus].value)} r={4.5} fill="var(--rm-accent)" stroke="var(--rm-surface)" strokeWidth={2} />
            ) : null}
          </svg>
        ) : null}
        {active !== null && points[active] ? (
          <div
            className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-control border border-line bg-surface px-3 py-1.5 text-center shadow-pop"
            style={{ left: tipLeft }}
          >
            <p className="text-base font-semibold leading-tight text-ink">{format(points[active].value)}</p>
            <p className="whitespace-nowrap text-xs text-ink-3">
              {formatDay(points[active].day, 'weekday')} {formatDay(points[active].day)}
            </p>
          </div>
        ) : null}
      </div>
      <div id={tableId} className={showTable ? 'max-h-80 overflow-y-auto rounded-control border border-line' : 'sr-only'}>
        <table className="w-full text-sm">
          <caption className="sr-only">{name} by day</caption>
          <thead className="sticky top-0 bg-surface-2 text-left text-xs text-ink-3">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                Day
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                {name}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {[...points].reverse().map((p) => (
              <tr key={p.day}>
                <th scope="row" className="px-3 py-1.5 text-left font-normal text-ink-2">
                  {formatDay(p.day, 'weekday')} {formatDay(p.day)}
                </th>
                <td className="px-3 py-1.5 text-right tabular-nums text-ink">{format(p.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
