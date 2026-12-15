import { isProbablyReaderable, Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { cleanLine, cleanText } from './text';

export interface PageLink {
  /** Absolute http(s) URL without the #fragment. */
  url: string;
  /** Anchor text (or aria-label / title / image alt), one line. */
  text: string;
}

export interface HtmlExtract {
  title: string;
  /** Meta description, one line ('' when absent). */
  description: string;
  /** Readable main text: markdown-style headings and list items, one paragraph per line. */
  text: string;
  links: PageLink[];
  /** Target of an immediate <meta http-equiv="refresh"> redirect, if the page is only a redirect stub. */
  refreshUrl: string | null;
  /** The page loads scripts, so its content may only appear with JavaScript. */
  scripted: boolean;
}

/** Markup beyond this (after scripts, styles and SVG are dropped) is not parsed. */
const MAX_HTML_CHARS = 2_500_000;
const MAX_LINKS = 400;
/**
 * Readability is slow on linkedom (~0.13 ms per element, synchronous) and its own size guard does not work there
 * (getElementsByTagName('*') is empty), so very large pages skip it and use the body text.
 */
const MAX_READABILITY_ELEMENTS = 5_000;
/** Blocks that never carry readable text and often make up most of a modern page's bytes: [opener, closer]. */
const NON_CONTENT_BLOCKS: [string, string][] = [
  ['<!--', '-->'],
  ['<script', '</script'],
  ['<style', '</style'],
  ['<svg', '</svg'],
];

/** Never rendered as text. */
const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO',
  'SELECT', 'DATALIST', 'TEXTAREA', 'INPUT', 'BUTTON', 'HEAD', 'TITLE', 'META', 'LINK', 'MAP', 'DIALOG',
]);

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'CAPTION', 'CENTER', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'HEADER', 'HGROUP', 'HR', 'LEGEND', 'MAIN', 'NAV', 'OL',
  'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL',
]);

/** Site chrome that is noise for a reader: menus, footers, sidebars, overlays, hidden elements. */
const BOILERPLATE_SELECTOR = [
  'nav', '[role="navigation"]', 'footer', '[role="contentinfo"]', 'aside', '[role="complementary"]',
  '[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', '[hidden]', '[aria-hidden="true"]',
].join(',');
const CONSENT_PATTERN = /(^|[\s_-])(cookie|cookies|consent|gdpr|onetrust|cc-banner|cookiebanner)([\s_-]|$)/i;
const HIDDEN_STYLE = /(display\s*:\s*none|visibility\s*:\s*hidden)/i;

/** linkedom builds a broken tree from fragments; give it a complete html/head/body document. */
function toFullDocument(html: string): string {
  if (/<html[\s>]/i.test(html) && /<body[\s>]/i.test(html)) return html;
  let rest = html.replace(/<!doctype[^>]*>/gi, '').replace(/<\/?html[^>]*>/gi, '');
  let head = '';
  const headMatch = /<head[\s>][\s\S]*?<\/head>/i.exec(rest);
  if (headMatch) {
    head = headMatch[0].replace(/^<head[^>]*>/i, '').replace(/<\/head>$/i, '');
    rest = rest.replace(headMatch[0], '');
  }
  rest = rest.replace(/<\/?body[^>]*>/gi, '');
  return `<!DOCTYPE html><html><head>${head}</head><body>${rest}</body></html>`;
}

/**
 * Remove comments, scripts, styles and SVG before parsing. A single forward scan (linear time even for hostile
 * markup with thousands of unclosed tags); an unclosed block swallows the rest of the document, as in browsers.
 */
function stripNonContent(html: string): string {
  const lower = html.toLowerCase();
  const next = NON_CONTENT_BLOCKS.map(([open]) => lower.indexOf(open));
  const parts: string[] = [];
  let pos = 0;
  for (;;) {
    let k = -1;
    for (let j = 0; j < NON_CONTENT_BLOCKS.length; j++) {
      if (next[j] !== -1 && next[j] < pos) next[j] = lower.indexOf(NON_CONTENT_BLOCKS[j][0], pos);
      if (next[j] !== -1 && (k === -1 || next[j] < next[k])) k = j;
    }
    if (k === -1) break;
    const [open, close] = NON_CONTENT_BLOCKS[k];
    const start = next[k];
    // "<script" must end the tag name: "<scripted-widget>" is a custom element, not a script.
    if (open !== '<!--' && !/[\s/>]/.test(lower[start + open.length] ?? '>')) {
      parts.push(html.slice(pos, start + 1));
      pos = start + 1;
      continue;
    }
    parts.push(html.slice(pos, start));
    const end = lower.indexOf(close, start + open.length);
    if (end === -1) return parts.join('');
    const after = close === '-->' ? end + close.length : lower.indexOf('>', end) + 1;
    if (after === 0) return parts.join('');
    pos = after;
  }
  parts.push(html.slice(pos));
  return parts.join('');
}

/** Parse HTML (a full document or a fragment) into a DOM document, without scripts, styles, SVG and comments. */
export function parseDocument(html: string): Document {
  const lean = stripNonContent(html);
  return parseHTML(toFullDocument(lean.length > MAX_HTML_CHARS ? lean.slice(0, MAX_HTML_CHARS) : lean)).document;
}

function absoluteUrl(href: string, base: string | undefined): string | null {
  const value = href.trim();
  if (!value || /^(javascript|mailto|tel|data|blob|about):/i.test(value)) return null;
  try {
    const url = base ? new URL(value, base) : new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function collectLinks(document: Document, base: string | undefined): PageLink[] {
  const byUrl = new Map<string, PageLink>();
  const anchors = Array.from(document.querySelectorAll('a[href]')).slice(0, MAX_LINKS * 5);
  for (const a of anchors) {
    const url = absoluteUrl(a.getAttribute('href') ?? '', base);
    if (!url) continue;
    const label =
      cleanLine(a.textContent ?? '', 120) ||
      cleanLine(a.getAttribute('aria-label') ?? a.getAttribute('title') ?? a.querySelector('img[alt]')?.getAttribute('alt') ?? '', 120);
    const existing = byUrl.get(url);
    if (existing) {
      if (!existing.text && label) existing.text = label;
      continue;
    }
    byUrl.set(url, { url, text: label });
    if (byUrl.size >= MAX_LINKS) break;
  }
  return [...byUrl.values()];
}

function metaContent(document: Document, selector: string): string {
  return cleanLine(document.querySelector(selector)?.getAttribute('content') ?? '', 500);
}

function refreshTarget(document: Document, base: string | undefined): string | null {
  const content = document.querySelector('meta[http-equiv="refresh" i]')?.getAttribute('content') ?? '';
  const m = /^\s*(\d+)\s*[;,]\s*url\s*=\s*['"]?([^'"]+)/i.exec(content);
  if (!m || Number(m[1]) > 5 || !m[2]) return null;
  return absoluteUrl(m[2], base);
}

function removeAll(elements: Iterable<Element>): void {
  for (const el of Array.from(elements)) el.remove();
}

/** Drop site chrome so the remaining body is the page's own content. */
function stripBoilerplate(document: Document): void {
  removeAll(document.querySelectorAll('script, style, noscript, template, iframe, svg'));
  removeAll(document.querySelectorAll(BOILERPLATE_SELECTOR));
  // A <header> is often the hero section that carries the page's headline; drop only headers without an h1.
  removeAll(Array.from(document.querySelectorAll('header, [role="banner"]')).filter((el) => !el.querySelector('h1')));
  const suspicious = Array.from(document.querySelectorAll('[id], [class], [style]')).filter((el) => {
    if (el.tagName === 'BODY' || el.tagName === 'HTML' || el.tagName === 'MAIN') return false;
    if (HIDDEN_STYLE.test(el.getAttribute('style') ?? '')) return true;
    const marker = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
    return CONSENT_PATTERN.test(marker) && (el.textContent ?? '').length < 3000;
  });
  removeAll(suspicious);
}

/**
 * Render an element tree as readable text. Iterative (pages can be nested thousands of levels deep).
 * Headings become "#"-prefixed lines, list items "- " lines and table rows "a | b | c".
 */
function blockText(root: Node): string {
  const lines: string[] = [];
  let line = '';
  const PREFIX_ONLY = /^(#+|-)$/;
  // `closing` = the heading / list item itself ends; before that a bare "## " prefix waits for its text,
  // which may sit in a nested block element.
  const flush = (closing = false) => {
    const text = line.replace(/\s+/g, ' ').trim();
    if (!closing && PREFIX_ONLY.test(text)) return;
    line = '';
    if (text && text !== '|' && !PREFIX_ONLY.test(text)) lines.push(text);
  };
  type Entry = { node: Node; exit?: string };
  const stack: Entry[] = [{ node: root }];
  while (stack.length > 0) {
    const { node, exit } = stack.pop()!;
    if (exit) {
      if (exit !== 'INLINE') flush(exit === 'LI' || /^H[1-6]$/.test(exit));
      continue;
    }
    if (node.nodeType === 3) {
      line += node.nodeValue ?? '';
      continue;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) continue;
    const tag = node.nodeType === 1 ? (node as Element).tagName.toUpperCase() : 'DOCUMENT';
    if (SKIP_TAGS.has(tag)) continue;
    let mode = 'INLINE';
    if (tag === 'BR') {
      flush();
      continue;
    } else if (/^H[1-6]$/.test(tag)) {
      flush();
      if (lines.length > 0) lines.push('');
      line = `${'#'.repeat(Number(tag[1]))} `;
      mode = tag;
    } else if (tag === 'LI') {
      flush();
      line = '- ';
      mode = tag;
    } else if (tag === 'TD' || tag === 'TH') {
      if (line.trim()) line += ' | ';
    } else if (BLOCK_TAGS.has(tag) || tag === 'DOCUMENT') {
      flush();
      mode = tag;
    } else if (tag === 'IMG') {
      continue;
    }
    stack.push({ node, exit: mode });
    const children = node.childNodes;
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i]! });
  }
  flush();
  return cleanText(lines.join('\n'));
}

/** The main-content root when the page marks one up with enough text, else the body. */
function contentRoot(document: Document): Element | null {
  const main = document.querySelector('main, [role="main"]');
  if (main && (main.textContent ?? '').trim().length >= 200) return main;
  return document.body;
}

function readableArticle(document: Document): string {
  try {
    const article = new Readability<Node>(document, { serializer: (node) => node }).parse();
    return article?.content ? blockText(article.content) : '';
  } catch {
    // A page Readability cannot handle still has its body text.
    return '';
  }
}

/**
 * HTML → title, readable text and links. Article-like pages go through Readability; landing, pricing and other
 * marketing pages (which Readability tends to cut down to one section) use the body without site chrome.
 */
export function extractHtml(html: string, baseUrl?: string): HtmlExtract {
  const scripted = /<script\b/i.test(html);
  const document = parseDocument(html);
  const baseHref = document.querySelector('base[href]')?.getAttribute('href');
  const base = (baseHref && absoluteUrl(baseHref, baseUrl)) || baseUrl;

  const title =
    cleanLine(document.querySelector('title')?.textContent ?? '', 200) ||
    metaContent(document, 'meta[property="og:title"]') ||
    cleanLine(document.querySelector('h1')?.textContent ?? '', 200);
  const description = metaContent(document, 'meta[name="description" i]') || metaContent(document, 'meta[property="og:description"]');
  const links = collectLinks(document, base);
  const refreshUrl = refreshTarget(document, base);
  const small = document.querySelectorAll('*').length <= MAX_READABILITY_ELEMENTS;
  const readerable = small && isProbablyReaderable(document);

  stripBoilerplate(document);
  const root = contentRoot(document);
  const bodyText = root ? blockText(root) : '';
  let text = bodyText;
  // Readability mutates the document, so it runs last.
  const article = small && bodyText.length > 0 ? readableArticle(document) : '';
  const share = bodyText.length > 0 ? article.length / bodyText.length : 0;
  if (article.length >= 200 && share >= (readerable ? 0.25 : 0.6)) text = article;

  if (description && text.length < 200 && !text.includes(description)) text = text ? `${description}\n\n${text}` : description;
  return { title, description, text, links, refreshUrl, scripted };
}
