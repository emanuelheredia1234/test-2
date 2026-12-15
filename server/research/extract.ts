import zlib from 'node:zlib';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy, getMeta } from 'unpdf';
import { extractHtml, type PageLink } from './html';
import { charsetOf, cleanLine, cleanText, clip, decodeText, looksTextual, sniffHtmlCharset } from './text';

/**
 * Shared extraction helpers: bytes of a web page or document → clean text for the model.
 * HTML goes through Readability on a linkedom document (falling back to the body without site chrome),
 * PDFs through unpdf, Word documents through mammoth; plain text types are kept as they are.
 */

export { extractHtml, parseDocument, type HtmlExtract, type PageLink } from './html';
export { cleanLine, cleanText, clip, decodeText, looksTextual } from './text';

export type DocumentKind = 'html' | 'pdf' | 'docx' | 'text';

export interface ExtractedDocument {
  kind: DocumentKind;
  /** Document title ('' when unknown). */
  title: string;
  /** Meta description of an HTML page ('' otherwise). */
  description: string;
  text: string;
  /** true when `text` was cut at `maxChars`. */
  truncated: boolean;
  /** Links of an HTML page (empty for other kinds). */
  links: PageLink[];
  /** Page count of a PDF. */
  pages?: number;
  /** Immediate meta-refresh redirect of an HTML stub page. */
  refreshUrl?: string | null;
  /** The HTML page loads scripts (its content may only appear with JavaScript). */
  scripted?: boolean;
}

/** Text could not be extracted: corrupt, encrypted or oversized document. The message is meant for people. */
export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractError';
  }
}

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_BATCH_PAGES = 10;
/**
 * Work caps for one PDF: pages read and wall-clock time. A text-less PDF never reaches maxChars, and a file of a few
 * MB can hold tens of thousands of (empty) pages, so without these one document can keep the server busy for minutes.
 */
export const MAX_PDF_PAGES = 300;
const PDF_DEADLINE_MS = 20_000;
/** A .docx is a zip; refuse archives that would inflate beyond this (zip bombs). */
const MAX_DOCX_INFLATED_BYTES = 200 * 1024 * 1024;

export function isPdf(data: Uint8Array): boolean {
  return data.length > 4 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46 && data[4] === 0x2d;
}

export function isZip(data: Uint8Array): boolean {
  return data.length > 3 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

/** true when textual bytes start like an HTML document. */
export function looksLikeHtml(data: Uint8Array): boolean {
  if (!looksTextual(data)) return false;
  const head = Buffer.from(data.subarray(0, 2048)).toString('latin1').trimStart().toLowerCase();
  return /^(<!doctype html|<html[\s>]|<head[\s>])/.test(head) || /<(html|body|head)[\s>]/.test(head);
}

/** Lower-cased "type/subtype" without parameters, or ''. */
export function baseMime(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

/** Lower-cased extension of a file name or URL path, without the dot. */
export function extensionOf(nameOrPath: string): string {
  const last = nameOrPath.split(/[?#]/)[0]!.split('/').pop() ?? '';
  const dot = last.lastIndexOf('.');
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : '';
}

/**
 * Total uncompressed size of a zip, measured by actually inflating every entry (never trusting the sizes the archive
 * declares, which a zip bomb fakes). Each entry may inflate to at most its declared size, and the declared sizes
 * together to at most `limit`. Returns null when the archive cannot be read, Infinity when it is over a limit or lies.
 */
function zipInflatedSize(data: Uint8Array, limit: number): number | null {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const searchFrom = Math.max(0, buf.length - 22 - 65_535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= searchFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entries = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const found: { method: number; compressed: number; size: number; local: number }[] = [];
  let declared = 0;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(offset + 10);
    const compressed = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    if (size === 0xffffffff || compressed === 0xffffffff) return Number.POSITIVE_INFINITY; // zip64: far beyond any sane document
    declared += size;
    if (declared > limit) return Number.POSITIVE_INFINITY;
    found.push({ method, compressed, size, local: buf.readUInt32LE(offset + 42) });
    offset += 46 + buf.readUInt16LE(offset + 28) + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
  }
  let total = 0;
  for (const e of found) {
    // The parser reads each entry's bytes from its local header, with the compressed size from the central directory.
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) return null;
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    if (start + e.compressed > buf.length) return null;
    const body = buf.subarray(start, start + e.compressed);
    let real: number;
    if (e.method === 0) {
      real = body.length;
    } else if (e.method === 8) {
      try {
        real = zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, e.size) }).length;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return Number.POSITIVE_INFINITY;
        return null;
      }
    } else {
      return null; // only stored and deflated entries occur in Word documents
    }
    if (real > e.size) return Number.POSITIVE_INFINITY;
    total += real;
  }
  return total;
}

function pdfTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const title = cleanLine(raw.replace(/^Microsoft (Word|PowerPoint) - /i, ''), 200);
  return /^(untitled|document\d*)$/i.test(title) ? '' : title;
}

/** Text of a PDF, read in page batches until `maxChars` is reached. */
export async function extractPdf(data: Uint8Array, maxChars: number): Promise<{ title: string; text: string; pages: number; truncated: boolean }> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    // PDF.js takes ownership of (detaches) the bytes it is given: always hand it a copy.
    pdf = await getDocumentProxy(new Uint8Array(data));
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'PasswordException') throw new ExtractError('The PDF is password-protected');
    throw new ExtractError('The PDF could not be read (it may be damaged)');
  }
  try {
    const total = pdf.numPages;
    const title = pdfTitle((await getMeta(pdf).catch(() => null))?.info.Title);
    const parts: string[] = [];
    let chars = 0;
    const last = Math.min(total, MAX_PDF_PAGES);
    const deadline = Date.now() + PDF_DEADLINE_MS;
    let read = 0;
    for (let start = 1; start <= last && chars <= maxChars && Date.now() < deadline; start += PDF_BATCH_PAGES) {
      const pages = Array.from({ length: Math.min(PDF_BATCH_PAGES, last - start + 1) }, (_, i) => start + i);
      read = start + pages.length - 1;
      const { text } = await extractText(pdf, { pages });
      for (const page of text) {
        const clean = cleanText(page);
        if (!clean) continue;
        parts.push(clean);
        chars += clean.length + 2;
      }
    }
    const all = parts.join('\n\n');
    return { title, text: clip(all, maxChars), pages: total, truncated: all.length > maxChars || (read < total && chars <= maxChars) };
  } finally {
    await pdf.loadingTask.destroy().catch(() => undefined);
  }
}

/** Raw text of a Word (.docx) document. */
export async function extractDocx(data: Uint8Array, maxChars: number): Promise<{ text: string; truncated: boolean }> {
  const inflated = zipInflatedSize(data, MAX_DOCX_INFLATED_BYTES);
  if (inflated === null) throw new ExtractError('The Word document could not be read (it is not a valid .docx file)');
  if (inflated > MAX_DOCX_INFLATED_BYTES) throw new ExtractError('The Word document is too large to read');
  let raw: string;
  try {
    raw = (await mammoth.extractRawText({ buffer: Buffer.from(data.buffer, data.byteOffset, data.byteLength) })).value;
  } catch {
    throw new ExtractError('The Word document could not be read (it may be damaged or not a .docx file)');
  }
  const text = cleanText(raw);
  return { text: clip(text, maxChars), truncated: text.length > maxChars };
}

/** Extract text from bytes whose kind is already known. Throws ExtractError for unreadable documents. */
export async function extractDocument(input: {
  kind: DocumentKind;
  data: Uint8Array;
  /** Content-Type header value, for the charset of text and HTML. */
  contentType?: string | null;
  /** Where the bytes came from: resolves relative links of HTML. */
  url?: string;
  /** The bytes were cut at a size limit (text and HTML are still readable). */
  truncatedBytes?: boolean;
  maxChars: number;
}): Promise<ExtractedDocument> {
  const { kind, data, maxChars } = input;
  const empty = { description: '', links: [] as PageLink[] };
  switch (kind) {
    case 'pdf': {
      const pdf = await extractPdf(data, maxChars);
      return { kind, ...empty, title: pdf.title, text: pdf.text, truncated: pdf.truncated, pages: pdf.pages };
    }
    case 'docx': {
      const docx = await extractDocx(data, maxChars);
      return { kind, ...empty, title: '', text: docx.text, truncated: docx.truncated };
    }
    case 'html': {
      const html = decodeText(data, charsetOf(input.contentType) ?? sniffHtmlCharset(data), input.truncatedBytes);
      const page = extractHtml(html, input.url);
      return {
        kind,
        title: page.title,
        description: page.description,
        text: clip(page.text, maxChars),
        truncated: page.text.length > maxChars,
        links: page.links,
        refreshUrl: page.refreshUrl,
        scripted: page.scripted,
      };
    }
    case 'text': {
      const text = cleanText(decodeText(data, charsetOf(input.contentType), input.truncatedBytes), 'plain');
      return { kind, ...empty, title: '', text: clip(text, maxChars), truncated: text.length > maxChars };
    }
  }
}
