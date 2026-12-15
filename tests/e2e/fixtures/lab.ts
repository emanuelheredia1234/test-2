import { escapeHtml, html, json, type FixtureSite } from './server';

/**
 * "Lab": a fixture site for the owner-in-the-loop scenarios.
 *  - /board   an input playground at fixed CSS positions; every click, text change, key press and scroll is reported
 *             to POST /api/report, so tests read what really happened on the page from `state.reports`.
 *  - /signin  a sign-in form on a different host than the account's site (credentials must never be typed here);
 *             every value the page sees in its fields and every POST is recorded.
 */

export interface LabReport {
  type: 'click' | 'input' | 'key' | 'scroll' | 'signin-field';
  /** click: the element id; input: the field value; key: the key; scroll: window.scrollY; signin-field: field name. */
  value: string;
  at: number;
}

export interface LabSite extends FixtureSite {
  state: { reports: LabReport[]; signinPosts: Record<string, string>[] };
}

/** Where the board's controls are (CSS pixels of a 1280×800 viewport, page not scrolled). */
export const BOARD = {
  button: { x: 200, y: 140 },
  field: { x: 250, y: 270 },
  /** A spot that is neither the button nor the field. */
  blank: { x: 900, y: 600 },
} as const;

const BOARD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Lab board</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; height: 4000px; }
  #hit { position: absolute; left: 100px; top: 100px; width: 200px; height: 80px; }
  #field { position: absolute; left: 100px; top: 250px; width: 300px; height: 40px; box-sizing: border-box; }
  #out { position: absolute; left: 100px; top: 320px; }
</style>
</head>
<body>
<button id="hit" type="button">Hit me</button>
<input id="field" name="note" aria-label="Note" autocomplete="off">
<p id="out">Clicks: <span id="count">0</span></p>
<script>
  const report = (type, value) => fetch('/api/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type, value: String(value) }) });
  let clicks = 0;
  document.getElementById('hit').addEventListener('click', () => { clicks++; document.getElementById('count').textContent = String(clicks); report('click', 'hit'); });
  document.getElementById('field').addEventListener('input', (e) => report('input', e.target.value));
  document.addEventListener('keydown', (e) => report('key', e.key));
  let timer = null;
  window.addEventListener('scroll', () => { clearTimeout(timer); timer = setTimeout(() => report('scroll', Math.round(window.scrollY)), 150); });
</script>
</body>
</html>`;

const SIGNIN_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in · Lab</title></head>
<body>
<h1>Sign in to Lab</h1>
<form method="post" action="/signin">
  <label>Email <input name="email" type="email" autocomplete="username"></label>
  <label>Password <input name="password" type="password" autocomplete="current-password"></label>
  <button type="submit">Sign in</button>
</form>
<script>
  for (const el of document.querySelectorAll('input')) {
    el.addEventListener('input', () => fetch('/api/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'signin-field', value: el.name }) }));
  }
</script>
</body>
</html>`;

const TYPES = new Set<LabReport['type']>(['click', 'input', 'key', 'scroll', 'signin-field']);

export function labSite(): LabSite {
  const state: LabSite['state'] = { reports: [], signinPosts: [] };
  return {
    name: 'lab',
    state,
    routes: {
      'GET /': () => html('<!doctype html><title>Lab</title><h1>Lab</h1><p><a href="/board">Board</a> · <a href="/signin">Sign in</a></p>'),
      'GET /board': () => html(BOARD_HTML),
      'GET /signin': () => html(SIGNIN_HTML),
      'POST /signin': (req) => {
        state.signinPosts.push({ ...req.form });
        return html(`<!doctype html><title>Signed in</title><p>Hello ${escapeHtml(req.form.email ?? '')}</p>`);
      },
      'POST /api/report': (req) => {
        const type = req.form.type as LabReport['type'];
        if (TYPES.has(type)) state.reports.push({ type, value: String(req.form.value ?? '').slice(0, 500), at: Date.now() });
        return json({ ok: true });
      },
    },
  };
}
