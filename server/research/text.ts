/**
 * Text normalisation for content that is shown to a language model: decoded, free of invisible characters and
 * control codes, with collapsed whitespace and no runs of blank or repeated lines.
 */

// Soft hyphen, zero-width characters, bidi controls and the BOM: invisible, and bidi controls can spoof text.
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// C0/C1 control characters except tab and newline.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const SPACE_RUN = /[ \t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/g;

/**
 * prose: whitespace inside lines is collapsed (HTML, PDF and Word text).
 * plain: lines keep their indentation and inner spacing (markdown, CSV, JSON).
 */
export type CleanMode = 'prose' | 'plain';

export function cleanText(text: string, mode: CleanMode = 'prose'): string {
  const lines = text
    .replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n')
    .replace(INVISIBLE, '')
    .replace(CONTROL, '')
    .split('\n');
  const out: string[] = [];
  let pendingBlank = false;
  let previous = '';
  for (const raw of lines) {
    const line = mode === 'prose' ? raw.replace(SPACE_RUN, ' ').trim() : raw.replace(/[\u00A0\u202F]/g, ' ').trimEnd();
    if (!line.trim()) {
      pendingBlank = out.length > 0;
      continue;
    }
    // Consecutive duplicates (repeated buttons, "Read more" links, PDF running headers) carry no information.
    if (mode === 'prose' && line === previous) continue;
    if (pendingBlank) out.push('');
    pendingBlank = false;
    out.push(line);
    previous = line;
  }
  return out.join('\n');
}

/** One-line version for titles and labels. */
export function cleanLine(text: string, max = 300): string {
  const line = cleanText(text).replace(/\n+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Cut `text` to at most `max` characters, preferring a line or word boundary near the end. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const floor = Math.floor(max * 0.85);
  const newline = cut.lastIndexOf('\n');
  if (newline >= floor) return cut.slice(0, newline).trimEnd();
  const space = cut.lastIndexOf(' ');
  if (space >= floor) return cut.slice(0, space).trimEnd();
  return cut;
}

function tryDecode(label: string, data: Uint8Array, opts: { fatal?: boolean; stream?: boolean } = {}): string | null {
  try {
    // stream:true leaves an incomplete multi-byte sequence at the end undecoded instead of treating it as an error.
    return new TextDecoder(label, { fatal: opts.fatal ?? false }).decode(data, { stream: opts.stream ?? false });
  } catch {
    return null;
  }
}

/** Charset declared in a Content-Type header value, or null. */
export function charsetOf(contentType: string | null | undefined): string | null {
  const m = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? '');
  return m?.[1]?.toLowerCase() ?? null;
}

/** Charset declared by a <meta> tag near the start of an HTML document, or null. */
export function sniffHtmlCharset(data: Uint8Array): string | null {
  const head = Buffer.from(data.subarray(0, 4096)).toString('latin1');
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head);
  return meta?.[1]?.toLowerCase() ?? null;
}

/**
 * Decode bytes to a string: byte-order mark first, then the declared charset, then strict UTF-8,
 * then windows-1252 (the de-facto default of legacy pages and text files).
 * `truncated`: the bytes were cut at a size limit, so the last character may be incomplete.
 */
export function decodeText(data: Uint8Array, charset?: string | null, truncated = false): string {
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return tryDecode('utf-8', data.subarray(3)) ?? '';
  if (data[0] === 0xff && data[1] === 0xfe) return tryDecode('utf-16le', data.subarray(2)) ?? '';
  if (data[0] === 0xfe && data[1] === 0xff) return tryDecode('utf-16be', data.subarray(2)) ?? '';
  const declared = charset?.trim().toLowerCase();
  if (declared && declared !== 'utf-8' && declared !== 'utf8') {
    const decoded = tryDecode(declared, data);
    if (decoded !== null) return decoded;
  }
  return tryDecode('utf-8', data, { fatal: true, stream: truncated }) ?? tryDecode('windows-1252', data) ?? tryDecode('utf-8', data) ?? '';
}

/** true when the first bytes contain no NUL and few other control bytes (i.e. not a binary file). */
export function looksTextual(data: Uint8Array): boolean {
  const head = data.subarray(0, 2048);
  if (head.length === 0) return true;
  // UTF-16 text contains NULs but announces itself with a byte-order mark.
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) return true;
  let control = 0;
  for (const byte of head) {
    if (byte === 0) return false;
    if (byte < 8 || (byte > 13 && byte < 32 && byte !== 27)) control++;
  }
  return control / head.length < 0.02;
}
