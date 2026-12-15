import type { CDPSession } from 'playwright-core';
import { createLogger, type Logger } from '../util/log';
import { errorMessage, hostMatches } from '../util/misc';
import { assertPublicUrl, isPrivateAddress, UnsafeUrlError } from '../util/net';

/** Schemes a frame may show without a network check (local documents and Chromium's own error pages). */
const LOCAL_SCHEMES = new Set(['about:', 'data:', 'blob:', 'chrome-error:']);
const CACHE_MS = 60_000;

export interface UrlGuardOptions {
  allowHosts: () => string[];
  blockedDomains: () => Promise<string[]>;
  log?: Logger;
}

/**
 * Decides which URLs the browser may show the agent: http(s) on public addresses, not on the owner's block list,
 * plus the explicitly allowed hosts (the app itself, test servers). Verdicts for hostnames are cached briefly
 * because document requests are checked while the browser waits.
 */
export class UrlGuard {
  private cache = new Map<string, { reason: string | null; at: number }>();
  private log: Logger;

  constructor(private opts: UrlGuardOptions) {
    this.log = opts.log ?? createLogger('browser:guard');
  }

  isAllowedHost(host: string): boolean {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    return this.opts.allowHosts().some((a) => a.toLowerCase() === h);
  }

  /** null when `rawUrl` may be shown, otherwise a short reason. */
  async check(rawUrl: string): Promise<string | null> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return 'it is not a valid URL';
    }
    if (LOCAL_SCHEMES.has(url.protocol)) return null;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `only http and https pages can be opened (got ${url.protocol})`;
    const blocked = await this.opts.blockedDomains().catch(() => [] as string[]);
    const host = url.hostname.toLowerCase();
    if (blocked.some((d) => hostMatches(host, d))) return `${host} is on the owner's blocked-domain list`;
    const key = `${host}|${blocked.join(',')}|${this.opts.allowHosts().join(',')}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.reason;
    let reason: string | null = null;
    try {
      await assertPublicUrl(url.toString(), { allowHosts: this.opts.allowHosts(), blockedDomains: blocked });
    } catch (err) {
      reason = err instanceof UnsafeUrlError ? err.message : errorMessage(err);
    }
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(key, { reason, at: Date.now() });
    return reason;
  }

  /**
   * Synchronous best-effort verdict for frame URLs collected during observation (no DNS): blocks other schemes,
   * IP literals in private ranges, local host names, blocked domains and hosts that were recently refused.
   */
  quickCheck(rawUrl: string, blocked: string[]): string | null {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return 'it is not a valid URL';
    }
    if (LOCAL_SCHEMES.has(url.protocol)) return null;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `unsupported scheme ${url.protocol}`;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (blocked.some((d) => hostMatches(host, d))) return `${host} is on the owner's blocked-domain list`;
    if (this.isAllowedHost(host)) return null;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      return `${host} is a private host`;
    }
    if (/^[\d.]+$/.test(host) || host.includes(':')) {
      if (isPrivateAddress(host)) return `${host} is a private address`;
    }
    for (const [key, verdict] of this.cache) {
      if (verdict.reason && key.startsWith(`${host}|`)) return verdict.reason;
    }
    return null;
  }

  /**
   * Intercept every document request (main frame, iframes, redirect hops) of one page target and fail those the
   * guard refuses, before any byte of the response reaches the page.
   */
  async attachFetchGuard(cdp: CDPSession, onBlocked: (url: string, reason: string, mainFrame: boolean) => void): Promise<void> {
    let mainFrameId: string | null = null;
    try {
      const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
      mainFrameId = tree.frameTree.frame.id;
    } catch {
      /* the main-frame id only decides how the block is reported */
    }
    cdp.on('Fetch.requestPaused', (event: { requestId: string; request: { url: string }; frameId?: string }) => {
      void (async () => {
        let reason: string | null;
        try {
          reason = await this.check(event.request.url);
        } catch (err) {
          reason = `could not be checked (${errorMessage(err)})`;
        }
        try {
          if (reason) {
            await cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
            onBlocked(event.request.url, reason, event.frameId === mainFrameId);
          } else {
            await cdp.send('Fetch.continueRequest', { requestId: event.requestId });
          }
        } catch (err) {
          this.log.debug('fetch guard could not answer a paused request', errorMessage(err));
        }
      })();
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
  }
}
