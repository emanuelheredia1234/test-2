/**
 * Server-side rewriting of agent-written landing pages: wiring `<form data-lead-form>` elements to the lead endpoint
 * and injecting the helper snippet. The HTML is not re-serialised; only the opening tags of lead forms are replaced,
 * so everything else reaches the visitor byte for byte.
 */

/** Elements whose content is raw text: a "<form" inside them is not markup. */
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);
/** Attributes the lead-form contract controls (the post must reach our endpoint, urlencoded, in this window). */
const CONTRACT_ATTRS = new Set(['method', 'action', 'enctype', 'target']);
const OFFSCREEN =
  'position:absolute!important;left:-10000px!important;top:auto!important;width:1px!important;height:1px!important;overflow:hidden!important';

export const HONEYPOT_FIELD = 'company_website';
/** Marks the injected hidden-field block so the client helper does not add a second one. */
export const FIELDS_MARKER = 'data-rm-fields';

interface Attr {
  name: string;
  /** The attribute exactly as written, e.g. `class="x"`. */
  raw: string;
}

interface StartTag {
  name: string;
  attrs: Attr[];
  start: number;
  /** Index just after the closing '>'. */
  end: number;
}

export function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f';

/**
 * Tokenise the start tag at html[start] (which is '<' followed by a letter), following the HTML tokenizer's rules
 * for attribute names and quoted/unquoted values. 'eof' = the document ends inside the tag; a browser would swallow
 * the rest of the document into it, so there is no more markup to find.
 */
function readStartTag(html: string, start: number): StartTag | 'eof' | null {
  const nameRe = /<([a-zA-Z][^\s/>]*)/y;
  nameRe.lastIndex = start;
  const m = nameRe.exec(html);
  if (!m) return null;
  const attrs: Attr[] = [];
  let p = start + m[0].length;
  for (;;) {
    while (p < html.length && (isSpace(html[p]) || html[p] === '/')) p++;
    if (p >= html.length) return 'eof';
    if (html[p] === '>') return { name: m[1]!.toLowerCase(), attrs, start, end: p + 1 };
    const attrStart = p++;
    while (p < html.length && !isSpace(html[p]) && html[p] !== '/' && html[p] !== '>' && html[p] !== '=') p++;
    const name = html.slice(attrStart, p).toLowerCase();
    let q = p;
    while (q < html.length && isSpace(html[q])) q++;
    if (html[q] === '=') {
      q++;
      while (q < html.length && isSpace(html[q])) q++;
      const quote = html[q];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, q + 1);
        if (close === -1) return 'eof';
        p = close + 1;
      } else {
        while (q < html.length && !isSpace(html[q]) && html[q] !== '>') q++;
        p = q;
      }
    }
    attrs.push({ name, raw: html.slice(attrStart, p) });
  }
}

function findRawTextEnd(html: string, tagName: string, from: number): number {
  const re = new RegExp(`</${tagName}(?=[\\s/>])`, 'ig');
  re.lastIndex = from;
  return re.exec(html)?.index ?? -1;
}

/** Where the next piece of markup starts after a comment / doctype / end tag at `lt`, or null for a start tag. */
function skipNonStartTag(html: string, lt: number): number | null {
  if (html.startsWith('<!-->', lt)) return lt + 5;
  if (html.startsWith('<!--->', lt)) return lt + 6;
  if (html.startsWith('<!--', lt)) {
    const end = html.indexOf('-->', lt + 4);
    return end === -1 ? html.length : end + 3;
  }
  const next = html[lt + 1];
  if (next === '!' || next === '?' || next === '/') {
    const end = html.indexOf('>', lt + 1);
    return end === -1 ? html.length : end + 1;
  }
  return null;
}

export interface LeadFormWiring {
  /** e.g. "/p/free-audit/lead" */
  action: string;
  /** Attribution copied from the page URL (already normalised). */
  channel: string;
  link: string;
}

function hiddenFields(w: LeadFormWiring): string {
  return (
    `<div ${FIELDS_MARKER} aria-hidden="true" style="${OFFSCREEN}">` +
    `<input type="text" name="${HONEYPOT_FIELD}" value="" tabindex="-1" autocomplete="off">` +
    `<input type="hidden" name="ch" value="${escapeAttr(w.channel)}">` +
    `<input type="hidden" name="l" value="${escapeAttr(w.link)}">` +
    `</div>`
  );
}

/**
 * Rewrite every `<form data-lead-form>`: method="post", action=<lead endpoint> (replacing any method, action,
 * enctype or target the page set), followed by the honeypot and the ch/l attribution fields.
 */
export function wireLeadForms(html: string, wiring: LeadFormWiring): { html: string; forms: number } {
  const out: string[] = [];
  let last = 0;
  let forms = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const skipped = skipNonStartTag(html, lt);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const tag = readStartTag(html, lt);
    if (tag === 'eof') break;
    if (tag === null) {
      i = lt + 1;
      continue;
    }
    if (tag.name === 'form' && tag.attrs.some((a) => a.name === 'data-lead-form')) {
      const kept = tag.attrs.filter((a) => !CONTRACT_ATTRS.has(a.name)).map((a) => a.raw);
      const opening = `<form ${[...kept, 'method="post"', `action="${escapeAttr(wiring.action)}"`].join(' ')}>`;
      out.push(html.slice(last, tag.start), opening, hiddenFields(wiring));
      last = tag.end;
      forms++;
    }
    i = tag.end;
    if (RAW_TEXT.has(tag.name)) {
      const close = findRawTextEnd(html, tag.name, tag.end);
      i = close === -1 ? html.length : close;
    }
  }
  out.push(html.slice(last));
  return { html: out.join(''), forms };
}

/** Insert `snippet` just before the last </body> (else before </html>, else at the end). */
export function injectBeforeBodyEnd(html: string, snippet: string): string {
  const lower = html.toLowerCase();
  let at = lower.lastIndexOf('</body');
  if (at === -1) at = lower.lastIndexOf('</html');
  if (at === -1) return html + snippet;
  return html.slice(0, at) + snippet + html.slice(at);
}

/** true when the text looks like a whole HTML document rather than a fragment. */
export function isCompleteDocument(html: string): boolean {
  return /<html[\s>]/i.test(html) && /<\/html\s*>/i.test(html);
}
