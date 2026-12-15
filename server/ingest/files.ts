import type { FileMeta } from '../../shared/types';
import type { Repos } from '../db/repos';
import {
  baseMime,
  cleanText,
  DOCX_MIME,
  extensionOf,
  extractDocument,
  isPdf,
  isZip,
  looksTextual,
  type DocumentKind,
} from '../research/extract';
import { badRequest, notFound } from '../util/errors';
import type { Logger } from '../util/log';
import { errorMessage } from '../util/misc';

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_TEXT_CHARS = 200_000;
const MAX_NAME_CHARS = 120;

const TEXT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  text: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
};
const HTML_EXTENSIONS = new Set(['html', 'htm', 'xhtml']);
const TEXT_MIMES = new Set(['text/plain', 'text/markdown', 'text/x-markdown', 'text/csv', 'text/tab-separated-values', 'application/json']);
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

// Control characters, bidi overrides and zero-width characters have no place in a file name.
const UNSAFE_NAME_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/**
 * Browsers send UTF-8 file names, which some multipart parsers hand over decoded as latin1 ("PrÃ¤sentation.pdf").
 * Re-decode when the result is valid UTF-8; genuine latin1 names never are.
 */
function repairMojibake(name: string): string {
  if (!/[\u00C0-\u00FF][\u0080-\u00BF]/.test(name) || /[^\u0000-\u00FF]/.test(name)) return name;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(name, 'latin1'));
  } catch {
    return name;
  }
}

/** A safe display/storage name: no directories, control characters or reserved punctuation; ≤ 120 chars. */
export function sanitizeFileName(raw: string): string {
  let name = repairMojibake(String(raw ?? '')).normalize('NFC');
  name = name.split(/[\\/]/).pop() ?? '';
  name = name
    .replace(UNSAFE_NAME_CHARS, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  if (!name) return 'file';
  if (name.length <= MAX_NAME_CHARS) return name;
  const ext = extensionOf(name);
  const suffix = ext && ext.length <= 10 ? `.${ext}` : '';
  return `${name.slice(0, MAX_NAME_CHARS - suffix.length).trimEnd()}${suffix}`;
}

/** Which documents get their text extracted: pdf, docx, txt, md, csv, json and html. */
export function uploadKind(name: string, mime: string, data: Uint8Array): DocumentKind | null {
  const ext = extensionOf(name);
  const type = baseMime(mime);
  if (isPdf(data)) return 'pdf';
  if (isZip(data)) return ext === 'docx' || type === DOCX_MIME ? 'docx' : null;
  if (!looksTextual(data)) return null;
  if (HTML_EXTENSIONS.has(ext) || type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (ext in TEXT_TYPES || TEXT_MIMES.has(type)) return 'text';
  return null;
}

/** The MIME type to store: from the detected document kind, else the extension, else a well-formed client value. */
export function storedMime(name: string, mime: string, kind: DocumentKind | null): string {
  const ext = extensionOf(name);
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'docx') return DOCX_MIME;
  if (kind === 'html') return 'text/html';
  if (kind === 'text') return TEXT_TYPES[ext] ?? (TEXT_MIMES.has(baseMime(mime)) ? baseMime(mime) : 'text/plain');
  const type = baseMime(mime);
  if (type && type !== 'application/octet-stream' && MIME_PATTERN.test(type)) return type;
  return IMAGE_TYPES[ext] ?? 'application/octet-stream';
}

export interface IngestFileContext {
  repos: Repos;
  log: Logger;
}

/** Store an owner upload (private) with its extracted text when it is a document. */
export async function ingestFile(ctx: IngestFileContext, campaignId: string, file: { name: string; mime: string; data: Buffer }): Promise<FileMeta> {
  if (!Buffer.isBuffer(file.data) || file.data.length === 0) throw badRequest('The file is empty');
  if (file.data.length > MAX_UPLOAD_BYTES) throw badRequest(`Files can be at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  if (!(await ctx.repos.campaigns.get(campaignId))) throw notFound('Campaign not found');

  const name = sanitizeFileName(file.name);
  const kind = uploadKind(name, file.mime ?? '', file.data);
  const meta: Record<string, unknown> = {};
  let text: string | null = null;
  if (kind) {
    try {
      const doc = await extractDocument({ kind, data: file.data, maxChars: MAX_TEXT_CHARS });
      const titled = doc.title && !doc.text.startsWith(doc.title) && kind === 'html' ? `# ${doc.title}\n\n${doc.text}` : doc.text;
      text = cleanText(titled, kind === 'text' ? 'plain' : 'prose') || null;
      meta.extracted = kind;
      if (doc.pages !== undefined) meta.pages = doc.pages;
      if (doc.truncated) meta.truncated = true;
    } catch (err) {
      // Keep the upload; only its text is missing. The owner sees hasText=false.
      meta.extractError = errorMessage(err);
      ctx.log.warn(`could not extract text from an uploaded ${kind} file: ${errorMessage(err)}`);
    }
  }
  return ctx.repos.files.create({
    campaignId,
    name,
    mime: storedMime(name, file.mime ?? '', kind),
    kind: 'upload',
    isPublic: false,
    data: file.data,
    textExtract: text,
    meta,
  });
}
