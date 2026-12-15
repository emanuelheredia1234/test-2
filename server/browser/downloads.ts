import type { Download } from 'playwright-core';
import type { Repos } from '../db/repos';
import { errorMessage, truncate } from '../util/misc';

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function mimeForName(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** A file name safe to store and to show: no path parts or control characters, bounded length. */
function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return truncate(cleaned || 'download', 120, '');
}

/**
 * Store a finished browser download as a campaign-less file (kind "download"). Returns a notice for the model.
 * Downloads over 25 MB are cancelled.
 */
export async function storeDownload(download: Download, repos: Pick<Repos, 'files'>): Promise<string> {
  const name = safeFileName(download.suggestedFilename());
  try {
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      if (size > MAX_DOWNLOAD_BYTES) {
        stream.destroy();
        await download.cancel().catch(() => undefined);
        await download.delete().catch(() => undefined);
        return `A download of "${name}" was stopped: it is larger than 25 MB.`;
      }
      chunks.push(buf);
    }
    const failure = await download.failure();
    if (failure) return `The download of "${name}" failed: ${failure}.`;
    const file = await repos.files.create({
      campaignId: null,
      name,
      mime: mimeForName(name),
      kind: 'download',
      data: Buffer.concat(chunks),
      meta: { sourceUrl: truncate(download.url().replace(/[?#].*$/, ''), 500) },
    });
    await download.delete().catch(() => undefined);
    return `Downloaded "${name}" (${Math.max(1, Math.round(size / 1024))} KB); it is saved as file ${file.id}.`;
  } catch (err) {
    return `The download of "${name}" could not be saved: ${truncate(errorMessage(err), 200)}.`;
  }
}
