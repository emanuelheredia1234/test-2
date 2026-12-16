import {
  BadgeCheck,
  CircleSlash,
  MessageSquareReply,
  Sparkles,
  Star,
  type LucideIcon,
} from 'lucide-react';
import type { Campaign, LandingPage, Lead, LeadStatus, MetricsSummary, TrackedLink } from '../../../../shared/types';
import type { Tone } from '../../lib/tone';
import { normalizeWebUrl } from '../../lib/url';

export const LEAD_STATUSES: readonly LeadStatus[] = ['new', 'contacted', 'qualified', 'won', 'lost'];

export interface LeadStatusView {
  label: string;
  tone: Tone;
  icon: LucideIcon;
}

/** One colour per lead status, always shown with its icon and word. */
export const LEAD_STATUS_VIEW: Record<LeadStatus, LeadStatusView> = {
  new: { label: 'New', tone: 'info', icon: Sparkles },
  contacted: { label: 'Contacted', tone: 'accent', icon: MessageSquareReply },
  qualified: { label: 'Qualified', tone: 'warn', icon: Star },
  won: { label: 'Won', tone: 'good', icon: BadgeCheck },
  lost: { label: 'Lost', tone: 'neutral', icon: CircleSlash },
};

export function leadStatusView(status: string): LeadStatusView {
  return LEAD_STATUS_VIEW[status as LeadStatus] ?? LEAD_STATUS_VIEW.new;
}

// ───────────────────────────── metrics

export type MetricKey = 'views' | 'clicks' | 'leads' | 'conversions' | 'revenue' | 'costUsd';

export interface MetricDef {
  key: MetricKey;
  /** Same words as the Home KPI row. */
  label: string;
  /** Chart title: "Visits per day". */
  perDay: string;
  money: boolean;
  upIsGood: boolean;
}

export const METRICS: Record<MetricKey, MetricDef> = {
  views: { key: 'views', label: 'Visits', perDay: 'Visits per day', money: false, upIsGood: true },
  clicks: { key: 'clicks', label: 'Link clicks', perDay: 'Link clicks per day', money: false, upIsGood: true },
  leads: { key: 'leads', label: 'Leads', perDay: 'Leads per day', money: false, upIsGood: true },
  conversions: { key: 'conversions', label: 'Sales', perDay: 'Sales per day', money: false, upIsGood: true },
  revenue: { key: 'revenue', label: 'Revenue', perDay: 'Revenue per day', money: true, upIsGood: true },
  costUsd: { key: 'costUsd', label: 'AI spend', perDay: 'AI spend per day', money: true, upIsGood: false },
};

export interface RevenueView {
  /** The currency the tile shows: the one with the most revenue in the period (USD when there are no sales). */
  currency: string;
  revenue: number;
  /** Same currency, preceding period. */
  previous: number;
  /** Sales with an amount in that currency, for "per sale". */
  sales: number;
  /** Revenue in the other currencies of the period, largest first. */
  others: { currency: string; revenue: number }[];
  /** Sales in more than one currency: totals and the chart add amounts of different currencies. */
  mixed: boolean;
}

/** How to show revenue when sales may come in several currencies (MetricsSummary.revenueByCurrency). */
export function revenueView(m: Pick<MetricsSummary, 'totals' | 'previous' | 'revenueByCurrency'>): RevenueView {
  const rows = (m.revenueByCurrency ?? []).filter((r) => r.conversions > 0 || r.revenue > 0 || r.previousRevenue > 0);
  const current = rows.filter((r) => r.conversions > 0 || r.revenue > 0);
  const main = current[0] ?? rows[0];
  if (!main) return { currency: 'USD', revenue: m.totals.revenue, previous: m.previous.revenue, sales: m.totals.conversions, others: [], mixed: false };
  const others = current.filter((r) => r !== main && r.revenue > 0).map((r) => ({ currency: r.currency, revenue: r.revenue }));
  const moneyIn = new Set([...rows.filter((r) => r.revenue > 0 || r.previousRevenue > 0).map((r) => r.currency), main.currency]);
  return { currency: main.currency, revenue: main.revenue, previous: main.previousRevenue, sales: main.conversions, others, mixed: moneyIn.size > 1 };
}

export const FUNNEL_KEYS = ['views', 'clicks', 'leads', 'conversions'] as const satisfies readonly MetricKey[];

/** `num / den`, or null when there is nothing to divide by. */
export function ratio(num: number, den: number): number | null {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  return num / den;
}

export interface FunnelStep {
  key: (typeof FUNNEL_KEYS)[number];
  label: string;
  value: number;
  /** Share of the previous step (null for the first step or an empty previous step). */
  rate: number | null;
  /** "of visits" — what the rate is relative to. */
  rateOf: string | null;
}

/** Visits → link clicks → leads → sales, each with its conversion from the step before. */
export function funnel(totals: MetricsSummary['totals']): FunnelStep[] {
  const ofLabel: Record<string, string> = { views: 'of visits', clicks: 'of clicks', leads: 'of leads' };
  return FUNNEL_KEYS.map((key, i) => {
    const prev = i > 0 ? FUNNEL_KEYS[i - 1] : null;
    return {
      key,
      label: METRICS[key].label,
      value: totals[key],
      rate: prev ? ratio(totals[key], totals[prev]) : null,
      rateOf: prev ? ofLabel[prev] : null,
    };
  });
}

const pctWhole = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 0 });
const pctTenth = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

/** "12%" / "0.4%" / "—": rates under 10% keep one decimal so a small one never reads as 0%. */
export function formatRate(r: number | null): string {
  if (r === null || !Number.isFinite(r)) return '—';
  if (r > 0 && r < 0.001) return `<${pctTenth.format(0.001)}`;
  return (r < 0.1 ? pctTenth : pctWhole).format(r);
}

/** Clean y-axis ticks from 0 to at least `max` (3–5 ticks, 1/2/2.5/5 × 10ⁿ steps). */
export function niceTicks(max: number, target = 4, integer = false): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0, 1];
  const rough = max / target;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const nice = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough) ?? 10 * mag;
  // Counts (visits, leads, sales) have whole-number ticks: 0.25 steps would all print as "0" or "1".
  const step = integer ? Math.max(1, Math.ceil(nice)) : nice;
  const ticks: number[] = [];
  for (let v = 0; v < max + step - 1e-9; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  if (ticks.length < 2) ticks.push(step);
  return ticks;
}

/** A channel slug as words: "landing-page" → "Landing page", "reddit" → "Reddit". */
export function channelLabel(channel: string | null | undefined): string {
  const c = (channel ?? '').trim();
  if (!c) return 'Direct';
  const words = c.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ───────────────────────────── leads

export function countByStatus(leads: readonly Lead[]): Record<LeadStatus | 'all', number> {
  const out: Record<LeadStatus | 'all', number> = { all: leads.length, new: 0, contacted: 0, qualified: 0, won: 0, lost: 0 };
  for (const l of leads) if (l.status in out) out[l.status] += 1;
  return out;
}

/** Name to show for a lead: name, else e-mail, else phone. */
export function leadName(lead: Pick<Lead, 'name' | 'email' | 'phone'>): string {
  return lead.name.trim() || lead.email.trim() || lead.phone.trim() || 'Unnamed lead';
}

export interface LeadOrigin {
  /** Human headline: the page title, link label or channel. */
  label: string;
  /** Extra facts: "via link rd-tomato · Reddit". */
  parts: string[];
}

function dataString(lead: Lead, key: string): string {
  const v = lead.data?.[key];
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

/** Where a lead came from, resolved against the campaign's pages and tracked links when possible. */
export function leadOrigin(lead: Lead, pages: readonly LandingPage[], links: readonly TrackedLink[]): LeadOrigin {
  const pageSlug = dataString(lead, 'page');
  const linkCode = dataString(lead, 'link');
  const channel = dataString(lead, 'channel');
  const source = lead.source.trim();
  const page = pages.find((p) => p.slug === (pageSlug || source));
  const link = links.find((l) => l.code === (linkCode || source));
  const parts: string[] = [];
  if (page) parts.push(`Page: ${page.title}`);
  else if (pageSlug) parts.push(`Page: /p/${pageSlug}`);
  if (link) parts.push(`Link: ${link.label || link.code}`);
  else if (linkCode) parts.push(`Link code: ${linkCode}`);
  const ch = channel || link?.channel || '';
  if (ch) parts.push(`Channel: ${channelLabel(ch)}`);
  const label = link ? link.label || link.code : page ? page.title : ch ? channelLabel(ch) : source || 'Unknown';
  if (!parts.length && source) parts.push(`Source: ${source}`);
  return { label, parts };
}

const ORIGIN_KEYS = new Set(['page', 'link', 'channel']);

/** Extra form fields the visitor submitted (everything in `data` except the origin keys), as text. */
export function leadExtraFields(lead: Lead): [string, string][] {
  const out: [string, string][] = [];
  for (const [key, value] of Object.entries(lead.data ?? {})) {
    if (ORIGIN_KEYS.has(key) || value === null || value === undefined || value === '') continue;
    const text = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value);
    out.push([key.replace(/^form_/, '').replace(/[_-]+/g, ' '), text]);
  }
  return out;
}

/** Keeps the inbox newest first and replaces a lead that is already there. */
export function upsertLead(list: readonly Lead[], lead: Lead): Lead[] {
  const rest = list.filter((l) => l.id !== lead.id);
  return [lead, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ───────────────────────────── money input

/** Parses "19", "19.90", "1,299.50", "$49"; '' → null (no amount). */
export function parseAmount(input: string): { value: number | null; error: string | null } {
  const raw = input.trim().replace(/^[$€£]\s*/, '').replace(/,(?=\d{3}(\D|$))/g, '');
  if (!raw) return { value: null, error: null };
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { value: null, error: 'Enter an amount such as 19 or 19.90.' };
  const value = Number(raw);
  if (value > 1e9) return { value: null, error: 'That amount is too large.' };
  return { value, error: null };
}

export function isCurrencyCode(code: string): boolean {
  return /^[A-Za-z]{3}$/.test(code.trim());
}

// ───────────────────────────── sales hooks

function base(publicBaseUrl: string): string {
  return publicBaseUrl.replace(/\/+$/, '');
}

/** The conversion webhook for a shop/checkout (POST JSON or form: amount, currency, email, note). */
export function webhookUrl(publicBaseUrl: string, campaign: Pick<Campaign, 'id' | 'webhookKey'>, revealKey = true): string {
  const key = revealKey ? encodeURIComponent(campaign.webhookKey) : '•'.repeat(8);
  return `${base(publicBaseUrl)}/hook/conversion/${encodeURIComponent(campaign.id)}?key=${key}`;
}

/** The thank-you page pixel (counts one sale per visitor per day). */
export function pixelSnippet(publicBaseUrl: string, campaign: Pick<Campaign, 'id'>, amount?: number | null): string {
  const v = amount ? `&v=${amount}` : '';
  return `<img src="${base(publicBaseUrl)}/t/c.gif?c=${encodeURIComponent(campaign.id)}${v}" width="1" height="1" alt="">`;
}

// ───────────────────────────── landing pages

export const MAX_PAGE_BYTES = 400 * 1024;

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Form submissions per view, for the pages list. */
export function pageConversion(page: Pick<LandingPage, 'views' | 'submissions'>): number | null {
  return ratio(page.submissions, page.views);
}

/** Path part of a public URL for compact display: "/p/sprout-planner". */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

// ───────────────────────────── tracked links

/** Channels offered in the "New link" form; the owner may type any other. */
export const LINK_CHANNELS = ['facebook', 'instagram', 'linkedin', 'x', 'reddit', 'youtube', 'tiktok', 'email', 'newsletter', 'whatsapp', 'print'] as const;

/** Lower-case words joined by "-", as the server stores channels ("Facebook group" → "facebook-group"). */
export function channelSlug(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40)
    .replace(/[-.]+$/g, '');
}

export type LinkDestination = { kind: 'page'; pageId: string } | { kind: 'url'; url: string };

/** Where a new tracked link should lead, or why it cannot: one of the owner's pages or a web address. */
export function linkTarget(dest: LinkDestination, pages: readonly LandingPage[]): { url: string | null; error: string | null } {
  if (dest.kind === 'page') {
    const page = pages.find((p) => p.id === dest.pageId);
    return page ? { url: page.url, error: null } : { url: null, error: 'Pick one of your landing pages.' };
  }
  const raw = dest.url.trim();
  if (!raw) return { url: null, error: 'Enter the address the link should open.' };
  if (raw.length > 2000) return { url: null, error: 'That address is too long (at most 2,000 characters).' };
  const url = normalizeWebUrl(raw);
  return url ? { url, error: null } : { url: null, error: 'Enter a web address such as https://example.com/offer.' };
}
