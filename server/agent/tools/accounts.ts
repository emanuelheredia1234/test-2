import { randomInt } from 'node:crypto';
import type { AccountEntry } from '../../../shared/types';
import type { PageElement } from '../../browser/types';
import { hostMatches, hostOf } from '../../util/misc';
import type { AgentTool } from '../types';
import { bool, defineTool, fail, int, ok, params, str } from './shared';

/**
 * The credentials vault. Passwords are generated here and stored encrypted; the model can never read or set one.
 * fill_credentials types them straight into the page and keeps them out of every result, log line and event.
 */

const ACCOUNT_STATUSES: AccountEntry['status'][] = ['active', 'needs_login', 'needs_verification', 'blocked'];

export function generatePassword(style: 'strong' | 'alnum' = 'strong', length = 20): string {
  const sets = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789'];
  if (style === 'strong') sets.push('!#$%&*+-=?@^_');
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]!);
  while (chars.length < length) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

function siteOf(input: string): string {
  const raw = input.trim().toLowerCase();
  return hostOf(/^[a-z]+:\/\//.test(raw) ? raw : `https://${raw}`) || raw.replace(/^www\./, '');
}

const bareHost = (host: string) => host.trim().toLowerCase().replace(/^www\./, '');

/** "localhost:3000" → "http://localhost:3000/"; undefined when the input names no explicit port. */
function originWithPort(input: string): string | undefined {
  const raw = input.trim().toLowerCase();
  const local = /^(localhost|127\.|\[::1\])/.test(raw);
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `${local ? 'http' : 'https'}://${raw}`);
    return u.port ? `${u.protocol}//${u.host}/` : undefined;
  } catch {
    return undefined;
  }
}

/** A login_url the agent gives: a page of the account's own site (or a subdomain of it). */
function loginHostFor(site: string, loginUrl: string): string | null {
  const host = hostOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(loginUrl) ? loginUrl : `https://${loginUrl}`);
  return host && hostMatches(host, site) ? host : null;
}

/** The explicit, non-default port of a URL ('' when there is none). */
function portOf(url: string): string {
  try {
    return new URL(url).port;
  } catch {
    return '';
  }
}

/**
 * The exact hosts credentials of `a` may be typed on: the site itself, plus the host of its sign-in page when the
 * owner set it or it lies on the site. No other subdomain: on platforms with user subdomains (medium.com,
 * substack.com, sites.google.com) those belong to strangers. When the sign-in page has a non-default port
 * ("http://localhost:8080/login"), the account belongs to that origin only and the entries are "host:port".
 */
export function credentialHosts(a: Pick<AccountEntry, 'site' | 'loginUrl' | 'createdBy'>): string[] {
  const site = bareHost(a.site);
  const hosts = [site];
  const login = a.loginUrl ? hostOf(a.loginUrl) : '';
  if (login && login !== site && (a.createdBy === 'owner' || hostMatches(login, site))) hosts.push(login);
  const port = a.loginUrl ? portOf(a.loginUrl) : '';
  return port ? hosts.map((h) => `${h}:${port}`) : hosts;
}

/** The entry of `hosts` the page `url` is on ("host:port" entries need that port), or null. */
function pageEntry(url: string, hosts: string[]): string | null {
  const host = hostOf(url);
  if (!host) return null;
  const withPort = `${host}:${portOf(url)}`;
  return hosts.find((h) => (h.includes(':') ? h === withPort : h === host)) ?? null;
}

function describeAccount(a: AccountEntry): string {
  return `[${a.id}] ${a.site} · ${a.username || '(no username)'}${a.label ? ` · ${a.label}` : ''} · ${a.status} · password ${a.hasPassword ? 'stored' : 'not stored'}${
    a.loginUrl ? ` · login ${a.loginUrl}` : ''
  }${a.notes ? `\n   notes: ${a.notes.slice(0, 300)}` : ''}`;
}

const listAccounts = defineTool<{ site?: string }>({
  name: 'list_accounts',
  group: 'accounts',
  description:
    'List accounts in the vault (site, username, status, whether a password is stored). Passwords are never shown; sign in with fill_credentials.',
  parameters: params({ site: str('Only accounts for this site, e.g. "reddit.com".') }),
  async run(args, ctx) {
    const list = await ctx.deps.repos.accounts.list({ site: args.site ? siteOf(args.site) : undefined });
    const visible = list.filter((a) => a.campaignId === null || a.campaignId === ctx.campaign.id);
    if (visible.length === 0) return ok(args.site ? `No stored account for ${siteOf(args.site)}.` : 'The vault is empty.');
    return ok(visible.map(describeAccount).join('\n'));
  },
});

const saveAccount = defineTool<{
  site: string;
  username: string;
  label?: string;
  generate_password?: boolean;
  password_style?: 'strong' | 'alnum';
  login_url?: string;
  notes?: string;
  status?: AccountEntry['status'];
}>({
  name: 'save_account',
  group: 'accounts',
  description:
    'Store an account in the vault BEFORE filling a sign-up form, so the password is generated and kept safely: generate_password=true creates a random password (style "alnum" for sites that reject symbols) that you never see. Then type the username/e-mail yourself and put the password in with fill_credentials. Saving the same site and username again updates the entry (an existing password is kept).',
  parameters: params(
    {
      site: str('Hostname, e.g. "reddit.com".'),
      username: str('Username or e-mail used to sign in.'),
      label: str('What the account is for, e.g. "business page".'),
      generate_password: bool('Generate and store a new random password.'),
      password_style: str('Password characters (default strong).', ['strong', 'alnum']),
      login_url: str('Sign-in page URL.'),
      notes: str('Anything useful later (2FA method, profile URL). Never secrets.'),
      status: str('Account state.', ACCOUNT_STATUSES),
    },
    ['site', 'username'],
  ),
  async run(args, ctx) {
    const { repos } = ctx.deps;
    const site = siteOf(args.site);
    if (!site.includes('.')) return fail('site must be a hostname such as "reddit.com".');
    const username = args.username.trim().slice(0, 200);
    const existing = (await repos.accounts.list({ site })).find(
      (a) => a.site === site && a.username.toLowerCase() === username.toLowerCase() && (a.campaignId === null || a.campaignId === ctx.campaign.id),
    );
    // A site given with a port ("localhost:3000") is that origin only: its address becomes the sign-in page, which
    // binds the credentials to the port (credentialHosts).
    const loginUrl = args.login_url?.trim() || originWithPort(args.site);
    if (loginUrl && !loginHostFor(site, loginUrl)) return fail(`login_url must be a page of ${site} (or one of its subdomains); the account was not saved.`);
    if (loginUrl && existing?.createdBy === 'owner' && loginUrl !== existing.loginUrl) {
      return fail(`The ${site} account was set up by the owner: its sign-in page can only be changed by the owner in the vault. Nothing was saved.`);
    }
    const password = args.generate_password && !existing?.hasPassword ? generatePassword(args.password_style ?? 'strong') : undefined;
    const fields = { label: args.label, loginUrl, notes: args.notes?.slice(0, 2000), status: args.status };
    const account = existing
      ? await repos.accounts.update(existing.id, { ...fields, ...(password ? { password } : {}) })
      : await repos.accounts.create({ campaignId: ctx.campaign.id, site, username, password: password ?? null, createdBy: 'agent', ...fields });
    if (!account) return fail('The account could not be saved.');
    await ctx.log(`${existing ? 'Updated' : 'Saved'} account for ${site} (${username})`, 'info', { accountId: account.id });
    const pw = password
      ? ` A new ${args.password_style === 'alnum' ? 'letters-and-digits' : 'strong'} password was generated and stored; type it with fill_credentials(account_id "${account.id}").`
      : args.generate_password && existing?.hasPassword
        ? ' It already had a password, which was kept.'
        : '';
    return ok(`${existing ? 'Updated' : 'Saved'} ${describeAccount(account)}.${pw}`);
  },
});

const updateAccount = defineTool<{ id: string; status?: AccountEntry['status']; notes?: string; username?: string }>({
  name: 'update_account',
  group: 'accounts',
  description: 'Update the status (e.g. needs_verification, blocked), notes or username of a vault entry after something changed.',
  parameters: params(
    { id: str('Account id.'), status: str('New state.', ACCOUNT_STATUSES), notes: str('New notes (never secrets).'), username: str('New username.') },
    ['id'],
  ),
  async run(args, ctx) {
    const a = await ctx.deps.repos.accounts.get(args.id);
    if (!a || (a.campaignId !== null && a.campaignId !== ctx.campaign.id)) return fail(`No account ${args.id}.`);
    const username = args.username?.trim() || undefined;
    if (username && a.createdBy === 'owner' && username !== a.username) {
      return fail(`The ${a.site} account was set up by the owner: only the owner can change its username. Nothing was updated.`);
    }
    const updated = await ctx.deps.repos.accounts.update(a.id, { status: args.status, notes: args.notes?.slice(0, 2000), username });
    return updated ? ok(`Updated ${describeAccount(updated)}`) : fail(`Account ${args.id} could not be updated.`);
  },
});

const isTextInput = (e: PageElement) =>
  !e.sensitive &&
  (e.tag === 'input' || e.tag === 'textarea' || e.role === 'textbox' || e.role === 'combobox') &&
  !['checkbox', 'radio', 'submit', 'button', 'hidden', 'file', 'search', 'password'].includes((e.attrs.type ?? '').toLowerCase());

const USERNAME_HINT = /e-?mail|user|login|phone|account|handle|identifier|sign.?in/i;

/** Locate the username and password inputs of a sign-in form in a snapshot. */
export function findLoginFields(elements: PageElement[]): { username?: number; password?: number } {
  const passwords = elements.filter((e) => e.sensitive === 'password');
  const password = (passwords.find((e) => e.inViewport) ?? passwords[0])?.index;
  const candidates = elements.filter(isTextInput);
  const hinted = (e: PageElement) => USERNAME_HINT.test(`${e.name} ${e.attrs.type ?? ''} ${e.attrs.placeholder ?? ''} ${e.attrs.autocomplete ?? ''}`);
  let username: number | undefined;
  if (password !== undefined) {
    const before = candidates.filter((e) => e.index < password);
    username = (before.filter(hinted).pop() ?? before.pop())?.index;
  } else {
    username = candidates.find(hinted)?.index;
  }
  return { username, password };
}

const fillCredentials = defineTool<{ account_id: string; username_index?: number; password_index?: number; submit?: boolean }>({
  name: 'fill_credentials',
  group: 'accounts',
  usesBrowser: true,
  description:
    "Sign in with a vault account: types the stored username and password into the sign-in form of the current page (fields are found automatically, or pass their indexes) and optionally submits. Only works on the account's own site. For two-step sign-ins (username first, password on the next screen) call it once per screen.",
  parameters: params(
    {
      account_id: str('Vault account id (see list_accounts).'),
      username_index: int('Index of the username/e-mail field, if automatic detection picks the wrong one.'),
      password_index: int('Index of the password field, if automatic detection picks the wrong one.'),
      submit: bool('Press Enter after filling to submit the form (default true).'),
    },
    ['account_id'],
  ),
  async run(args, ctx) {
    const { repos, browser } = ctx.deps;
    const account = await repos.accounts.get(args.account_id);
    if (!account || (account.campaignId !== null && account.campaignId !== ctx.campaign.id)) return fail(`No account ${args.account_id}. Call list_accounts.`);
    const secret = await repos.accounts.getSecret(account.id);
    const pageUrl = browser.status().url ?? '';
    const hosts = credentialHosts(account);
    if (!pageEntry(pageUrl, hosts)) {
      const port = portOf(pageUrl);
      const shown = hostOf(pageUrl) ? `${hostOf(pageUrl)}${port ? `:${port}` : ''}` : '';
      return fail(
        `The current page (${shown || 'no page'}) does not belong to ${account.site}. Credentials are only typed on ${hosts.join(' or ')}: open ${account.loginUrl ?? `the sign-in page of ${account.site}`} first. If this site signs in on another address, ask the owner to set it as the account's sign-in page in the vault.`,
      );
    }

    // The step's snapshot is the browser's latest observation, so its element numbers are the ones to type into;
    // observing again would renumber them under the rest of the step.
    const fresh = !(ctx.snapshot && ctx.snapshot.url === browser.status().url);
    const snap = fresh ? await browser.observe({ screenshot: false }) : ctx.snapshot!;
    const byIndex = new Map(snap.elements.map((e) => [e.index, e]));
    const found = findLoginFields(snap.elements);
    const userIdx = args.username_index ?? (args.password_index === undefined ? found.username : undefined);
    const passIdx = args.password_index ?? (args.username_index === undefined ? found.password : undefined);
    if (passIdx !== undefined && byIndex.get(passIdx)?.sensitive !== 'password') {
      return fail(`Element [${passIdx}] is not a password field, so the password was not typed. Use the index of an <input type=password>.`);
    }
    if (userIdx !== undefined && !(byIndex.get(userIdx) && isTextInput(byIndex.get(userIdx)!))) {
      return fail(`Element [${userIdx}] is not a text field for the username.`);
    }
    if (userIdx === undefined && passIdx === undefined) {
      return fail('No sign-in fields were found on this page. Open the sign-in form first (or pass username_index / password_index).');
    }
    if (passIdx !== undefined && !secret?.password) {
      return fail(`No password is stored for ${account.site}. Ask the owner to sign in once (ask_owner kind "login") or store one with save_account.`);
    }

    const submit = args.submit ?? true;
    const done: string[] = [];
    const scrub = (text: string) => (secret?.password ? text.split(secret.password).join('••••') : text);
    if (userIdx !== undefined) {
      if (!account.username) return fail(`The vault entry for ${account.site} has no username.`);
      const r = await browser.type({ index: userIdx, text: account.username, clear: true, enter: submit && passIdx === undefined, onlyHosts: hosts });
      if (!r.ok) return fail(`Could not type the username into [${userIdx}]: ${scrub(r.message)}`);
      done.push(`typed the username into [${userIdx}]`);
    }
    if (passIdx !== undefined && secret?.password) {
      const r = await browser.type({ index: passIdx, text: secret.password, clear: true, enter: submit, onlyHosts: hosts, secret: true });
      if (!r.ok) return fail(`Could not type the password into [${passIdx}]: ${scrub(r.message)}`);
      done.push(`typed the password into [${passIdx}]`);
    }
    if (submit) done.push('pressed Enter');
    const next =
      passIdx === undefined
        ? ' The password field was not on this page: continue to the next screen and call fill_credentials again.'
        : ' Check the new snapshot: if the site asks for a code, a confirmation or shows a CAPTCHA, use ask_owner.';
    return ok(`Account ${account.site} (${account.username}): ${done.join(', ')}.${next}`, {
      redactedArgs: { account_id: args.account_id, username_index: userIdx, password_index: passIdx, submit },
      ...(fresh ? { renumbered: true } : {}),
    });
  },
});

export const ACCOUNT_TOOLS: AgentTool[] = [listAccounts, saveAccount, updateAccount, fillCredentials];
