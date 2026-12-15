import type { Lead } from '../../shared/types';
import type { MarketingService } from '../deps';
import { badRequest, tooMany } from '../util/errors';
import { notifyOwner } from '../util/notify';
import { nowIso, truncate } from '../util/misc';
import { dashboardResultsUrl, type MarketingContext } from './context';
import { HONEYPOT_FIELD } from './html';
import { verifyPreviewToken } from './preview';
import { SlidingWindowLimiter } from './ratelimit';
import { addressHash, normaliseChannel, normaliseLinkCode, oneLine, stripControl, visitorHash } from './visitor';

export const LEAD_LIMITS = { name: 200, email: 320, phone: 50, message: 5000, extraFields: 20, extraValue: 1000 } as const;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Keys the service itself writes into lead.data (metrics read data.channel); same-named form fields get a prefix. */
const RESERVED_DATA_KEYS = new Set(['channel', 'link', 'page']);
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;.]{2,}$/;

export interface ParsedLead {
  /** The hidden company_website trap was filled in: a bot. */
  honeypot: boolean;
  name: string;
  email: string;
  phone: string;
  message: string;
  /** Attribution from the hidden ch / l fields (normalised; '' when absent or malformed). */
  channel: string;
  link: string;
  /** Every other non-empty field, in submission order. */
  extra: [string, string][];
}

function scalar(value: unknown, nested = false): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value) && !nested) {
    const parts = value.map((v) => scalar(v, true)).filter((v): v is string => v !== null && v.trim() !== '');
    return parts.join(', ');
  }
  return null;
}

/** Sort submitted form fields into the lead's columns, the attribution fields, the honeypot and the rest. */
export function parseLeadFields(fields: Record<string, unknown>): ParsedLead {
  const lead: ParsedLead = { honeypot: false, name: '', email: '', phone: '', message: '', channel: '', link: '', extra: [] };
  const seen = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(fields ?? {})) {
    const key = oneLine(rawKey).slice(0, 64);
    const value = scalar(rawValue);
    if (!key || FORBIDDEN_KEYS.has(key) || value === null) continue;
    const lower = key.toLowerCase();
    if (lower === HONEYPOT_FIELD) {
      if (value.trim()) lead.honeypot = true;
    } else if (lower === 'ch') {
      lead.channel ||= normaliseChannel(value);
    } else if (lower === 'l') {
      lead.link ||= normaliseLinkCode(value);
    } else if (lower === 'message') {
      lead.message ||= stripControl(value).trim();
    } else if (lower === 'name' || lower === 'email' || lower === 'phone') {
      lead[lower] ||= oneLine(value);
    } else {
      const text = stripControl(value).trim();
      const dataKey = RESERVED_DATA_KEYS.has(lower) ? `form_${key}` : key;
      if (!text || seen.has(dataKey)) continue;
      seen.add(dataKey);
      lead.extra.push([dataKey, text]);
    }
  }
  lead.email = lead.email.toLowerCase();
  return lead;
}

/** Throws a 400 with a message written for the visitor (the public route shows it on its error page). */
export function validateLead(lead: ParsedLead): void {
  const L = LEAD_LIMITS;
  if (!lead.email && !lead.phone) throw badRequest('Please enter your email address or phone number.');
  if (lead.name.length > L.name) throw badRequest(`Your name is too long (at most ${L.name} characters).`);
  if (lead.email.length > L.email) throw badRequest('That email address is too long.');
  if (lead.email && !EMAIL_RE.test(lead.email)) throw badRequest('Please enter a valid email address.');
  if (lead.phone.length > L.phone) throw badRequest(`That phone number is too long (at most ${L.phone} characters).`);
  const digits = lead.phone.replace(/\D/g, '').length;
  if (lead.phone && (digits < 5 || digits > 20)) throw badRequest('Please enter a valid phone number.');
  if (lead.message.length > L.message) throw badRequest('Your message is too long (at most 5,000 characters).');
  if (lead.extra.length > L.extraFields) throw badRequest('This form sends too many fields to be accepted.');
  const long = lead.extra.find(([, value]) => value.length > L.extraValue);
  if (long) throw badRequest(`The field "${truncate(long[0], 40)}" is too long (at most 1,000 characters).`);
}

type LeadService = Pick<MarketingService, 'submitLead'>;

export function createLeadService(ctx: MarketingContext): LeadService {
  const { repos, bus, box, settings, log } = ctx;
  const perVisitor = new SlidingWindowLimiter([
    { windowMs: MINUTE, max: 5 },
    { windowMs: DAY, max: 30 },
  ]);
  // Backstop: the visitor hash includes the user agent, which a script can rotate freely.
  const perAddress = new SlidingWindowLimiter([{ windowMs: DAY, max: 100 }], 5_000);

  /** The channel of a tracked link of this campaign, for leads that carry only the link code. */
  async function linkChannel(code: string, campaignId: string): Promise<string> {
    if (!code) return '';
    const link = await repos.links.getByCode(code);
    return link && link.campaignId === campaignId ? link.channel : '';
  }

  return {
    async submitLead(slug, fields, info, opts) {
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return null;
      const page = await repos.pages.getBySlug(slug);
      if (!page) return null;
      const preview = Boolean(opts?.preview) && verifyPreviewToken(box, opts?.preview, page);
      if (!preview && page.status !== 'published') return null;
      const parsed = parseLeadFields(fields);
      const source = parsed.channel || parsed.link || page.slug;
      const placeholder = (): Lead => {
        const now = nowIso();
        return {
          id: '', campaignId: page.campaignId, name: '', email: '', phone: '', message: '', source,
          status: 'new', value: null, notes: '', data: {}, createdAt: now, updatedAt: now,
        };
      };

      if (preview) {
        // The owner trying the form in a preview: same answers as a visitor gets, but nothing is stored or sent.
        if (!parsed.honeypot) validateLead(parsed);
        return placeholder();
      }

      if (parsed.honeypot) {
        log.debug(`ignored a bot submission on /p/${page.slug} (honeypot filled)`);
        return placeholder();
      }

      validateLead(parsed);
      const visitor = visitorHash(box, info.ip ?? '', info.userAgent ?? '');
      const address = info.ip ? addressHash(box, info.ip) : null;
      if (!perVisitor.allows(visitor) || (address !== null && !perAddress.allows(address))) {
        throw tooMany('Too many submissions from this device. Please try again later.');
      }
      perVisitor.record(visitor);
      if (address !== null) perAddress.record(address);

      const channel = parsed.channel || (await linkChannel(parsed.link, page.campaignId));
      const data: Record<string, unknown> = Object.fromEntries(parsed.extra);
      if (channel) data.channel = channel;
      if (parsed.link) data.link = parsed.link;
      data.page = page.slug;

      const lead = await repos.leads.create({
        campaignId: page.campaignId,
        name: parsed.name,
        email: parsed.email,
        phone: parsed.phone,
        message: parsed.message,
        source,
        data,
      });
      await repos.pages.bumpSubmissions(page.id);

      const who = truncate(lead.name || lead.email || lead.phone, 80);
      await bus.emit({
        type: 'lead.created',
        level: 'success',
        campaignId: lead.campaignId,
        title: `New lead: ${who} (from ${truncate(source, 60)})`,
        data: { lead },
      });
      const campaign = await repos.campaigns.get(lead.campaignId);
      // Not awaited: the visitor should not wait for the owner's webhook.
      void notifyOwner(settings, {
        type: 'lead',
        title: `New lead${campaign ? ` for ${campaign.name}` : ''}: ${who}`,
        detail: [
          lead.email && `Email: ${lead.email}`,
          lead.phone && `Phone: ${lead.phone}`,
          `From: ${source} (page ${page.url})`,
          lead.message && `Message: ${truncate(lead.message.replace(/\s+/g, ' '), 500)}`,
        ]
          .filter(Boolean)
          .join('\n'),
        url: dashboardResultsUrl(ctx),
        data: { leadId: lead.id, campaignId: lead.campaignId, page: page.slug, source },
      });
      return lead;
    },
  };
}
