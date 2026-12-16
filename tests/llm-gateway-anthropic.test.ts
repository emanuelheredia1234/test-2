import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Anthropic adapter against another base address (Replit AI Integrations): construction, Replit's defaults and
 * request rules per model family, and the degrade-once behaviour for optional features the gateway rejects. The SDK
 * client is mocked like in llm-anthropic.test.ts; the own-key requests are covered there, unchanged.
 */

const sdk = vi.hoisted(() => ({
  options: [] as unknown[],
  create: vi.fn(),
  stream: vi.fn(),
  list: vi.fn(),
  logs: [] as string[],
}));

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  class FakeAnthropic {
    beta = { messages: { create: sdk.create, stream: sdk.stream } };
    models = { list: sdk.list };
    constructor(options: unknown) {
      sdk.options.push(options);
    }
  }
  return { ...actual, default: FakeAnthropic, Anthropic: FakeAnthropic };
});

vi.mock('../server/util/log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/util/log')>();
  const write = (msg: string) => void sdk.logs.push(msg);
  const log = { debug: write, info: write, warn: write, error: write, child: () => log };
  return { ...actual, createLogger: () => log };
});

import { APIError } from '@anthropic-ai/sdk';
import { createAnthropicProvider } from '../server/llm/anthropic';
import { REPLIT_DEFAULTS } from '../server/llm/replit';
import { LlmError, type LlmRequest, type ProviderEndpoint } from '../server/llm/types';

const TOKEN = 'replit-anthropic-token';
const ENDPOINT: ProviderEndpoint = { baseUrl: 'http://localhost:1106/modelfarm/anthropic', profile: 'replit' };

function reply(model = 'claude-opus-5', content: unknown[] = [{ type: 'text', text: 'Hello', citations: null }]) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model,
    container: null,
    content,
    stop_reason: 'end_turn',
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: null },
  };
}

function rejection(message: string, status = 400): APIError {
  return APIError.generate(status, { type: 'error', error: { type: 'invalid_request_error', message } }, undefined, new Headers());
}

function request(over: Partial<LlmRequest> = {}): LlmRequest {
  return { model: 'claude-opus-5', system: 'You are a careful sales agent.', stable: ['Brief'], parts: [{ type: 'text', text: 'What next?' }], ...over };
}

/** Params of the n-th request, streamed or not. */
function sent(n: number): Record<string, unknown> {
  const all = [...sdk.create.mock.calls];
  return all[n]![0] as Record<string, unknown>;
}

beforeEach(() => {
  sdk.options.length = 0;
  sdk.logs.length = 0;
  sdk.create.mockReset();
  sdk.stream.mockReset();
  sdk.stream.mockImplementation((params: unknown, options: unknown) => ({ finalMessage: () => sdk.create(params, options) }));
  sdk.list.mockReset();
  sdk.create.mockResolvedValue(reply());
});

describe('anthropic adapter through a gateway', () => {
  it('is built against the base address with the token, and offers Replit defaults and web search', () => {
    const provider = createAnthropicProvider(` ${TOKEN} `, ENDPOINT);
    expect(sdk.options).toEqual([{ apiKey: TOKEN, baseURL: ENDPOINT.baseUrl, timeout: 300_000, maxRetries: 0 }]);
    expect(provider.defaults()).toEqual(REPLIT_DEFAULTS.anthropic);
    expect(provider.defaults()).toEqual({ agent: 'claude-opus-5', research: 'claude-opus-5', fast: 'claude-haiku-4-5' });
    expect(provider.webSearch).toBe(true);
    expect(provider.degraded?.()).toEqual([]);
  });

  it('sends Opus 5 adaptive thinking with effort, and Haiku 4.5 neither (it supports neither) with the classic search tool', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    await provider.call(request({ effort: 'high' }));
    const opus = sent(0);
    expect(opus).toMatchObject({ model: 'claude-opus-5', thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, max_tokens: 44_096 });
    expect(opus).not.toHaveProperty('temperature');
    expect(sdk.stream).toHaveBeenCalledTimes(1);

    sdk.create.mockResolvedValue(reply('claude-haiku-4-5'));
    await provider.call(request({ model: 'claude-haiku-4-5', webSearch: true }));
    const haiku = sent(1);
    expect(haiku).toMatchObject({ model: 'claude-haiku-4-5', max_tokens: 4096, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }] });
    for (const key of ['thinking', 'output_config', 'betas', 'fallbacks']) expect(haiku).not.toHaveProperty(key);
    expect(sdk.stream).toHaveBeenCalledTimes(1); // 4096 tokens: a plain request
  });

  it('drops a rejected beta header once, retries the request without it, and never sends it again', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.create.mockRejectedValueOnce(rejection('Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.'));
    const res = await provider.call(request());
    expect(res.text).toBe('Hello');
    expect(sent(0)).toMatchObject({ betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    expect(sent(1)).not.toHaveProperty('betas');
    expect(sent(1)).not.toHaveProperty('fallbacks');
    expect(sent(1)).toMatchObject({ thinking: { type: 'adaptive' } }); // only the blamed feature goes
    await provider.call(request());
    expect(sdk.create).toHaveBeenCalledTimes(3);
    expect(sent(2)).not.toHaveProperty('betas');
    expect(provider.degraded?.()).toEqual(['the server-side fallback beta']);
    expect(sdk.logs.filter((l) => l.includes('gateway rejected'))).toHaveLength(1);
    expect(sdk.logs[0]).toContain('the server-side fallback beta');
  });

  it('drops prompt-cache markers when the gateway rejects them', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.create.mockRejectedValueOnce(rejection('system.0.cache_control: Extra inputs are not permitted'));
    await provider.call(request());
    expect(JSON.stringify(sent(0))).toContain('cache_control');
    expect(JSON.stringify(sent(1))).not.toContain('cache_control');
    expect(sent(1)).toMatchObject({ system: [{ type: 'text', text: 'You are a careful sales agent.' }], betas: ['server-side-fallback-2026-07-01'] });
    expect(provider.degraded?.()).toEqual(['prompt-cache markers']);
  });

  it('falls back to the classic web search tool when the dynamic one is rejected', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.create.mockRejectedValueOnce(rejection("tools.0: Input tag 'web_search_20260318' found using 'type' does not match any of the expected tags"));
    await provider.call(request({ webSearch: true }));
    expect(sent(0)).toMatchObject({ tools: [{ type: 'web_search_20260318' }] });
    expect(sent(1)).toMatchObject({ tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }] });
  });

  it('strips every optional feature at once when the rejection names none of them, and remembers only after a success', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.create.mockRejectedValueOnce(rejection('Unknown parameter in request body'));
    sdk.create.mockRejectedValueOnce(rejection('Unknown parameter in request body'));
    await expect(provider.call(request())).rejects.toMatchObject({ kind: 'invalid_request' });
    const stripped = sent(1);
    for (const key of ['betas', 'fallbacks', 'thinking', 'output_config']) expect(stripped).not.toHaveProperty(key);
    expect(JSON.stringify(stripped)).not.toContain('cache_control');
    // The retry failed too, so nothing was learned: the next request carries the features again.
    expect(provider.degraded?.()).toEqual([]);
    await provider.call(request());
    expect(sent(2)).toMatchObject({ betas: ['server-side-fallback-2026-07-01'] });
  });

  it('does not retry a rejection that is about something else', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.create.mockRejectedValueOnce(rejection('messages: at least one message is required'));
    const err = await provider.call(request()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(sdk.create).toHaveBeenCalledTimes(1);
  });

  it('stops streaming when the gateway cannot stream, and says so once', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.stream.mockReturnValueOnce({ finalMessage: () => Promise.reject(new Error('stream ended without producing a Message with role=assistant')) });
    const res = await provider.call(request());
    expect(res.text).toBe('Hello');
    expect(sdk.stream).toHaveBeenCalledTimes(1);
    expect(sdk.create).toHaveBeenCalledTimes(1); // the complete request
    await provider.call(request());
    expect(sdk.stream).toHaveBeenCalledTimes(1);
    expect(sdk.create).toHaveBeenCalledTimes(2);
    expect(provider.degraded?.()).toEqual(['streaming']);
  });

  it("uses Replit's published model list when the gateway does not list models", async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.list.mockImplementation(() => {
      throw rejection('Not Found', 404);
    });
    const models = await provider.listModels();
    expect(models.map((m) => m.id)).toContain('claude-opus-5');
    expect(models.map((m) => m.id)).not.toContain('claude-sonnet-4-5'); // retired by Anthropic, though listed by Replit
    expect(provider.degraded?.()).toEqual(['model listing']);
  });

  it('keeps the gateway address and token out of error messages and logs', async () => {
    const provider = createAnthropicProvider(TOKEN, ENDPOINT);
    sdk.create.mockRejectedValueOnce(rejection(`thinking: not supported by ${ENDPOINT.baseUrl} for token ${TOKEN}`));
    await provider.call(request());
    expect(sdk.logs.join('\n')).not.toContain(TOKEN);
    expect(sdk.logs.join('\n')).not.toContain('localhost:1106');
  });

  it('with the own key nothing is retried or dropped: the vendor error comes back as it is', async () => {
    const provider = createAnthropicProvider('sk-ant-own-key');
    expect(sdk.options).toEqual([{ apiKey: 'sk-ant-own-key', timeout: 300_000, maxRetries: 0 }]);
    expect(provider.degraded).toBeUndefined();
    expect(provider.webSearch).toBeUndefined();
    sdk.create.mockRejectedValueOnce(rejection('Unexpected value(s) for the `anthropic-beta` header.'));
    await expect(provider.call(request({ model: 'claude-opus-5-5' }))).rejects.toMatchObject({ kind: 'invalid_request', status: 400 });
    expect(sdk.create).toHaveBeenCalledTimes(1);
  });
});
