// Realistic, fictional fixture data for the mock API ("Sprout Planner", a printable garden planner).
// All people, e-mails and sites are made up (example.* domains).

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const ago = (now, minutes) => new Date(now - minutes * 60_000).toISOString();

export const BRIEF = {
  name: 'Sprout Planner',
  oneLiner: 'A printable garden planner that tells you what to sow, when, for your frost dates.',
  description:
    'A 64-page printable planner for home vegetable gardeners: frost-date sowing calendar, bed layouts, succession planting and a harvest log.',
  category: 'Digital product / gardening',
  audience: ['New vegetable gardeners', 'Allotment holders', 'Homesteaders planning a first full season'],
  painPoints: ['Missing sowing windows', 'Crowded beds and wasted seed', 'No record of what worked last year'],
  benefits: ['Sow at the right time for your area', 'Plan beds in an evening', 'Better harvests year over year'],
  features: ['Frost-date calculator', '12 bed layout templates', 'Succession planting tables', 'Harvest log'],
  pricing: '$19 one-time, instant PDF download',
  offer: 'Free 1-page sowing calendar in exchange for an e-mail',
  proof: ['4.8/5 from 120 early buyers', 'Featured in a community gardening newsletter'],
  objections: [
    { objection: 'I can find calendars for free', answer: 'The planner adapts every date to your frost dates and ties it to your bed plan.' },
    { objection: 'Printing is a hassle', answer: 'Works on tablets too; print only the pages you need.' },
  ],
  differentiators: ['Frost-date driven', 'Made by a market gardener', 'No subscription'],
  tone: 'Warm, practical, encouraging; no hype',
  keywords: ['garden planner', 'vegetable garden planner printable', 'sowing calendar'],
  constraints: ['Do not promise yields', 'No discounts above 20% without asking'],
  unknowns: ['Do you ship printed copies?'],
};

export const STRATEGY = `## Positioning
Sprout Planner is the **frost-date driven** planner for first-season vegetable gardeners.

## Channels (in order)
1. **Reddit**: answer planning questions in r/gardening and r/vegetablegardening with a genuinely useful tip; link the free sowing calendar only when it fits.
2. **Pinterest**: pins for each sowing month pointing at the landing page.
3. **Garden-centre outreach**: offer a wholesale print licence.

## This week
- Grow the e-mail list with the free calendar (target 60 sign-ups).
- Test a 15% launch code if visitors keep asking about price.
`;

export function campaigns(now) {
  return [
    {
      id: 'cmp_sprout0001', name: 'Sprout Planner', status: 'active', sourceUrl: 'https://sproutplanner.example',
      goal: 'Buy the $19 printable planner', ctaUrl: 'https://sproutplanner.example/buy',
      notes: 'Keep the tone friendly. Our busiest months are February to April.', brief: BRIEF, strategy: STRATEGY,
      webhookKey: 'whk_demo_7f3a9c', onboardedAt: ago(now, 60 * 24 * 6), lastReviewAt: ago(now, 60 * 20),
      lastLearnAt: ago(now, 60 * 30), createdAt: ago(now, 60 * 24 * 6 + 30), updatedAt: ago(now, 60 * 20),
    },
    {
      id: 'cmp_seedswap02', name: 'Seed Swap Workshop', status: 'paused', sourceUrl: null,
      goal: 'Book a seat at the $25 online workshop', ctaUrl: 'https://sproutplanner.example/workshop',
      notes: '', brief: null, strategy: '', webhookKey: 'whk_demo_19b2e0', onboardedAt: null, lastReviewAt: null,
      lastLearnAt: null, createdAt: ago(now, 60 * 24 * 2), updatedAt: ago(now, 60 * 24 * 2),
    },
  ];
}

const task = (now, id, o) => ({
  id, campaignId: 'cmp_sprout0001', description: '', kind: 'other', status: 'todo', priority: 50, createdBy: 'agent',
  result: null, blockedReason: null, helpRequestId: null, notBefore: null, attempts: 0,
  createdAt: ago(now, 60 * 24 * 5), updatedAt: ago(now, 60), startedAt: null, finishedAt: null, ...o,
});

export function tasks(now) {
  return [
    task(now, 'tsk_landing01', { title: 'Build the planner landing page with an e-mail capture', kind: 'setup', status: 'done', priority: 95, result: 'Published /p/sprout-planner with a lead form and three tracked links.', startedAt: ago(now, 60 * 24 * 5), finishedAt: ago(now, 60 * 24 * 5 - 40), attempts: 1 }),
    task(now, 'tsk_reddit002', { title: 'Answer planning questions on r/gardening with a useful tip', description: 'Find 3 recent posts asking how to plan a vegetable garden. Reply with a concrete tip; mention the free calendar only when it fits.', kind: 'engage', status: 'in_progress', priority: 80, startedAt: ago(now, 12), attempts: 1 }),
    task(now, 'tsk_insta0003', { title: 'Post a spring-sowing carousel on Instagram', kind: 'publish', status: 'blocked', priority: 75, blockedReason: 'Needs you to sign in to Instagram once', helpRequestId: 'hlp_login0001', attempts: 1 }),
    task(now, 'tsk_blog00004', { title: 'Write a "Spring sowing calendar" article for the landing page', kind: 'content', priority: 70 }),
    task(now, 'tsk_garden005', { title: 'E-mail 10 garden centres about a wholesale print licence', kind: 'outreach', priority: 55, notBefore: new Date(now + 60 * 60_000 * 16).toISOString() }),
    task(now, 'tsk_review006', { title: 'Review week-one results and rebalance channels', kind: 'analysis', priority: 60, createdBy: 'system' }),
    task(now, 'tsk_pins00007', { title: 'Research Pinterest group boards for garden planners', kind: 'research', status: 'done', priority: 65, result: 'Found 6 active group boards; saved them to memory with rules for each.', finishedAt: ago(now, 60 * 30) }),
    task(now, 'tsk_fbgrp0008', { title: 'Share the launch post in a local gardening Facebook group', kind: 'publish', status: 'failed', priority: 40, result: 'The group needs admin approval for posts with links. Asked the admin; will not retry automatically.', finishedAt: ago(now, 60 * 26), attempts: 2 }),
    task(now, 'tsk_owner0009', { title: 'Mention that printed copies ship in March', kind: 'content', priority: 50, createdBy: 'owner' }),
  ];
}

const run = (now, id, o) => ({
  id, campaignId: 'cmp_sprout0001', taskId: null, kind: 'task', status: 'completed', title: '', provider: 'anthropic',
  model: 'claude-sonnet', steps: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, summary: null, error: null,
  startedAt: ago(now, 60), endedAt: ago(now, 50), ...o,
});

export function runs(now) {
  return [
    run(now, 'run_current01', { taskId: 'tsk_reddit002', status: 'running', title: 'Answer planning questions on r/gardening', steps: 7, inputTokens: 48210, outputTokens: 3120, costUsd: 0.21, startedAt: ago(now, 12), endedAt: null }),
    run(now, 'run_review002', { kind: 'review', title: 'Daily strategy review', steps: 9, inputTokens: 61200, outputTokens: 5400, costUsd: 0.33, summary: 'Reddit brings 70% of sign-ups; moved Pinterest up, paused Facebook groups.', startedAt: ago(now, 60 * 20 + 14), endedAt: ago(now, 60 * 20) }),
    run(now, 'run_onboard03', { kind: 'onboard', title: 'Onboarding: Sprout Planner', steps: 18, inputTokens: 140300, outputTokens: 12100, costUsd: 0.86, summary: 'Brief built, strategy written, 7 tasks created.', startedAt: ago(now, 60 * 24 * 6), endedAt: ago(now, 60 * 24 * 6 - 22) }),
    run(now, 'run_landing04', { taskId: 'tsk_landing01', title: 'Build the planner landing page', steps: 14, inputTokens: 90500, outputTokens: 14800, costUsd: 0.64, summary: 'Landing page published with lead form.', startedAt: ago(now, 60 * 24 * 5), endedAt: ago(now, 60 * 24 * 5 - 40) }),
    run(now, 'run_chat00005', { kind: 'chat', title: 'Reply to the owner', steps: 2, inputTokens: 9800, outputTokens: 420, costUsd: 0.04, summary: 'Answered the question about printed copies.', startedAt: ago(now, 60 * 3 + 2), endedAt: ago(now, 60 * 3) }),
    run(now, 'run_fbgroup06', { taskId: 'tsk_fbgrp0008', status: 'failed', title: 'Share the launch post in a Facebook group', steps: 6, inputTokens: 30100, outputTokens: 1900, costUsd: 0.15, error: 'Posting requires admin approval', startedAt: ago(now, 60 * 26 + 9), endedAt: ago(now, 60 * 26) }),
  ];
}

export const CURRENT_STEPS = [
  { note: 'Open r/gardening and sort by new to find planning questions.', tool: 'navigate', args: { url: 'https://www.reddit.com/r/gardening/new/' }, url: 'https://www.reddit.com/r/gardening/new/' },
  { note: 'Search the subreddit for "first vegetable garden plan".', tool: 'type', args: { text: 'first vegetable garden plan' }, url: 'https://www.reddit.com/r/gardening/new/' },
  { note: 'Read the top question: a beginner asking when to start tomatoes indoors.', tool: 'click', args: { label: 'When do I start tomatoes?' }, url: 'https://www.reddit.com/r/gardening/comments/abc123/' },
  { note: 'Check their region from the post: zone 6, last frost around May 10.', tool: 'scroll', args: { dy: 600 }, url: 'https://www.reddit.com/r/gardening/comments/abc123/' },
  { note: 'Draft a reply: start tomatoes 6–8 weeks before last frost, so mid-March.', tool: 'think', args: {}, url: 'https://www.reddit.com/r/gardening/comments/abc123/' },
  { note: 'Post the reply with the free sowing calendar link.', tool: 'click', args: { label: 'Comment' }, url: 'https://www.reddit.com/r/gardening/comments/abc123/' },
  { note: 'Go back to the list for the next question.', tool: 'navigate', args: { url: 'https://www.reddit.com/r/gardening/new/' }, url: 'https://www.reddit.com/r/gardening/new/' },
];

export function stepsFor(now, runId, count) {
  return CURRENT_STEPS.slice(0, count).map((s, i) => ({
    id: `stp_${runId.slice(4, 10)}${i}`, runId, index: i, note: s.note,
    actions: [{ tool: s.tool, args: s.args, ok: true, result: s.tool === 'navigate' ? 'Loaded' : 'Done' }],
    url: s.url, costUsd: 0.03, createdAt: ago(now, 12 - i * 1.5),
  }));
}

export function help(now) {
  const base = { campaignId: 'cmp_sprout0001', runId: null, response: null, resolvedAt: null };
  return [
    { ...base, id: 'hlp_login0001', taskId: 'tsk_insta0003', kind: 'login', title: 'Sign in to Instagram', detail: 'I need to post the spring-sowing carousel. Please sign in once in the live browser; I will keep the session for next time.', url: 'https://www.instagram.com/accounts/login/', options: [], status: 'open', createdAt: ago(now, 46) },
    { ...base, id: 'hlp_approve02', taskId: null, kind: 'approval', title: 'Offer a 15% launch code?', detail: 'Three visitors asked about price this week. A 15% code for the first 50 buyers costs at most $143 in margin. Shall I add it to the landing page?', url: null, options: ['Approve', 'Not now'], status: 'open', createdAt: ago(now, 95) },
    { ...base, id: 'hlp_answer003', taskId: null, kind: 'question', title: 'Do you ship printed copies?', detail: 'Visitors ask whether a printed version exists.', url: null, options: [], status: 'resolved', response: 'Yes, from March, $34 including shipping.', createdAt: ago(now, 60 * 30), resolvedAt: ago(now, 60 * 29) },
  ];
}

export function messages(now) {
  const m = (id, role, minutes, content) => ({ id, campaignId: 'cmp_sprout0001', role, content, createdAt: ago(now, minutes) });
  return [
    m('msg_000001', 'agent', 60 * 24 * 6 - 25, "Hi! I've read the Sprout Planner site and set up a plan:\n\n1. **Landing page** with a free sowing calendar to collect e-mails\n2. **Reddit**: helpful answers in gardening communities\n3. **Pinterest** pins for each sowing month\n\nOne question: *do you ship printed copies?* Visitors will ask."),
    m('msg_000002', 'owner', 60 * 24 * 6 - 40, 'Sounds good. Printed copies ship from March, $34 with shipping. Please keep the tone friendly and never pushy.'),
    m('msg_000003', 'agent', 60 * 24 * 6 - 42, "Got it, saved as a fact: printed copies from March at $34. I'll keep every post helpful first and only link the planner when it answers the question."),
    m('msg_000004', 'owner', 60 * 3 + 4, 'How is it going so far? Anything I should do?'),
    m('msg_000005', 'agent', 60 * 3, "Week one so far:\n\n| Channel | Clicks | Sign-ups |\n|---|---:|---:|\n| Reddit | 184 | 17 |\n| Pinterest | 61 | 4 |\n| Direct | 38 | 2 |\n\nReddit works best, so I'm spending most time there. Two things need you:\n\n- **Sign in to Instagram** once (see *Needs you* on Home)\n- Decide on the **15% launch code**\n\nFull numbers are on the [landing page report](/results)."),
  ];
}

/** What each fixture lead submitted beyond name/e-mail/message (same shape as the real server: extra fields + origin). */
export const LEAD_DATA = {
  led_000001: { page: 'sprout-planner', channel: 'reddit', link: 'rd-beds', 'garden size': 'Two 4×8 ft raised beds', zone: '6b' },
  led_000002: { page: 'sprout-planner', channel: 'reddit', link: 'rd-tomato' },
  led_000003: { channel: 'email', organisation: 'Allotment Society North', members: '30', 'preferred contact': 'E-mail, weekday mornings' },
  led_000004: { page: 'sprout-planner', channel: 'pinterest', link: 'pin-march', zone: '8a' },
  led_000005: { page: 'sprout-planner', channel: 'direct' },
  led_000006: { page: 'sprout-planner', channel: 'reddit', link: 'rd-beds' },
};

export function leads(now) {
  const l = (id, name, email, minutes, status, source, message, value = null) => ({
    id, campaignId: 'cmp_sprout0001', name, email, phone: '', message, source, status, value, notes: '', data: LEAD_DATA[id] ?? {},
    createdAt: ago(now, minutes), updatedAt: ago(now, minutes),
  });
  return [
    l('led_000001', 'Maya R.', 'maya.r@example.com', 35, 'new', 'sprout-planner', 'Does it work for raised beds?'),
    l('led_000002', 'Tom Okafor', 'tom.o@example.net', 60 * 5, 'new', 'rd-tomato', ''),
    l('led_000003', 'Allotment Society North', 'hello@allotment-north.example', 60 * 22, 'contacted', 'email', 'Interested in 30 printed copies for members.', 600),
    l('led_000004', 'Jun P.', 'jun.p@example.org', 60 * 30, 'qualified', 'pin-march', 'Is there a zone 8 version?'),
    l('led_000005', 'Sara Lind', 'sara.l@example.com', 60 * 50, 'won', 'sprout-planner', '', 19),
    l('led_000006', 'Kofi A.', 'kofi.a@example.com', 60 * 70, 'won', 'rd-beds', '', 19),
    l('led_000007', 'Green Thumb Store', 'buyer@greenthumb.example', 60 * 96, 'lost', 'email', 'Not stocking digital products.'),
  ];
}

export function conversions(now) {
  return [
    { id: 'cnv_000001', campaignId: 'cmp_sprout0001', leadId: 'led_000005', amount: 19, currency: 'USD', source: 'pixel', note: '', createdAt: ago(now, 60 * 49) },
    { id: 'cnv_000002', campaignId: 'cmp_sprout0001', leadId: 'led_000006', amount: 19, currency: 'USD', source: 'webhook', note: '', createdAt: ago(now, 60 * 69) },
    { id: 'cnv_000003', campaignId: 'cmp_sprout0001', leadId: null, amount: 19, currency: 'USD', source: 'pixel', note: '', createdAt: ago(now, 60 * 8) },
  ];
}

export function pages(now, base) {
  return [
    { id: 'pag_planner01', campaignId: 'cmp_sprout0001', slug: 'sprout-planner', title: 'Sprout Planner: sow at the right time, every time', status: 'published', views: 1284, submissions: 41, url: `${base}/p/sprout-planner`, createdAt: ago(now, 60 * 24 * 5), updatedAt: ago(now, 60 * 20) },
    { id: 'pag_calendar2', campaignId: 'cmp_sprout0001', slug: 'spring-sowing-calendar', title: 'Spring sowing calendar (free)', status: 'draft', views: 0, submissions: 0, url: `${base}/p/spring-sowing-calendar`, createdAt: ago(now, 60 * 4), updatedAt: ago(now, 60 * 4) },
  ];
}

export function pageHtml(page) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${page.title}</title><style>body{font-family:system-ui,sans-serif;margin:0;color:#1f2328;background:#f6f8f4}main{max-width:40rem;margin:0 auto;padding:3rem 1.25rem}h1{font-size:2rem;line-height:1.2}form{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1.5rem}input{flex:1;min-width:12rem;padding:.75rem;border:1px solid #9aa5a0;border-radius:.5rem;font:inherit}button{padding:.75rem 1.25rem;border:0;border-radius:.5rem;background:#2f6f3e;color:#fff;font:inherit;font-weight:600}</style></head><body><main><h1>${page.title}</h1><p>A printable planner that turns your frost dates into a week-by-week sowing plan. Get the free one-page calendar first.</p><form method="post" action="/p/${page.slug}/lead"><label for="e" hidden>E-mail</label><input id="e" name="email" type="email" placeholder="you@example.com" required><button>Send me the calendar</button></form></main></body></html>`;
}

export function links(now, base) {
  const k = (id, code, label, channel, clicks, target = 'https://sproutplanner.example/buy') => ({
    id, campaignId: 'cmp_sprout0001', code, targetUrl: target, label, channel, clicks, url: `${base}/r/${code}`, createdAt: ago(now, 60 * 24 * 5),
  });
  return [
    k('lnk_000001', 'rd-tomato', 'Reddit: tomato timing answer', 'reddit', 121, `${base}/p/sprout-planner`),
    k('lnk_000002', 'rd-beds', 'Reddit: raised bed layouts', 'reddit', 63, `${base}/p/sprout-planner`),
    k('lnk_000003', 'pin-march', 'Pinterest: March sowing pin', 'pinterest', 61, `${base}/p/sprout-planner`),
    k('lnk_000004', 'lp-buy', 'Landing page: buy button', 'landing-page', 88),
  ];
}

export function accounts(now) {
  const a = (id, site, label, username, status, createdBy) => ({
    id, campaignId: null, site, label, username, hasPassword: true, loginUrl: `https://${site}/login`, status, notes: '',
    createdBy, createdAt: ago(now, 60 * 24 * 5), updatedAt: ago(now, 60 * 3),
  });
  return [
    a('acc_000001', 'reddit.com', 'Reddit', 'sproutplanner_help', 'active', 'agent'),
    a('acc_000002', 'instagram.com', 'Instagram', 'sproutplanner', 'needs_login', 'owner'),
    a('acc_000003', 'pinterest.com', 'Pinterest', 'hello@sproutplanner.example', 'active', 'agent'),
  ];
}

export function memories(now) {
  const mem = (id, kind, title, content, importance, o = {}) => ({
    id, campaignId: null, kind, title, content, tags: [], source: null, importance, uses: Math.round(importance * 3),
    status: 'active', createdBy: 'agent', createdAt: ago(now, 60 * 24 * 4), updatedAt: ago(now, 60 * 24), ...o,
  });
  return [
    mem('mem_000001', 'playbook', 'Lead with help, not the link', 'In communities, answer the actual question first; add a link only when it saves the reader time.', 5, { createdBy: 'seed', source: 'Community marketing playbook' }),
    mem('mem_000002', 'lesson', 'Specific dates beat generic advice on Reddit', 'Replies with exact sowing dates for the poster’s zone got 4× more upvotes and 3× more clicks.', 4, { campaignId: 'cmp_sprout0001', source: 'own experience' }),
    mem('mem_000003', 'skill', 'Posting a comment on Reddit', '1. Open the post. 2. Click the comment box. 3. Type the reply. 4. Click **Comment**. Wait for it to appear before leaving.', 3),
    mem('mem_000004', 'fact', 'Printed copies', 'Printed copies ship from March, $34 including shipping.', 4, { campaignId: 'cmp_sprout0001', createdBy: 'owner' }),
    mem('mem_000005', 'research', 'Pinterest group boards for planners', 'Six active boards accept planner pins; two require a request message first.', 3, { campaignId: 'cmp_sprout0001' }),
    mem('mem_000006', 'note', 'Busy season', 'February to April is peak interest; plan content ahead.', 2, { campaignId: 'cmp_sprout0001' }),
  ];
}

export function files(now) {
  return [
    { id: 'fil_000001', campaignId: 'cmp_sprout0001', name: 'sprout-planner-sample.pdf', mime: 'application/pdf', size: 1_482_113, kind: 'upload', isPublic: false, hasText: true, createdAt: ago(now, 60 * 24 * 6) },
    { id: 'fil_000002', campaignId: 'cmp_sprout0001', name: 'march-sowing-pin.png', mime: 'image/png', size: 284_002, kind: 'asset', isPublic: true, hasText: false, createdAt: ago(now, 60 * 24 * 2) },
  ];
}

/** 60 UTC days of metrics with a gentle upward trend. */
export function metricSeries(now, seed) {
  const rand = rng(seed);
  const out = [];
  for (let i = 59; i >= 0; i--) {
    const day = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
    const growth = 1 + (59 - i) / 40;
    const views = Math.round((40 + rand() * 40) * growth);
    const clicks = Math.round(views * (0.18 + rand() * 0.1));
    const leadCount = Math.round(clicks * (0.06 + rand() * 0.05));
    const sales = rand() < 0.35 + (59 - i) / 200 ? 1 + Math.floor(rand() * 2) : 0;
    out.push({ day, views, clicks, leads: leadCount, conversions: sales, revenue: sales * 19, costUsd: Math.round((1.5 + rand() * 3) * 100) / 100 });
  }
  return out;
}

/** Stored step logs for the finished fixture runs, so run details show a realistic history. */
export function pastSteps(now) {
  const make = (runId, endMinutes, defs) =>
    [runId, defs.map(([note, tool, args, ok = true, result = 'Done', url = null], i) => ({
      id: `stp_${runId.slice(4, 10)}h${i}`, runId, index: i + 1, note, actions: [{ tool, args, ok, result }], url,
      costUsd: 0.02 + (i % 3) * 0.015, createdAt: ago(now, endMinutes + (defs.length - i) * 1.3),
    }))];
  const site = 'https://sproutplanner.example/';
  const onboard = [
    ['Open the product website to learn what is being sold.', 'navigate', { url: site }, true, 'Loaded "Sprout Planner – printable garden planner"', site],
    ['Read the home page: a $19 printable planner for vegetable gardeners.', 'read_page', {}, true, 'Read 1,240 words', site],
    ['Open the pricing section.', 'click', { index: 14, label: 'Pricing' }, true, 'Scrolled to #pricing', `${site}#pricing`],
    ['Read the uploaded sample PDF for features and tone.', 'read_file', { name: 'sprout-planner-sample.pdf' }, true, 'Read 18 pages', null],
    ['Look up how competitors price printable planners.', 'web_search', { query: 'printable vegetable garden planner price' }, true, '10 results', null],
    ['Compare three competitor planners.', 'read_page', { url: 'https://example.org/best-garden-planners-2026' }, true, 'Read 2,310 words', 'https://example.org/best-garden-planners-2026'],
    ['Note the main objection: free calendars exist.', 'save_memory', { kind: 'fact', title: 'Main objection: free calendars' }, true, 'Saved', null],
    ['Check which subreddits discuss garden planning.', 'web_search', { query: 'reddit vegetable garden planning beginners' }, true, '10 results', null],
    ['Write the product brief.', 'update_brief', { fields: ['oneLiner', 'audience', 'painPoints', 'benefits', 'pricing', 'objections'] }, true, 'Brief saved', null],
    ['Draft the go-to-market strategy: Reddit, Pinterest, garden centres.', 'update_strategy', { length: 1840 }, true, 'Strategy saved', null],
    ['Create the first task: landing page with an e-mail capture.', 'create_task', { title: 'Build the planner landing page with an e-mail capture', priority: 95 }, true, 'Task created', null],
    ['Create a task to answer planning questions on Reddit.', 'create_task', { title: 'Answer planning questions on r/gardening with a useful tip', priority: 80 }, true, 'Task created', null],
    ['Create a task for a spring-sowing carousel on Instagram.', 'create_task', { title: 'Post a spring-sowing carousel on Instagram', priority: 75 }, true, 'Task created', null],
    ['Create a task for a sowing calendar article.', 'create_task', { title: 'Write a "Spring sowing calendar" article', priority: 70 }, true, 'Task created', null],
    ['Create a task to research Pinterest group boards.', 'create_task', { title: 'Research Pinterest group boards for garden planners', priority: 65 }, true, 'Task created', null],
    ['Create a review task for the end of week one.', 'create_task', { title: 'Review week-one results and rebalance channels', priority: 60 }, true, 'Task created', null],
    ['Ask the owner whether printed copies ship.', 'ask_owner', { question: 'Do you ship printed copies?' }, true, 'Message sent', null],
    ['Finish onboarding with a summary for the owner.', 'finish', { summary: 'Brief built, strategy written, 7 tasks created.' }, true, 'Finished', null],
  ];
  const landing = [
    ['Check the brief for the offer: free sowing calendar for an e-mail.', 'read_brief', {}, true, 'Read', null],
    ['Write the landing page headline and three benefits.', 'think', {}, true, 'Done', null],
    ['Build the page HTML with a sign-up form.', 'save_page', { slug: 'sprout-planner', title: 'Sprout Planner: sow at the right time, every time', bytes: 18342 }, true, 'Saved as draft', null],
    ['Open the draft to check it on a phone-sized screen.', 'navigate', { url: 'https://rainmaker.example/p/sprout-planner' }, true, 'Loaded', 'https://rainmaker.example/p/sprout-planner'],
    ['The form button is below the fold on phones; move it up.', 'save_page', { slug: 'sprout-planner', bytes: 18120 }, true, 'Saved', null],
    ['Publish the page.', 'publish_page', { slug: 'sprout-planner' }, true, 'Published', null],
    ['Create a tracked link for the buy button.', 'create_link', { label: 'Landing page: buy button', channel: 'landing-page', target: 'https://sproutplanner.example/buy' }, true, 'Created /r/lp-buy', null],
    ['Create a tracked link for Reddit answers about tomatoes.', 'create_link', { label: 'Reddit: tomato timing answer', channel: 'reddit' }, true, 'Created /r/rd-tomato', null],
    ['Create a tracked link for Reddit answers about raised beds.', 'create_link', { label: 'Reddit: raised bed layouts', channel: 'reddit' }, true, 'Created /r/rd-beds', null],
    ['Test the sign-up form with a test address.', 'type', { index: 7, text: 'test@example.com' }, true, 'Typed', 'https://rainmaker.example/p/sprout-planner'],
    ['Submit the test form.', 'click', { index: 8, label: 'Send me the calendar' }, true, 'Thank-you message shown', 'https://rainmaker.example/p/sprout-planner?thanks=1'],
    ['Delete the test lead.', 'delete_lead', { email: 'test@example.com' }, true, 'Deleted', null],
    ['Save a lesson about above-the-fold forms on phones.', 'save_memory', { kind: 'lesson', title: 'Keep the form above the fold on phones' }, true, 'Saved', null],
    ['Finish: landing page live with lead form and three tracked links.', 'finish', { summary: 'Landing page published with lead form.' }, true, 'Finished', null],
  ];
  const review = [
    ['Load the last 7 days of results.', 'get_metrics', { days: 7 }, true, '987 visits, 224 clicks, 18 leads, 4 sales', null],
    ['Break clicks down by channel.', 'get_metrics', { days: 7, by: 'channel' }, true, 'Reddit 184 · Pinterest 61 · direct 38', null],
    ['Reddit brings about 70% of sign-ups.', 'think', {}, true, 'Done', null],
    ['Read the lessons saved this week.', 'search_memory', { kind: 'lesson', q: 'reddit' }, true, '3 lessons', null],
    ['Facebook groups need admin approval; drop them for now.', 'update_task', { id: 'tsk_fbgrp0008', status: 'cancelled' }, true, 'Updated', null],
    ['Move the Pinterest research up the backlog.', 'update_task', { id: 'tsk_pins00007', priority: 70 }, true, 'Updated', null],
    ['Rewrite the strategy section "This week".', 'update_strategy', { length: 1920 }, true, 'Strategy saved', null],
    ['Save a lesson: specific dates beat generic advice.', 'save_memory', { kind: 'lesson', title: 'Specific dates beat generic advice on Reddit' }, true, 'Saved', null],
    ['Finish the review.', 'finish', { summary: 'Reddit brings 70% of sign-ups; moved Pinterest up, paused Facebook groups.' }, true, 'Finished', null],
  ];
  const fb = [
    ['Open the local gardening group on Facebook.', 'navigate', { url: 'https://www.facebook.com/groups/northgardeners' }, true, 'Loaded', 'https://www.facebook.com/groups/northgardeners'],
    ['Read the group rules before posting.', 'read_page', {}, true, 'Rule 3: posts with links need admin approval', 'https://www.facebook.com/groups/northgardeners/about'],
    ['Write the post with the planner link.', 'type', { index: 22, text: 'Spring is close! I made a free sowing calendar that works out dates from your last frost…' }, true, 'Typed', 'https://www.facebook.com/groups/northgardeners'],
    ['Click Post.', 'click', { index: 31, label: 'Post' }, false, 'A dialog says: "Your post is pending admin approval"', 'https://www.facebook.com/groups/northgardeners'],
    ['Message the admin to ask for approval.', 'click', { index: 12, label: 'Message admin' }, false, 'Messaging is limited for new accounts', 'https://www.facebook.com/groups/northgardeners'],
    ['Give up on this group for now and note why.', 'finish', { status: 'failed', reason: 'Posting requires admin approval' }, true, 'Finished', null],
  ];
  const chat = [
    ['Read the owner\'s question about printed copies.', 'read_messages', {}, true, '1 new message', null],
    ['Answer from the saved fact about printed copies.', 'reply', { length: 214 }, true, 'Sent', null],
  ];
  return [
    make('run_onboard03', 60 * 24 * 6 - 22, onboard),
    make('run_landing04', 60 * 24 * 5 - 40, landing),
    make('run_review002', 60 * 20, review),
    make('run_fbgroup06', 60 * 26, fb),
    make('run_chat00005', 60 * 3, chat),
  ];
}
