import { randomBytes } from 'node:crypto';
import { escapeHtml, html, json, redirect, type FixtureRequest, type FixtureSite } from './server';

/**
 * "Murmur": a minimal third-party community site. Sign-up form, login form that sets a session cookie, a members-only
 * home page with a post composer, and GET /api/posts (JSON) so tests can read what was published.
 * Everything is kept in memory (`state`). Add a page: one more entry in `routes`.
 */

export const SESSION_COOKIE = 'murmur_session';

export interface MurmurUser {
  name: string;
  email: string;
  password: string;
  createdAt: string;
}

export interface MurmurPost {
  id: number;
  author: string;
  email: string;
  body: string;
  createdAt: string;
}

export interface SocialSite extends FixtureSite {
  state: {
    users: Map<string, MurmurUser>;
    sessions: Map<string, string>;
    posts: MurmurPost[];
    /** Every POST /login as the handler received it (to check what a sign-in really sent). */
    logins: { email: string; password: string; ok: boolean }[];
  };
}

function layout(title: string, main: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Murmur</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:0 auto;padding:16px}label{display:block;margin:8px 0}input,textarea{display:block;width:100%;padding:8px;margin-top:4px}button{margin-top:12px;padding:8px 16px}</style>
</head>
<body>
<header><a href="/"><strong>Murmur</strong></a> · the community for small business owners</header>
<main>
${main}
</main>
</body>
</html>`;
}

export function socialSite(): SocialSite {
  const state: SocialSite['state'] = { users: new Map(), sessions: new Map(), posts: [], logins: [] };
  let nextPost = 1;

  const currentUser = (req: FixtureRequest): MurmurUser | null => {
    const email = state.sessions.get(req.cookies[SESSION_COOKIE] ?? '');
    return email ? (state.users.get(email) ?? null) : null;
  };

  const feed = () =>
    state.posts.length === 0
      ? '<p>No posts yet.</p>'
      : `<ol class="feed">${[...state.posts]
          .reverse()
          .map((p) => `<li><article><strong>${escapeHtml(p.author)}</strong><p>${escapeHtml(p.body)}</p></article></li>`)
          .join('')}</ol>`;

  return {
    name: 'social',
    state,
    routes: {
      'GET /': (req) => {
        const user = currentUser(req);
        return html(
          layout(
            'Welcome',
            `<h1>Talk shop with other small business owners</h1>
<p>Murmur is where independent service businesses swap tips, tools and wins. Members can post updates and links.</p>
${user ? `<p><a href="/home">Go to your feed</a></p>` : `<p><a href="/signup">Sign up</a> · <a href="/login">Log in</a></p>`}`,
          ),
        );
      },

      'GET /signup': (req) =>
        html(
          layout(
            'Sign up',
            `<h1>Create your Murmur account</h1>
${req.query.get('error') ? `<p role="alert">${escapeHtml(req.query.get('error')!)}</p>` : ''}
<form method="post" action="/signup">
  <label>Display name <input name="name" autocomplete="name" required></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="new-password" required minlength="8"></label>
  <button type="submit">Create account</button>
</form>
<p>Already a member? <a href="/login">Log in</a></p>`,
          ),
        ),

      'POST /signup': (req) => {
        const name = (req.form.name ?? '').trim();
        const email = (req.form.email ?? '').trim().toLowerCase();
        const password = req.form.password ?? '';
        if (!name || !email.includes('@') || password.length < 8) return redirect('/signup?error=Please+fill+in+every+field');
        if (state.users.has(email)) return redirect('/signup?error=That+email+is+already+registered');
        state.users.set(email, { name, email, password, createdAt: new Date().toISOString() });
        return redirect('/login?created=1');
      },

      'GET /login': (req) =>
        html(
          layout(
            'Log in',
            `<h1>Log in to Murmur</h1>
${req.query.get('created') ? '<p role="status">Your account was created. Log in to continue.</p>' : ''}
${req.query.get('error') ? '<p role="alert">Wrong email or password.</p>' : ''}
<form method="post" action="/login">
  <label>Email <input name="email" type="email" autocomplete="username" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">Log in</button>
</form>`,
          ),
        ),

      'POST /login': (req) => {
        const email = (req.form.email ?? '').trim().toLowerCase();
        const user = state.users.get(email);
        state.logins.push({ email, password: req.form.password ?? '', ok: !!user && user.password === (req.form.password ?? '') });
        if (!user || user.password !== (req.form.password ?? '')) return redirect('/login?error=1');
        const token = randomBytes(18).toString('hex');
        state.sessions.set(token, email);
        return redirect('/home', { 'set-cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax` });
      },

      'POST /logout': (req) => {
        state.sessions.delete(req.cookies[SESSION_COOKIE] ?? '');
        return redirect('/', { 'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0` });
      },

      'GET /home': (req) => {
        const user = currentUser(req);
        if (!user) return redirect('/login');
        return html(
          layout(
            'Your feed',
            `<h1>Welcome, ${escapeHtml(user.name)}</h1>
<form method="post" action="/posts">
  <label>New post <textarea name="body" rows="4" placeholder="Share something with the community" required></textarea></label>
  <button type="submit">Post</button>
</form>
<h2>Latest posts</h2>
${feed()}`,
          ),
        );
      },

      'POST /posts': (req) => {
        const user = currentUser(req);
        if (!user) return html(layout('Forbidden', '<p>Log in first.</p>'), 403);
        const body = (req.form.body ?? '').trim().slice(0, 2000);
        if (body) state.posts.push({ id: nextPost++, author: user.name, email: user.email, body, createdAt: new Date().toISOString() });
        return redirect('/home');
      },

      'GET /api/posts': () => json(state.posts),
    },
  };
}
