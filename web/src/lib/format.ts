const usdFormat = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const usdWhole = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const countFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const compactFormat = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const percentFormat = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 0 });

/** "$1.24"; amounts between 0 and one cent read "<$0.01" so tiny model costs never show as "$0.00". */
export function formatUsd(value: number, opts: { whole?: boolean } = {}): string {
  if (!Number.isFinite(value)) return usdFormat.format(0);
  if (value > 0 && value < 0.01) return `<${usdFormat.format(0.01)}`;
  return opts.whole && Number.isInteger(value) ? usdWhole.format(value) : usdFormat.format(value);
}

/** Any currency, for sales recorded in another currency. Falls back to "12.50 XYZ" for unknown codes. */
export function formatMoney(value: number, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`;
  }
}

/** 1,284 below ten thousand, then compact: 12.9K, 4.2M. */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.abs(value) >= 10_000 ? compactFormat.format(value) : countFormat.format(value);
}

export function formatPercent(ratio: number): string {
  return percentFormat.format(Number.isFinite(ratio) ? ratio : 0);
}

export type DeltaDirection = 'up' | 'down' | 'flat' | 'new';

export interface Delta {
  direction: DeltaDirection;
  /** Relative change, e.g. 0.12 for +12%; null when there is no previous value to compare with. */
  ratio: number | null;
  /** Short signed label: "+12%", "−8%", "0%", "new". */
  label: string;
}

/** Change of `current` against `previous` for stat tiles. */
export function computeDelta(current: number, previous: number): Delta {
  if (previous === 0) {
    if (current === 0) return { direction: 'flat', ratio: 0, label: '0%' };
    return { direction: 'new', ratio: null, label: 'new' };
  }
  const ratio = (current - previous) / Math.abs(previous);
  const rounded = Math.round(ratio * 100);
  if (rounded === 0) return { direction: 'flat', ratio, label: '0%' };
  return {
    direction: ratio > 0 ? 'up' : 'down',
    ratio,
    label: `${ratio > 0 ? '+' : '−'}${formatPercent(Math.abs(ratio))}`,
  };
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];
const relFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });

/** "just now", "5 min. ago", "in 2 hr.", "yesterday". */
export function formatRelative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const seconds = Math.round((t - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return seconds > 0 ? 'in a moment' : 'just now';
  for (const [unit, size] of UNITS) {
    if (abs >= size || unit === 'minute') {
      return relFormat.format(Math.round(seconds / size), unit);
    }
  }
  return relFormat.format(Math.round(seconds / 60), 'minute');
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone: 'UTC' });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function formatTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : timeFormat.format(t);
}

/** Absolute date + time, for tooltips/titles next to relative times. */
export function formatDateTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : dateTimeFormat.format(t);
}

/** Metrics days are UTC "YYYY-MM-DD". */
export function formatDay(day: string, style: 'weekday' | 'date' = 'date'): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t)) return day;
  return style === 'weekday' ? weekdayFormat.format(t) : dayFormat.format(t);
}

const longDayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' });

/** Local-calendar day heading: "Today", "Yesterday" or "Monday, Mar 3". */
export function formatDayLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(now) - start(d)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return longDayFormat.format(d);
}

/** "example.com" from a URL, or the input when it is not a URL. */
export function hostOf(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
