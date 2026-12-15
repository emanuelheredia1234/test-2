import type { PageSnapshot } from './types';
import type { UrlGuard } from './guard';
import { scanPage, type ScanOutcome, type SnapshotRefs } from './observe';
import { evaluateIn, frameText } from './page-probes';
import { captureJpeg } from './screencast';
import { scrubSecrets } from './secrets';
import type { BrowserSession, Tab } from './session';
import { truncate } from '../util/misc';

const DEFAULT_MAX_ELEMENTS = 150;
const SCREENSHOT_QUALITY = 60;

export interface SnapshotInput {
  session: BrowserSession;
  tab: Tab;
  guard: UrlGuard;
  blocked: string[];
  viewport: { width: number; height: number };
  screenshot: boolean;
  maxElements?: number;
  notices: string[];
  /** Vault secrets typed earlier: hidden from the snapshot. */
  secrets?: string[];
}

/** Scan the active tab (retrying once when a navigation destroys the page context mid-scan). */
async function scanWithRetry(input: SnapshotInput): Promise<ScanOutcome> {
  const opts = {
    guard: input.guard,
    blocked: input.blocked,
    viewport: input.viewport,
    maxElements: Math.max(1, Math.min(500, Math.round(input.maxElements ?? DEFAULT_MAX_ELEMENTS))),
    secrets: input.secrets,
  };
  try {
    return await scanPage(input.tab.page, opts);
  } catch {
    await input.tab.page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined);
    await input.tab.verified;
    return scanPage(input.tab.page, opts);
  }
}

export async function buildSnapshot(input: SnapshotInput): Promise<{ snapshot: PageSnapshot; refs: SnapshotRefs | null }> {
  const { tab, viewport } = input;
  const url = tab.page.url();
  const blank = url === 'about:blank' || url === '';
  const [scan, jpeg] = await Promise.all([
    blank ? Promise.resolve(null) : scanWithRetry(input),
    input.screenshot && !blank ? captureJpeg(tab, SCREENSHOT_QUALITY).catch(() => null) : Promise.resolve(null),
  ]);
  const flags = new Set(scan?.flags ?? []);
  const status = tab.activity.mainStatus;
  if (url.startsWith('chrome-error://') || (status !== null && status >= 400)) flags.add('error-page');
  const secrets = input.secrets ?? [];
  const notices = input.notices.map((n) => scrubSecrets(n, secrets));
  if (status !== null && status >= 400 && !url.startsWith('chrome-error://')) notices.push(`The server answered HTTP ${status} for this page.`);
  if (scan?.revealed && jpeg) {
    notices.push('A password field on this page shows its value in clear text, so no screenshot was taken. Hide it again (its show/hide toggle) to get screenshots back.');
  }
  const shot = scan?.revealed ? null : jpeg;
  const title = scrubSecrets(scan?.title || tab.title || (await tab.page.title().catch(() => '')), secrets);
  const snapshot: PageSnapshot = {
    tabId: tab.id,
    url,
    title,
    viewport,
    scroll: scan?.scroll ?? { x: 0, y: 0, pageHeight: viewport.height, atBottom: true },
    elements: scan?.elements ?? [],
    elementsText: scan?.elementsText ?? '',
    omittedElements: scan?.omitted ?? 0,
    textExcerpt: scan?.text ?? '',
    flags: [...flags],
    notices,
    tabs: await input.session.tabInfos(),
    screenshot: shot ? { mime: 'image/jpeg', data: shot.toString('base64'), width: viewport.width, height: viewport.height } : null,
  };
  const refs: SnapshotRefs | null = scan
    ? { tabId: tab.id, url, scrollY: snapshot.scroll.y, frames: scan.frames, elements: scan.refs }
    : null;
  return { snapshot, refs };
}

/** A snapshot that explains why the browser cannot be observed right now. */
export function unavailableSnapshot(viewport: { width: number; height: number }, reason: string, notices: string[]): PageSnapshot {
  return {
    tabId: '',
    url: 'about:blank',
    title: '',
    viewport,
    scroll: { x: 0, y: 0, pageHeight: viewport.height, atBottom: true },
    elements: [],
    elementsText: '',
    omittedElements: 0,
    textExcerpt: '',
    flags: ['error-page'],
    notices: [...notices, `The browser is not available: ${truncate(reason, 300)}`],
    tabs: [],
    screenshot: null,
  };
}

const normalizeText = (text: string): string =>
  text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** innerText of the main document followed by each allowed child frame, normalised. */
export async function readTabText(tab: Tab, guard: UrlGuard, blocked: string[]): Promise<string> {
  const page = tab.page;
  const parts: string[] = [];
  parts.push(normalizeText(await evaluateIn(page.mainFrame(), frameText, null)));
  const frames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached() && !guard.quickCheck(f.url(), blocked)).slice(0, 11);
  const texts = await Promise.all(
    frames.map((f) =>
      Promise.race([
        evaluateIn(f, frameText, null).catch(() => ''),
        new Promise<string>((r) => setTimeout(() => r(''), 3_000)),
      ]),
    ),
  );
  frames.forEach((f, i) => {
    const t = normalizeText(texts[i] ?? '');
    if (t) parts.push(`--- embedded frame ${truncate(f.url(), 120)} ---\n${t}`);
  });
  return parts.filter(Boolean).join('\n\n');
}
