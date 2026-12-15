import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  stream: vi.fn(),
  list: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  class FakeAnthropic {
    beta = { messages: { create: sdk.create, stream: sdk.stream } };
    models = { list: sdk.list };
  }
  return { ...actual, default: FakeAnthropic, Anthropic: FakeAnthropic };
});

import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import { createAnthropicProvider } from '../server/llm/anthropic';
import { LlmError, type LlmErrorKind, type LlmRequest } from '../server/llm/types';

const REQ: LlmRequest = { model: 'claude-opus-5-5', system: 'sys', parts: [{ type: 'text', text: 'hi' }] };

function reply(usage: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: 'msg_1',
    model: 'claude-opus-5-5',
    container: null,
    content: [{ type: 'text', text: 'ok', citations: null }],
    stop_reason: 'end_turn',
    stop_details: null,
    usage: { cache_creation_input_tokens: null, cache_read_input_tokens: null, iterations: null, ...usage },
    ...extra,
  };
}

function httpError(status: number, type: string, message: string): APIError {
  return APIError.generate(status, { type: 'error', error: { type, message } }, undefined, new Headers());
}

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(LlmError);
    return err as LlmError;
  }
  throw new Error('expected the call to fail');
}

async function* iterate<T>(items: T[], error?: Error): AsyncGenerator<T> {
  for (const item of items) yield item;
  if (error) throw error;
}

beforeEach(() => {
  sdk.create.mockReset();
  sdk.stream.mockReset();
  // Requests with thinking headroom stream; by default the fake stream answers with whatever create() is set to.
  sdk.stream.mockImplementation((params: unknown, options: unknown) => ({ finalMessage: () => sdk.create(params, options) }));
  sdk.list.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('usage', () => {
  it('counts cache reads and writes inside inputTokens and leaves cost to the brain', async () => {
    sdk.create.mockResolvedValue(reply({ input_tokens: 100, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 700, output_tokens: 250 }));
    const res = await createAnthropicProvider('k').call(REQ);
    expect(res.usage).toEqual({ inputTokens: 5_800, cachedInputTokens: 5_000, cacheWriteTokens: 700, outputTokens: 250, costUsd: 0 });
  });

  it('treats missing cache counters as zero', async () => {
    sdk.create.mockResolvedValue(reply({ input_tokens: 12, output_tokens: 3 }));
    const res = await createAnthropicProvider('k').call(REQ);
    expect(res.usage).toEqual({ inputTokens: 12, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 3, costUsd: 0 });
  });

  it('sums every billed attempt after a refusal fallback', async () => {
    const attempt = (type: string, input: number, read: number, write: number, output: number) => ({
      type,
      input_tokens: input,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: write,
      output_tokens: output,
      cache_creation: null,
      model: 'm',
    });
    sdk.create.mockResolvedValue(
      reply(
        {
          input_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 40,
          iterations: [attempt('message', 30, 1_000, 0, 20), attempt('fallback_message', 50, 0, 10, 40)],
        },
        { model: 'claude-opus-5' },
      ),
    );
    const res = await createAnthropicProvider('k').call(REQ);
    expect(res.model).toBe('claude-opus-5');
    expect(res.usage).toEqual({ inputTokens: 1_090, cachedInputTokens: 1_000, cacheWriteTokens: 10, outputTokens: 60, costUsd: 0 });
  });
});

describe('error mapping', () => {
  it.each<[number, string, string, LlmErrorKind]>([
    [401, 'authentication_error', 'invalid x-api-key', 'auth'],
    [403, 'permission_error', 'no access to this model', 'auth'],
    [402, 'billing_error', 'credit balance too low', 'auth'],
    [404, 'not_found_error', 'model: claude-nope', 'invalid_request'],
    [400, 'invalid_request_error', 'tools.0: bad schema', 'invalid_request'],
    [400, 'invalid_request_error', 'prompt is too long: 1200000 tokens > 1000000 maximum', 'context_length'],
    [413, 'request_too_large', 'Request exceeds the maximum size', 'context_length'],
    [429, 'rate_limit_error', 'slow down', 'rate_limit'],
    [500, 'api_error', 'internal', 'overloaded'],
    [504, 'timeout_error', 'timeout', 'overloaded'],
    [529, 'overloaded_error', 'Overloaded', 'overloaded'],
  ])('HTTP %i %s → %s', async (status, type, message, kind) => {
    sdk.create.mockRejectedValue(httpError(status, type, message));
    const err = await failure(createAnthropicProvider('k').call(REQ));
    expect(err).toMatchObject({ provider: 'anthropic', kind, status });
    expect(err.message).toContain(message);
    expect(err.retryable).toBe(kind === 'rate_limit' || kind === 'overloaded');
  });

  it('treats the monthly spend cap 429 as a non-retryable billing failure, not a rate limit', async () => {
    // shared/error-codes.md: a 429 rate_limit_error with details.error_code enforced_spend_limit_reached is the
    // usage tier's monthly spend cap; requests fail until access resumes.
    const capped = APIError.generate(
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your monthly spend limit.', details: { error_code: 'enforced_spend_limit_reached' } } },
      undefined,
      new Headers({ 'retry-after': '86400' }),
    );
    sdk.create.mockRejectedValue(capped);
    const err = await failure(createAnthropicProvider('k').call(REQ));
    expect(err).toMatchObject({ provider: 'anthropic', kind: 'auth', status: 429 });
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/monthly spend limit/i);
  });

  it("passes the API's Retry-After on rate limits and overloads", async () => {
    sdk.create.mockRejectedValueOnce(
      APIError.generate(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, undefined, new Headers({ 'retry-after': '40' })),
    );
    expect(await failure(createAnthropicProvider('k').call(REQ))).toMatchObject({ kind: 'rate_limit', retryAfterMs: 40_000 });
    sdk.create.mockRejectedValueOnce(httpError(529, 'overloaded_error', 'Overloaded'));
    expect((await failure(createAnthropicProvider('k').call(REQ))).retryAfterMs).toBeUndefined();
  });

  it('hands the usage of already-billed paused requests to the brain when a resume fails', async () => {
    sdk.create
      .mockResolvedValueOnce(reply({ input_tokens: 1_000, output_tokens: 300 }, { stop_reason: 'pause_turn' }))
      .mockRejectedValueOnce(httpError(529, 'overloaded_error', 'Overloaded'));
    const err = await failure(createAnthropicProvider('k').call({ ...REQ, webSearch: true }));
    expect(err).toMatchObject({ kind: 'overloaded', billedModel: 'claude-opus-5-5' });
    expect(err.billedUsage).toEqual({ inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 300, costUsd: 0 });
  });

  it('maps errors sent inside a stream by their type', async () => {
    const streamed = new APIError(undefined, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, undefined, undefined);
    sdk.stream.mockReturnValue({ finalMessage: () => Promise.reject(streamed) });
    const err = await failure(createAnthropicProvider('k').call({ ...REQ, maxOutputTokens: 16_000 }));
    expect(err).toMatchObject({ kind: 'overloaded', status: 529 });
  });

  it('maps connection failures and timeouts to network', async () => {
    sdk.create.mockRejectedValueOnce(new APIConnectionError({ message: 'Connection error.', cause: new Error('ECONNRESET') }));
    expect(await failure(createAnthropicProvider('k').call(REQ))).toMatchObject({ kind: 'network' });
    sdk.create.mockRejectedValueOnce(new APIConnectionTimeoutError());
    expect(await failure(createAnthropicProvider('k').call(REQ))).toMatchObject({ kind: 'network' });
    sdk.create.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await failure(createAnthropicProvider('k').call(REQ))).toMatchObject({ kind: 'network' });
  });

  it('maps anything else to unknown', async () => {
    sdk.create.mockRejectedValue(new Error('boom'));
    expect(await failure(createAnthropicProvider('k').call(REQ))).toMatchObject({ kind: 'unknown' });
  });

  it('reports a cancelled call as aborted', async () => {
    const controller = new AbortController();
    sdk.create.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new APIUserAbortError());
    });
    expect(await failure(createAnthropicProvider('k').call({ ...REQ, signal: controller.signal }))).toMatchObject({ kind: 'aborted' });
  });

  it('gives up after 5 minutes with a retryable network error', async () => {
    vi.useFakeTimers();
    sdk.create.mockImplementation(
      (_params: unknown, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new APIUserAbortError()))),
    );
    const pending = failure(createAnthropicProvider('k').call({ ...REQ, model: 'claude-haiku-4-5' }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const err = await pending;
    expect(err).toMatchObject({ kind: 'network' });
    expect(err.message).toContain('5 minutes');
    expect(err.retryable).toBe(true);
  });

  it('allows a longer deadline when max_tokens leaves room for a long reply', async () => {
    vi.useFakeTimers();
    let aborted = false;
    sdk.create.mockImplementation(
      (_params: unknown, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          options.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new APIUserAbortError());
          }),
        ),
    );
    // Opus 5.5 at medium: 4096 + 20000 thinking headroom = 24096 max_tokens, at 15 ms per token.
    const pending = failure(createAnthropicProvider('k').call(REQ));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(62_000);
    expect(await pending).toMatchObject({ kind: 'network', message: expect.stringContaining('6 minutes') });
  });
});

describe('models', () => {
  const model = (id: string, lifecycle: string, extra: Record<string, unknown> = {}) => ({
    id,
    display_name: id.toUpperCase(),
    lifecycle,
    max_input_tokens: 1_000_000,
    capabilities: { image_input: { supported: true } },
    ...extra,
  });

  it('lists live models newest first, without retired ones and with deprecated ones last', async () => {
    sdk.list.mockReturnValue(
      iterate([
        model('claude-haiku-5-5', 'active'),
        model('claude-opus-4-5', 'deprecated'),
        model('claude-opus-5-5', 'active', { capabilities: { image_input: { supported: false } }, max_input_tokens: null }),
        model('claude-opus-4-1', 'retired'),
        model('claude-fable-5-2', 'active', { display_name: '' }),
      ]),
    );
    const models = await createAnthropicProvider('k').listModels();
    expect(sdk.list).toHaveBeenCalledWith({ limit: 100 });
    expect(models).toEqual([
      { id: 'claude-haiku-5-5', label: 'CLAUDE-HAIKU-5-5', provider: 'anthropic', vision: true, tools: true, contextWindow: 1_000_000 },
      { id: 'claude-opus-5-5', label: 'CLAUDE-OPUS-5-5', provider: 'anthropic', vision: false, tools: true, contextWindow: null },
      { id: 'claude-fable-5-2', label: 'claude-fable-5-2', provider: 'anthropic', vision: true, tools: true, contextWindow: 1_000_000 },
      { id: 'claude-opus-4-5', label: 'CLAUDE-OPUS-4-5 (deprecated)', provider: 'anthropic', vision: true, tools: true, contextWindow: 1_000_000 },
    ]);
  });

  it('maps listing errors', async () => {
    sdk.list.mockReturnValue(iterate([model('claude-opus-5-5', 'active')], httpError(401, 'authentication_error', 'bad key')));
    expect(await failure(createAnthropicProvider('k').listModels())).toMatchObject({ kind: 'auth', status: 401 });
  });

  it('validates the key with one cheap authenticated call', async () => {
    sdk.list.mockResolvedValueOnce({ data: [] });
    await expect(createAnthropicProvider('k').validate()).resolves.toBeUndefined();
    expect(sdk.list).toHaveBeenCalledWith({ limit: 1 });
    expect(sdk.create).not.toHaveBeenCalled();
    sdk.list.mockRejectedValueOnce(httpError(401, 'authentication_error', 'invalid x-api-key'));
    expect(await failure(createAnthropicProvider('k').validate())).toMatchObject({ kind: 'auth' });
  });
});
