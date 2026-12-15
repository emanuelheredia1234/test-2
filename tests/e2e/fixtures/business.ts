import { html, type FixtureSite } from './server';

/**
 * The owner's business website: Larkspur, an invented booking and billing app for independent dog walkers.
 * Facts the tests look for in what the model was shown are exported in BUSINESS_FACTS.
 * Add a page: one more entry in `routes` (and a link in NAV if the crawler should find it from the home page).
 */

export const BUSINESS = {
  name: 'Larkspur',
  tagline: 'Booking and billing for independent dog walkers',
  email: 'hello@larkspur.example',
};

/** Distinctive sentences from each page, to assert that crawled text reached the model. */
export const BUSINESS_FACTS = {
  home: 'Walk Report Cards',
  pricing: 'Solo plan costs $19 per month',
  about: 'founded in 2021 in Portland, Oregon',
  faq: 'Your clients never need to download an app',
};

const NAV: [string, string][] = [
  ['/', 'Home'],
  ['/pricing', 'Pricing'],
  ['/about', 'About'],
  ['/faq', 'FAQ'],
];

function page(title: string, main: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Larkspur</title>
  <meta name="description" content="${BUSINESS.tagline}.">
  <style>body{font-family:system-ui,sans-serif;max-width:860px;margin:0 auto;padding:0 16px;line-height:1.5}nav a{margin-right:16px}</style>
</head>
<body>
  <header>
    <strong>Larkspur</strong>
    <nav>${NAV.map(([href, label]) => `<a href="${href}">${label}</a>`).join('')}</nav>
  </header>
  <main>
${main}
  </main>
  <footer><p>© Larkspur Software LLC · <a href="mailto:${BUSINESS.email}">${BUSINESS.email}</a></p></footer>
</body>
</html>`;
}

const HOME = page(
  'Booking and billing for dog walkers',
  `<h1>Spend your day walking dogs, not chasing invoices</h1>
<p>Larkspur is the booking and billing app built for independent dog walkers. Clients book walks from a link you share,
you see the week's schedule on your phone, and invoices go out on their own.</p>
<h2>What you get</h2>
<ul>
  <li><strong>Online booking.</strong> Clients pick a slot from your availability; no more back-and-forth texts.</li>
  <li><strong>Walk Report Cards.</strong> After each walk Larkspur sends the owner a card with the route map, photos and notes, which clients love to share.</li>
  <li><strong>Automatic invoicing.</strong> Every Friday Larkspur bills each client for the week's walks and collects card payments.</li>
  <li><strong>Client portal.</strong> Owners update keys, vet details and feeding notes themselves.</li>
</ul>
<p>Walkers who switch to Larkspur save around four hours of admin a week, according to our 2024 customer survey of 212 walkers.</p>
<p><a href="/pricing">See pricing</a> · Start a 14-day free trial, no card required.</p>`,
);

const PRICING = page(
  'Pricing',
  `<h1>Simple pricing</h1>
<p>The Solo plan costs $19 per month and covers one walker with up to 40 active clients.</p>
<p>The Pack plan costs $39 per month for up to 3 walkers with unlimited clients and shared schedules.</p>
<p>Both plans include Walk Report Cards, online booking and automatic invoicing. Card payments are charged at 2.9% + 30¢ by our payment processor.</p>
<p>Every plan starts with a 14-day free trial, no card required. Cancel any time from the settings page.</p>`,
);

const ABOUT = page(
  'About us',
  `<h1>About Larkspur</h1>
<p>Larkspur was founded in 2021 in Portland, Oregon by Maya Ortiz, who walked dogs for six years and ran her business from a
spreadsheet and a stack of sticky notes. She built the tool she wished she had.</p>
<p>Today a team of seven builds Larkspur for more than 1,800 walkers across the United States and Canada.</p>`,
);

const FAQ = page(
  'FAQ',
  `<h1>Frequently asked questions</h1>
<h2>Do my clients need to install anything?</h2>
<p>Your clients never need to download an app: they book and pay from a link in the browser.</p>
<h2>Can I import my client list?</h2>
<p>Yes. Upload a CSV export from a spreadsheet or another app and Larkspur creates the client profiles.</p>
<h2>What happens when the trial ends?</h2>
<p>You choose a plan or your account pauses. Nothing is charged automatically.</p>
<h2>Is my data safe?</h2>
<p>Data is encrypted in transit and at rest and backed up daily. You can export everything at any time.</p>`,
);

export function businessSite(): FixtureSite {
  return {
    name: 'business',
    routes: {
      'GET /': () => html(HOME),
      'GET /pricing': () => html(PRICING),
      'GET /about': () => html(ABOUT),
      'GET /faq': () => html(FAQ),
      'GET /robots.txt': () => ({ headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /\n' }),
    },
  };
}
