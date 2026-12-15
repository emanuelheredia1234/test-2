import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, type TestContext } from 'vitest';
import { createGoogleProvider, GOOGLE_DEFAULTS } from '../server/llm/google';
import { LlmError, type ToolSpec } from '../server/llm/types';

/**
 * Opt-in checks against the real Gemini API (they cost a little money):
 *   LIVE_GEMINI=1 npx vitest run tests/llm-google-live.test.ts
 * LIVE_GEMINI_DEEP=1 additionally starts (and cancels) one Deep Research run.
 * Calls that the API refuses for billing reasons (HTTP 402) are reported as skipped, not passed.
 */
const LIVE = Boolean(process.env.LIVE_GEMINI);
const provider = createGoogleProvider(process.env.GEMINI_API_KEY ?? 'dummy');
const FAST = GOOGLE_DEFAULTS.fast ?? 'gemini-flash-latest';

async function live<T>(ctx: TestContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof LlmError && err.status === 402) ctx.skip(`billing: ${err.message}`);
    throw err;
  }
}

/** A solid-colour PNG, built here so the test needs no fixture file. */
function solidPng(size: number, rgb: [number, number, number]): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, Buffer.from(rgb))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

describe.skipIf(!LIVE)('google adapter (live API)', () => {
  it('lists chat and image models with the default aliases first', async () => {
    const models = await provider.listModels();
    const ids = models.map((m) => m.id);
    for (const id of Object.values(GOOGLE_DEFAULTS)) expect(ids).toContain(id);
    expect(ids[0]).toBe('gemini-pro-latest');
    expect(models.find((m) => m.id === GOOGLE_DEFAULTS.image)?.image).toBe(true);
    expect(ids.some((id) => /embedding|tts/.test(id))).toBe(false);
  });

  it('validates the key with a free call', async () => {
    await expect(provider.validate()).resolves.toBeUndefined();
  });

  it('forces a tool call', async (ctx) => {
    const tools: ToolSpec[] = [
      {
        name: 'record_answer',
        description: 'Record the final answer',
        parameters: { type: 'object', properties: { answer: { type: 'integer', description: 'The number' } }, required: ['answer'] },
      },
    ];
    const res = await live(ctx, () =>
      provider.call({ model: FAST, system: 'Use the tool.', parts: [{ type: 'text', text: 'What is 2+3?' }], tools, requireTool: true, effort: 'low' }),
    );
    expect(res.stop).toBe('tool_calls');
    expect(res.toolCalls[0]?.name).toBe('record_answer');
    expect(Number(res.toolCalls[0]?.args.answer)).toBe(5);
    expect(res.usage.inputTokens).toBeGreaterThan(0);
  });

  it('answers in JSON mode', async (ctx) => {
    const res = await live(ctx, () =>
      provider.call({ model: FAST, system: 'Reply with JSON only.', parts: [{ type: 'text', text: 'Return {"capital": <capital of France>}' }], json: true, effort: 'low' }),
    );
    expect(JSON.parse(res.text)).toEqual({ capital: 'Paris' });
  });

  it('grounds answers with Google Search and returns citations', async (ctx) => {
    const res = await live(ctx, () =>
      provider.call({ model: FAST, system: 'Answer briefly.', parts: [{ type: 'text', text: 'Who won the UEFA Euro 2024 final?' }], webSearch: true, effort: 'low' }),
    );
    expect(res.text).toMatch(/spain/i);
    expect(res.citations.length).toBeGreaterThan(0);
    expect(res.citations[0]?.url).toMatch(/^https:\/\//);
  });

  it('reads an image part', async (ctx) => {
    const res = await live(ctx, () =>
      provider.call({
        model: FAST,
        system: '',
        parts: [
          { type: 'image', mime: 'image/png', data: solidPng(32, [220, 20, 20]) },
          { type: 'text', text: 'One word: what colour fills this image?' },
        ],
        effort: 'low',
      }),
    );
    expect(res.text).toMatch(/red/i);
  });

  it('understands a YouTube video', async (ctx) => {
    const res = await live(ctx, () =>
      provider.analyzeVideo!({ model: FAST, url: 'https://youtu.be/jNQXAC9IVRw', question: 'Which animal is the man standing in front of? One word.' }),
    );
    expect(res.text).toMatch(/elephant/i);
  });

  it('generates one image', async (ctx) => {
    const image = await live(ctx, () =>
      provider.generateImage!({ model: GOOGLE_DEFAULTS.image ?? 'gemini-nano-banana-3', prompt: 'A flat red circle on a white background', aspectRatio: '1:1' }),
    );
    expect(image.mime).toMatch(/^image\//);
    expect(image.data.length).toBeGreaterThan(1000);
  }, 180_000);

  it.skipIf(!process.env.LIVE_GEMINI_DEEP)('starts, polls and cancels a Deep Research run', async (ctx) => {
    const controller = new AbortController();
    const notes: string[] = [];
    const stopAfter = setTimeout(() => controller.abort(), 180_000);
    const result = await live(ctx, async () => {
      try {
        return await provider.deepResearch!({
          model: 'deep-research-preview-04-2026',
          question: 'Briefly: what is the typical price range of small-business CRM software?',
          maxMinutes: 4,
          signal: controller.signal,
          onProgress: (note) => {
            notes.push(note);
            if (notes.length >= 3) controller.abort();
          },
        });
      } catch (err) {
        if (err instanceof LlmError && err.kind === 'aborted') return null;
        throw err;
      } finally {
        clearTimeout(stopAfter);
      }
    });
    expect(notes[0]).toBe('Deep research started');
    if (result) expect(result.report.length).toBeGreaterThan(0);
  }, 300_000);
});
