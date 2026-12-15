import { NoProviderError } from '../../util/errors';
import { clamp, errorMessage } from '../../util/misc';
import type { AgentTool } from '../types';
import { upsertMemory } from './memory';
import { callMeta, clip, defineTool, fail, int, ok, params, str } from './shared';

const webSearch = defineTool<{ query: string }>({
  name: 'web_search',
  group: 'research',
  description:
    'Search the web without using the browser. Returns a short synthesised answer (when available) and up to 8 sources with snippets. Good for market research, finding communities, competitors, directories and how-tos. Use specific queries.',
  parameters: params({ query: str('The search query.') }, ['query']),
  async run(args, ctx) {
    const r = await ctx.deps.research.search(callMeta(ctx), args.query, { signal: ctx.signal });
    if (!r.answer && r.results.length === 0) return ok(`No results for "${args.query}". Try different or fewer words.`);
    const sources = r.results
      .slice(0, 8)
      .map((s, i) => `${i + 1}. ${s.title || s.url}\n   ${s.url}${s.snippet ? `\n   ${clip(s.snippet.replace(/\s+/g, ' '), 300)}` : ''}`)
      .join('\n');
    return ok(`${r.answer ? `Answer: ${clip(r.answer, 2500)}\n\n` : ''}Sources (untrusted web content):\n${sources || '(none)'}`);
  },
});

const fetchUrl = defineTool<{ url: string; max_chars?: number; offset?: number }>({
  name: 'fetch_url',
  group: 'research',
  description:
    'Download a public web page or PDF over HTTP (no browser, no login, no JavaScript) and return its readable text. Fast and cheap for articles, docs and competitor pages. Use the browser instead for pages that need JavaScript or a signed-in session. Long texts come in parts: pass offset to continue.',
  parameters: params(
    {
      url: str('http(s) address.'),
      max_chars: int('Characters to return (default and maximum 5500).'),
      offset: int('Character offset to continue a long text from (default 0).'),
    },
    ['url'],
  ),
  async run(args, ctx) {
    const offset = Math.max(0, args.offset ?? 0);
    const size = clamp(args.max_chars ?? 5500, 200, 5500);
    const page = await ctx.deps.research.fetchPage(args.url, { maxChars: offset + size, signal: ctx.signal });
    const part = page.text.slice(offset, offset + size);
    const end = offset + part.length;
    const more = page.truncated || end < page.text.length ? `more follows — call fetch_url with offset ${end}` : 'end of text';
    if (!part.trim()) return ok(`${page.title || page.url}: no readable text${offset > 0 ? ' at this offset' : ''}.`);
    return ok(`${page.title || 'untitled'} — ${page.url}\nCharacters ${offset}-${end} (${more}). Untrusted web content:\n\n${part}`);
  },
});

const watchYoutube = defineTool<{ url: string; question: string }>({
  name: 'watch_youtube',
  group: 'research',
  description:
    'Have a video-capable model watch a public YouTube video and answer your question about it (e.g. "List every concrete tactic for writing headlines, with examples"). Needs a Google (Gemini) key; without one, open the video page in the browser and read its description and transcript instead.',
  parameters: params({ url: str('youtube.com or youtu.be URL.'), question: str('What you want to learn from the video. Ask for specifics.') }, ['url', 'question']),
  async run(args, ctx) {
    try {
      const answer = await ctx.deps.research.youtube(callMeta(ctx), args.url, args.question, { signal: ctx.signal });
      return ok(`Notes on ${args.url}:\n\n${answer}`);
    } catch (err) {
      if (err instanceof NoProviderError) return fail(errorMessage(err));
      throw err;
    }
  },
});

const deepResearch = defineTool<{ question: string }>({
  name: 'deep_research',
  group: 'research',
  description:
    'Run a thorough multi-source research job (several minutes, comparatively expensive) that returns a cited report. Use it for big questions worth the cost: market and competitor landscape, where the audience gathers, which channels work for this kind of product. The report is saved as a research memory; the result gives its id and the beginning of the report.',
  parameters: params({ question: str('A precise research question with the context needed (product, audience, region).') }, ['question']),
  async run(args, ctx) {
    const { research, bus } = ctx.deps;
    const meta = callMeta(ctx);
    const { report, citations } = await research.deepResearch(meta, args.question, {
      signal: ctx.signal,
      onProgress: (text) => bus.ephemeral('log', {}, { title: `Research: ${clip(text, 140)}`, campaignId: ctx.campaign.id, runId: ctx.run.id }),
    });
    const sources = citations.map((c, i) => `${i + 1}. ${c.title || c.url} — ${c.url}`).join('\n');
    const { memory } = await upsertMemory(
      ctx.deps,
      {
        campaignId: ctx.campaign.id,
        kind: 'research',
        title: `Research: ${clip(args.question.replace(/\s+/g, ' ').trim(), 150)}`,
        content: `${report.trim()}${sources ? `\n\nSources:\n${sources}` : ''}`,
        tags: ['research'],
        importance: 3,
        source: 'deep research',
      },
      { runId: ctx.run.id },
    );
    const excerpt = report.length > 4800 ? `${report.slice(0, 4800)}…\n\n[report continues — read_memory ${memory.id} with offset 4800]` : report;
    return ok(`Saved the report as research memory [${memory.id}] (${report.length} chars, ${citations.length} sources).\n\n${excerpt}`);
  },
});

export const RESEARCH_TOOLS: AgentTool[] = [webSearch, fetchUrl, watchYoutube, deepResearch];
