import type { PageElement } from './types';

/**
 * Vault secrets the agent typed into pages (fill_credentials). A site's "show password" toggle, or a page that copies
 * a field into its text, would otherwise put them into the element list, the page text or the screenshot sent to
 * the model. Kept in memory only, for the life of the process.
 */

const MAX_SECRETS = 32;
/** Shortest part of a secret that still counts as the secret (for values the scanner cut short). */
const MIN_PARTIAL = 6;

export class SecretList {
  private items: string[] = [];

  add(secret: string): void {
    if (secret.length < 4) return;
    this.items = [secret, ...this.items.filter((s) => s !== secret)].slice(0, MAX_SECRETS);
  }

  list(): string[] {
    return this.items;
  }
}

export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join('••••');
  return out;
}

/** true when a field value (possibly cut short by the scanner, with a trailing "…") is, or holds, one of the secrets. */
function holdsSecret(value: string, secrets: string[]): boolean {
  const bare = value.replace(/…$/, '').trim();
  return secrets.some((s) => bare.includes(s) || (bare.length >= MIN_PARTIAL && s.includes(bare)));
}

/**
 * Hide secrets in a scanned element list (in place). A field whose value is a secret becomes a password field with
 * no value. Returns whether a password is shown in clear in the viewport (then no screenshot may be sent).
 */
export function concealElements(elements: PageElement[], secrets: string[]): boolean {
  let revealed = false;
  for (const e of elements) {
    if (secrets.length > 0) {
      const value = e.attrs.value;
      if (value && holdsSecret(value, secrets)) {
        delete e.attrs.value;
        e.attrs.filled = 'true';
        e.sensitive = 'password';
      }
      e.name = scrubSecrets(e.name, secrets);
      for (const [k, v] of Object.entries(e.attrs)) e.attrs[k] = scrubSecrets(v, secrets);
    }
    if (e.sensitive === 'password' && e.attrs.filled === 'true' && (e.attrs.type ?? '') !== 'password' && e.inViewport) revealed = true;
  }
  return revealed;
}
