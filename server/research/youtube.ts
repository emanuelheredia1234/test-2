import type { Brain, CallMeta } from '../llm/types';
import { NoProviderError } from '../util/errors';
import { hostMatches } from '../util/misc';
import { normalizeUrl } from '../util/net';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const DEFAULT_QUESTION = 'Summarise the key points of this video, with concrete examples, numbers and steps where it gives them.';

/** Canonical https://www.youtube.com/watch?v=<id> for a YouTube video link; null for anything else. */
export function youtubeVideoUrl(raw: string): string | null {
  const normalized = normalizeUrl(raw);
  if (!normalized) return null;
  const url = new URL(normalized);
  const host = url.hostname.toLowerCase();
  let id: string | null = null;
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1] ?? null;
  } else if (hostMatches(host, 'youtube.com')) {
    const [first, second] = url.pathname.split('/').filter(Boolean);
    if (first === 'watch') id = url.searchParams.get('v');
    else if (first && ['shorts', 'embed', 'live', 'v'].includes(first)) id = second ?? null;
  } else {
    return null;
  }
  return id && VIDEO_ID.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

/** Ask the video-capable model (Gemini) a question about a public YouTube video. */
export async function watchYoutube(
  brain: Brain,
  meta: Omit<CallMeta, 'role'>,
  rawUrl: string,
  rawQuestion: string,
  signal?: AbortSignal,
): Promise<string> {
  const url = youtubeVideoUrl(rawUrl);
  if (!url) {
    throw new Error(`Not a YouTube video link: "${rawUrl.slice(0, 200)}". Only youtube.com and youtu.be video URLs can be watched.`);
  }
  if (!(await brain.can('video'))) {
    throw new NoProviderError(
      'Watching YouTube videos needs a Google (Gemini) API key, which is not configured. Add one under Settings → AI providers, ' +
        'or open the video page in the browser and read its description and transcript instead.',
    );
  }
  const question = rawQuestion.trim().slice(0, 2000) || DEFAULT_QUESTION;
  const res = await brain.video(meta, { url, question, signal });
  const answer = res.text.trim();
  if (!answer) throw new Error(`The video model returned no answer for ${url} (stop reason: ${res.stop}).`);
  return answer;
}
