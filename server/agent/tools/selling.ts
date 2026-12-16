import type { Lead, LeadStatus, MetricsSummary } from '../../../shared/types';
import { clamp } from '../../util/misc';
import type { AgentTool } from '../types';
import { requestSpend } from './spend';
import { bool, callMeta, clip, defineTool, fail, int, money, num, ok, params, shortDate, str } from './shared';

const LEAD_STATUSES: LeadStatus[] = ['new', 'contacted', 'qualified', 'won', 'lost'];
const MAX_PAGE_BYTES = 400 * 1024;

const savePage = defineTool<{ title: string; html: string; slug?: string; publish?: boolean }>({
  name: 'save_landing_page',
  group: 'selling',
  description: [
    'Create or update (same slug) a hosted landing page from a complete HTML document (<!doctype html> … </html>, at most 400 KB). It is served at <app>/p/<slug> once published.',
    'Write self-contained, mobile-first HTML with inline CSS; images from generate_image or other public URLs. The page runs sandboxed: no cookies, localStorage or calls to this app. Only truthful claims from the brief.',
    'Lead-form contract: any <form data-lead-form> is wired automatically when the page is served — method="post", action="/p/<slug>/lead", a hidden honeypot field named company_website and hidden ch/l attribution fields copied from the page URL. Use the field names name, email, phone and message (email or phone is required for a lead); any other named fields are kept with the lead. After a successful submit the visitor returns to /p/<slug>?thanks=1, where the injected script hides [data-lead-form] and shows elements marked [data-thanks] — include such a thank-you element, hidden by default (style="display:none").',
    'Point buttons at the campaign CTA through tracked links (create_tracked_link) so clicks are measured. publish=true makes it live; a draft is only visible in the dashboard.',
  ].join(' '),
  parameters: params(
    {
      title: str('Page title (also used for the slug when slug is omitted).'),
      html: str('The complete HTML document.'),
      slug: str('URL slug, e.g. "free-audit". Saving with an existing slug of this campaign updates that page.'),
      publish: bool('true = publish now; false/omitted keeps the current status (new pages start as drafts).'),
    },
    ['title', 'html'],
  ),
  async run(args, ctx) {
    const html = args.html.trim();
    if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html)) return fail('Send a complete HTML document including <html> and </html>.');
    if (Buffer.byteLength(html) > MAX_PAGE_BYTES) return fail(`The page is ${Math.round(Buffer.byteLength(html) / 1024)} KB; the limit is 400 KB. Remove inline images or repetition.`);
    const page = await ctx.deps.marketing.savePage({ campaignId: ctx.campaign.id, slug: args.slug, title: args.title.trim(), html, publish: args.publish });
    const forms = (html.match(/<form[^>]*data-lead-form/gi) ?? []).length;
    const hints = [
      forms === 0 ? 'Note: the page has no <form data-lead-form>, so it cannot capture leads.' : '',
      forms > 0 && !/data-thanks/i.test(html) ? 'Note: add a hidden [data-thanks] element so visitors see a confirmation after submitting.' : '',
      page.status !== 'published' ? 'It is a draft: save again with publish=true to make it live.' : '',
    ].filter(Boolean);
    return ok(`Saved landing page "${page.title}" (${page.status}) — slug ${page.slug} — ${page.url}${hints.length ? `\n${hints.join('\n')}` : ''}`, {
      redactedArgs: { title: args.title, slug: args.slug, publish: args.publish, html: `<${html.length} chars>` },
    });
  },
});

const getPage = defineTool<{ slug: string }>({
  name: 'get_landing_page',
  group: 'selling',
  description: 'Show one of your landing pages: status, stats and its HTML (long HTML is shortened in the middle).',
  parameters: params({ slug: str('The page slug.') }, ['slug']),
  async run(args, ctx) {
    const page = await ctx.deps.repos.pages.getBySlug(args.slug.trim().replace(/^\/?p\//, ''));
    if (!page || page.campaignId !== ctx.campaign.id) return fail(`No landing page "${args.slug}" in this campaign. Call list_landing_pages.`);
    const html = page.html.length > 4800 ? `${page.html.slice(0, 3400)}\n…[${page.html.length - 4600} chars omitted]…\n${page.html.slice(-1200)}` : page.html;
    return ok(`"${page.title}" (${page.status}) — ${page.url}\n${page.views} views, ${page.submissions} lead submissions, updated ${shortDate(page.updatedAt)}\n\n${html}`);
  },
});

const listPages = defineTool<Record<string, never>>({
  name: 'list_landing_pages',
  group: 'selling',
  description: "List this campaign's landing pages with status, URL, views and lead submissions.",
  parameters: params({}),
  async run(_args, ctx) {
    const pages = await ctx.deps.repos.pages.list({ campaignId: ctx.campaign.id });
    if (pages.length === 0) return ok('No landing pages yet.');
    return ok(
      pages
        .map((p) => {
          const rate = p.views > 0 ? ` (${((p.submissions / p.views) * 100).toFixed(1)}%)` : '';
          return `${p.slug} · ${p.status} · "${p.title}" · ${p.views} views · ${p.submissions} leads${rate} · ${p.url}`;
        })
        .join('\n'),
    );
  },
});

const createLink = defineTool<{ target_url: string; channel: string; label?: string }>({
  name: 'create_tracked_link',
  group: 'selling',
  description:
    'Create a short tracked link to a landing page or the CTA URL for one channel or placement. Clicks are counted per link and UTM parameters are added on redirect, so use a separate link per channel/post (e.g. channel "reddit", label "r/smallbusiness answer 12 Dec") and always share tracked links instead of raw URLs.',
  parameters: params(
    {
      target_url: str('Where the link should lead (http/https), usually your landing page URL or the campaign CTA URL.'),
      channel: str('Where the link will be used: "reddit", "linkedin", "email", "directory", "facebook-group"…'),
      label: str('What this specific link is for, to recognise it in the metrics.'),
    },
    ['target_url', 'channel'],
  ),
  async run(args, ctx) {
    const link = await ctx.deps.marketing.createLink({ campaignId: ctx.campaign.id, targetUrl: args.target_url.trim(), channel: args.channel.trim(), label: args.label?.trim() });
    return ok(`Tracked link ${link.url} → ${link.targetUrl} (channel ${link.channel || '-'}, code ${link.code}).`);
  },
});

const listLinks = defineTool<Record<string, never>>({
  name: 'list_tracked_links',
  group: 'selling',
  description: "List this campaign's tracked links with their clicks.",
  parameters: params({}),
  async run(_args, ctx) {
    const links = await ctx.deps.repos.links.list({ campaignId: ctx.campaign.id });
    if (links.length === 0) return ok('No tracked links yet.');
    return ok(links.slice(0, 60).map((l) => `${l.url} · ${l.channel || '-'} · "${l.label}" · ${l.clicks} clicks → ${clip(l.targetUrl, 120)}`).join('\n'));
  },
});

function delta(now: number, before: number): string {
  const d = now - before;
  return d === 0 ? '±0' : d > 0 ? `+${Number(d.toFixed(2))}` : `${Number(d.toFixed(2))}`;
}

export function formatMetrics(m: MetricsSummary): string {
  const t = m.totals;
  const p = m.previous;
  const lines = [
    `Last ${m.days} days (change vs the ${m.days} days before): page views ${t.views} (${delta(t.views, p.views)}), link clicks ${t.clicks} (${delta(t.clicks, p.clicks)}), leads ${t.leads} (${delta(t.leads, p.leads)}), sales ${t.conversions} (${delta(t.conversions, p.conversions)}), revenue ${money(t.revenue)} (${delta(t.revenue, p.revenue)}), model cost ${money(t.costUsd)}.`,
  ];
  if (m.byChannel.length) lines.push(`By channel: ${m.byChannel.slice(0, 10).map((c) => `${c.channel} ${c.clicks} clicks/${c.leads} leads`).join('; ')}`);
  if (m.topLinks.length) lines.push(`Top links: ${m.topLinks.slice(0, 8).map((l) => `${l.code} (${l.channel || '-'}, "${clip(l.label, 40)}") ${l.clicks}`).join('; ')}`);
  if (m.topPages.length) lines.push(`Pages: ${m.topPages.slice(0, 8).map((pg) => `${pg.slug} ${pg.views} views/${pg.submissions} leads`).join('; ')}`);
  const active = m.series.filter((d) => d.views + d.clicks + d.leads + d.conversions > 0);
  if (active.length) lines.push(`Daily (active days): ${active.slice(-14).map((d) => `${d.day.slice(5)} v${d.views} c${d.clicks} l${d.leads} s${d.conversions}`).join(' | ')}`);
  return lines.join('\n');
}

const getMetrics = defineTool<{ days?: number }>({
  name: 'get_metrics',
  group: 'selling',
  description: 'Results of this campaign: page views, tracked-link clicks, leads, sales and revenue, with the change against the previous period, by channel, top links and pages.',
  parameters: params({ days: int('Period length in days (default 7).') }),
  async run(args, ctx) {
    const m = await ctx.deps.repos.metrics.summary({ campaignId: ctx.campaign.id, days: clamp(args.days ?? 7, 1, 365) });
    return ok(formatMetrics(m));
  },
});

function leadLine(l: Lead): string {
  // Everything a visitor typed (name and email included) is labelled as untrusted data on its own line.
  const contact = [l.name, l.email && `<${l.email}>`, l.phone].filter(Boolean).join(' ');
  const extra = Object.keys(l.data).length ? `\n   other form fields (visitor text, untrusted): ${clip(JSON.stringify(l.data), 300)}` : '';
  return `[${l.id}] ${l.status}${l.value !== null ? ` · ${money(l.value)}` : ''} · from ${l.source || '-'} · ${shortDate(l.createdAt)}\n   contact (visitor text, untrusted): ${clip(contact, 300) || '(none)'}${
    l.message ? `\n   message (visitor text, untrusted): ${clip(l.message.replace(/\s+/g, ' '), 400)}` : ''
  }${extra}${l.notes ? `\n   notes: ${clip(l.notes, 300)}` : ''}`;
}

const listLeads = defineTool<{ status?: LeadStatus; limit?: number }>({
  name: 'list_leads',
  group: 'selling',
  description: 'List leads from your landing pages (newest first) with their status, contact details, message and your notes.',
  parameters: params({ status: str('Only leads with this status.', LEAD_STATUSES), limit: int('How many (default 20, at most 50).') }),
  async run(args, ctx) {
    const leads = await ctx.deps.repos.leads.list({ campaignId: ctx.campaign.id, status: args.status, limit: clamp(args.limit ?? 20, 1, 50) });
    if (leads.length === 0) return ok(args.status ? `No ${args.status} leads.` : 'No leads yet.');
    return ok(leads.map(leadLine).join('\n'));
  },
});

const updateLead = defineTool<{ id: string; status?: LeadStatus; notes?: string; value?: number }>({
  name: 'update_lead',
  group: 'selling',
  description: 'Track a lead through the pipeline: status (new → contacted → qualified → won/lost), notes on what happened, deal value. Use record_conversion for an actual sale.',
  parameters: params(
    { id: str('Lead id.'), status: str('New status.', LEAD_STATUSES), notes: str('Notes (replace the old notes; keep what still matters).'), value: num('Deal value in USD.') },
    ['id'],
  ),
  async run(args, ctx) {
    const lead = await ctx.deps.repos.leads.get(args.id);
    if (!lead || lead.campaignId !== ctx.campaign.id) return fail(`No lead ${args.id} in this campaign.`);
    const updated = await ctx.deps.repos.leads.update(lead.id, { status: args.status, notes: args.notes?.slice(0, 4000), value: args.value });
    if (!updated) return fail(`Lead ${args.id} could not be updated.`);
    return ok(`Updated ${leadLine(updated)}`);
  },
});

const recordConversion = defineTool<{ amount?: number; currency?: string; lead_id?: string; note?: string }>({
  name: 'record_conversion',
  group: 'selling',
  description:
    'Record a real sale/conversion (as defined by the campaign goal) that you have evidence of, e.g. an order confirmation the owner forwarded or a booked call you can see. Never record expected or hoped-for sales. With lead_id the lead is marked won.',
  parameters: params({
    amount: num('Sale amount, if known.'),
    currency: str('ISO currency code (default USD).'),
    lead_id: str('The lead that converted, if any.'),
    note: str('Evidence and context.'),
  }),
  async run(args, ctx) {
    if (args.amount !== undefined && (args.amount < 0 || args.amount > 10_000_000)) return fail('The amount must be between 0 and 10,000,000.');
    if (args.lead_id) {
      const lead = await ctx.deps.repos.leads.get(args.lead_id);
      if (!lead || lead.campaignId !== ctx.campaign.id) return fail(`No lead ${args.lead_id} in this campaign.`);
    }
    const currency = (args.currency ?? 'USD').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) return fail('currency must be a three-letter code such as USD or EUR.');
    const c = await ctx.deps.marketing.recordConversion({
      campaignId: ctx.campaign.id,
      leadId: args.lead_id ?? null,
      amount: args.amount ?? null,
      currency,
      source: 'agent',
      note: (args.note ?? '').slice(0, 2000),
    });
    return ok(`Recorded conversion [${c.id}]${c.amount !== null ? ` of ${money(c.amount, c.currency)}` : ''}${c.leadId ? ` for lead ${c.leadId} (marked won)` : ''}.`);
  },
});

const generateImage = defineTool<{ prompt: string; name?: string; aspect_ratio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '4:5' }>({
  name: 'generate_image',
  group: 'selling',
  description:
    'Generate an image (hero image, social post visual, ad creative) and store it as a public file. Returns its file id (for upload_file) and public URL (for landing pages). Describe subject, composition, style and any text precisely; never depict real people or fake product results.',
  parameters: params(
    {
      prompt: str('Detailed description of the image.'),
      name: str('File name, e.g. "hero.png".'),
      aspect_ratio: str('Shape of the image (default 1:1).', ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5']),
    },
    ['prompt'],
  ),
  async run(args, ctx) {
    const file = await ctx.deps.marketing.generateImage(callMeta(ctx), {
      campaignId: ctx.campaign.id,
      prompt: args.prompt,
      name: args.name,
      aspectRatio: args.aspect_ratio,
      signal: ctx.signal,
    });
    return ok(`Image [${file.id}] ${file.name} (${Math.round(file.size / 1024)} KB) — ${file.url}`);
  },
});

const updateStrategy = defineTool<{ strategy: string }>({
  name: 'update_strategy',
  group: 'selling',
  description:
    'Replace the go-to-market strategy of this campaign (markdown): target segments, positioning and offer, the one or two channels in focus and why, weekly cadence, metrics and targets, current experiments, what was dropped and why. It guides every future run, so keep it complete, specific and short (under ~800 words).',
  parameters: params({ strategy: str('The full new strategy, markdown.') }, ['strategy']),
  async run(args, ctx) {
    const strategy = args.strategy.trim();
    if (strategy.length < 40) return fail('The strategy is too short to guide future runs.');
    if (strategy.length > 12000) return fail('The strategy is too long (max 12,000 characters). Make it tighter.');
    await ctx.deps.repos.campaigns.update(ctx.campaign.id, { strategy });
    await ctx.log('Updated the go-to-market strategy', 'success', { chars: strategy.length });
    return ok(`Strategy saved (${strategy.length} chars). Future runs see it in their instructions.`, { redactedArgs: { strategy: `<${strategy.length} chars>` } });
  },
});

const requestSpendTool = defineTool<{ amount_usd: number; description: string; site?: string; price?: number; currency?: string }>({
  name: 'request_spend',
  group: 'selling',
  description:
    "Get permission to spend money (ads, paid listings, tools, any purchase) BEFORE buying. In full autonomy a purchase within the owner's monthly spend allowance is approved immediately; otherwise the owner is asked and this run waits up to 10 minutes. An approval covers ONE purchase on the vendor's site, up to the amount: purchase buttons elsewhere, a second purchase, or a button or total that shows a higher price stay blocked. Every approved spend is recorded against the allowance. Never enter card details yourself.",
  parameters: params(
    {
      amount_usd: num('Total amount in USD, including tax and fees.'),
      description: str('What you will buy, from whom, and why it is worth it.'),
      site: str("Host name of the vendor where you will pay, e.g. \"ads.example.com\". Default: the current page's site."),
      price: num('Only when the vendor charges in another currency: the total in that currency as the page shows it.'),
      currency: str('Only with price: the three-letter currency code, e.g. "EUR".'),
    },
    ['amount_usd', 'description'],
  ),
  run: (args, ctx) => requestSpend(ctx, { amountUsd: args.amount_usd, description: args.description, site: args.site, price: args.price, currency: args.currency }),
});

export const SELLING_TOOLS: AgentTool[] = [
  savePage,
  getPage,
  listPages,
  createLink,
  listLinks,
  getMetrics,
  listLeads,
  updateLead,
  recordConversion,
  generateImage,
  updateStrategy,
  requestSpendTool,
];
