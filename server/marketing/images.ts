import type { FileMeta } from '../../shared/types';
import type { MarketingService } from '../deps';
import { badRequest } from '../util/errors';
import { truncate } from '../util/misc';
import { requireCampaign, type MarketingContext } from './context';
import { stripControl } from './visitor';

type AspectRatio = NonNullable<Parameters<MarketingService['generateImage']>[1]['aspectRatio']>;

const ASPECT_RATIOS: readonly AspectRatio[] = ['1:1', '16:9', '9:16', '4:3', '3:4', '4:5'];
const MAX_PROMPT = 4000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Identify the image format from its first bytes. Public files are served inline with their stored type, so the
 * type comes from the data itself rather than from what the provider claims.
 */
export function sniffImage(data: Buffer): { mime: string; ext: string } | null {
  const ascii = (from: number, to: number) => data.subarray(from, to).toString('latin1');
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (data.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return { mime: 'image/gif', ext: 'gif' };
  if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (data.length >= 12 && ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return { mime: 'image/avif', ext: 'avif' };
  return null;
}

function fileStem(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

/** "Hero Banner.PNG" → "hero-banner.jpg" for a JPEG; without a usable name, the first words of the prompt. */
export function imageFileName(name: string | undefined, prompt: string, ext: string): string {
  const stem = fileStem((name ?? '').trim().replace(/\.[a-z0-9]{1,5}$/i, '')) || fileStem(prompt.split(/\s+/).slice(0, 6).join(' '));
  return `${stem || 'image'}.${ext}`;
}

/** Absolute public URL of a file: <base>/f/<id>/<encoded name>. */
export function publicFileUrl(base: string, file: Pick<FileMeta, 'id' | 'name'>): string {
  return `${base}/f/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`;
}

type ImageService = Pick<MarketingService, 'generateImage' | 'fileUrl'>;

export function createImageService(ctx: MarketingContext): ImageService {
  const { repos, brain } = ctx;
  const fileUrl = (file: Pick<FileMeta, 'id' | 'name'>) => publicFileUrl(ctx.base(), file);

  return {
    fileUrl,

    async generateImage(meta, input) {
      const campaign = await requireCampaign(ctx, input.campaignId);
      const prompt = stripControl(String(input.prompt ?? '')).trim();
      if (!prompt) throw badRequest('Describe the image to generate');
      if (prompt.length > MAX_PROMPT) throw badRequest('The image description is too long (at most 4,000 characters)');
      if (input.aspectRatio !== undefined && !ASPECT_RATIOS.includes(input.aspectRatio)) {
        throw badRequest(`The aspect ratio must be one of ${ASPECT_RATIOS.join(', ')}`);
      }

      const result = await brain.image(
        { ...meta, campaignId: meta.campaignId ?? campaign.id },
        { prompt, aspectRatio: input.aspectRatio, signal: input.signal },
      );
      const data = Buffer.from(result.data);
      if (data.length === 0) throw new Error('The image model returned an empty image');
      if (data.length > MAX_IMAGE_BYTES) throw new Error('The image model returned an image larger than 20 MB');
      const format = sniffImage(data);
      if (!format) throw new Error(`The image model returned data that is not a PNG, JPEG, GIF, WebP or AVIF image (${truncate(result.mime, 40)})`);

      const file = await repos.files.create({
        campaignId: campaign.id,
        name: imageFileName(input.name, prompt, format.ext),
        mime: format.mime,
        kind: 'asset',
        isPublic: true,
        data,
        meta: { generated: true, prompt: truncate(prompt, 2000), model: result.model, aspectRatio: input.aspectRatio ?? '1:1' },
      });
      return { ...file, url: fileUrl(file) };
    },
  };
}
