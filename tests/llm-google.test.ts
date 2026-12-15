import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type GenerateContentParameters, type GenerateContentResponse, type Model } from '@google/genai';
import { createGoogleProvider, GOOGLE_DEFAULTS, GOOGLE_PRICING } from '../server/llm/google';
import { estimateCost, estimateImageCost } from '../server/llm/pricing';
import { LlmError, type LlmRequest, type ToolSpec } from '../server/llm/types';

const sdk = vi.hoisted(() => ({
  options: [] as unknown[],
  generateContent: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  class FakeGoogleGenAI {
    models = { generateContent: sdk.generateContent, list: sdk.list };
    interactions = { create: sdk.create, get: sdk.get, cancel: sdk.cancel };
    constructor(options: unknown) {
      sdk.options.push(options);
    }
  }
  return { ...actual, GoogleGenAI: FakeGoogleGenAI };
});

const KEY = 'AIza-test-key-123456';

function reply(response: Partial<GenerateContentResponse>): GenerateContentResponse {
  return response as GenerateContentResponse;
}

function textReply(text: string, extra: Partial<GenerateContentResponse> = {}): GenerateContentResponse {
  return reply({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' as never }],
    modelVersion: 'gemini-3.1-pro-preview',
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 } as never,
    ...extra,
  });
}

function sentParams(index = 0): GenerateContentParameters {
  return sdk.generateContent.mock.calls[index]?.[0] as GenerateContentParameters;
}

function baseRequest(over: Partial<LlmRequest> = {}): LlmRequest {
  return { model: 'gemini-pro-latest', system: 'You are a sales agent.', parts: [{ type: 'text', text: 'Next step?' }], ...over };
}

function apiError(status: number, message: string, extra: Record<string, unknown> = {}): ApiError {
  return new ApiError({ status, message: JSON.stringify({ error: { code: status, message, ...extra } }) });
}

async function callError(err: unknown, req: Partial<LlmRequest> = {}): Promise<LlmError> {
  sdk.generateContent.mockRejectedValueOnce(err);
  const caught = await createGoogleProvider(KEY)
    .call(baseRequest(req))
    .catch((e: unknown) => e);
  expect(caught).toBeInstanceOf(LlmError);
  return caught as LlmError;
}

beforeEach(() => {
  sdk.options.length = 0;
  for (const fn of [sdk.generateContent, sdk.list, sdk.create, sdk.get, sdk.cancel]) fn.mockReset();
});

describe('google adapter: client and defaults', () => {
  it('builds the SDK client on API v1beta with the key and a 5 minute timeout', () => {
    const provider = createGoogleProvider(KEY);
    expect(provider.id).toBe('google');
    expect(sdk.options[0]).toEqual({ apiKey: KEY, apiVersion: 'v1beta', httpOptions: { timeout: 300_000 } });
  });

  it('exposes alias-based defaults for every role and prices them', () => {
    const provider = createGoogleProvider(KEY);
    expect(provider.defaults()).toEqual(GOOGLE_DEFAULTS);
    expect(GOOGLE_DEFAULTS).toEqual({
      agent: 'gemini-pro-latest',
      research: 'gemini-pro-latest',
      fast: 'gemini-flash-latest',
      image: 'gemini-nano-banana-3',
    });
    const usage = { inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 };
    expect(estimateCost(GOOGLE_PRICING, 'gemini-3.1-pro-preview', usage)).toBe(14);
    expect(estimateCost(GOOGLE_PRICING, 'gemini-3.5-flash-lite', usage)).toBe(2.8);
    expect(estimateCost(GOOGLE_PRICING, 'gemini-4-neon', { ...usage, cachedInputTokens: 1_000_000 })).toBe(15.15);
    expect(estimateImageCost(GOOGLE_PRICING, 'gemini-nano-banana-3')).toBe(0.04);
    expect(GOOGLE_PRICING.deepResearchFlat).toBeGreaterThan(0);
  });
});

describe('google adapter: call() request shape', () => {
  const tools: ToolSpec[] = [
    {
      name: 'browser_click',
      description: 'Click an element',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Element ref', minLength: 1, format: 'uri' },
          modifiers: { type: 'array', items: { type: 'string', enum: ['shift', 'alt'], default: 'shift' } },
          options: { type: 'object', properties: { double: { type: 'boolean' } }, additionalProperties: false },
        },
        required: ['ref', 'ghost'],
      },
    },
    { name: 'finish', description: 'Stop', parameters: { type: 'object', properties: {} } },
  ];

  it('orders system, stable blocks and parts, and maps tools / requireTool / effort / images', async () => {
    sdk.generateContent.mockResolvedValueOnce(textReply('ok'));
    const controller = new AbortController();
    await createGoogleProvider(KEY).call(
      baseRequest({
        stable: ['Task brief', '', 'Step 1: opened the site'],
        parts: [
          { type: 'image', mime: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'text', text: 'Current page state' },
        ],
        tools,
        requireTool: true,
        effort: 'high',
        maxOutputTokens: 8000,
        cacheKey: 'run_abc',
        signal: controller.signal,
      }),
    );
    const params = sentParams();
    expect(params.model).toBe('gemini-pro-latest');
    expect(params.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'Task brief' },
          { text: 'Step 1: opened the site' },
          { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
          { text: 'Current page state' },
        ],
      },
    ]);
    const config = params.config!;
    expect(config.systemInstruction).toEqual({ parts: [{ text: 'You are a sales agent.' }] });
    // 8000 for the answer plus thinking room at effort high, capped at the 32K every model accepts.
    expect(config.maxOutputTokens).toBe(32_768);
    expect(config.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
    expect(config.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    expect(config.abortSignal).toBe(controller.signal);
    expect(config.responseMimeType).toBeUndefined();
    expect(config).not.toHaveProperty('temperature');
    expect(config.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'browser_click',
            description: 'Click an element',
            parametersJsonSchema: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: 'Element ref' },
                modifiers: { type: 'array', items: { type: 'string', enum: ['shift', 'alt'] } },
                options: { type: 'object', properties: { double: { type: 'boolean' } } },
              },
              required: ['ref'],
            },
          },
          { name: 'finish', description: 'Stop' },
        ],
      },
    ]);
  });

  it('uses defaults: 4096 answer tokens plus thinking room, medium thinking, AUTO tool choice, no empty system', async () => {
    sdk.generateContent.mockResolvedValueOnce(textReply('ok'));
    await createGoogleProvider(KEY).call(baseRequest({ system: '  ', tools }));
    const config = sentParams().config!;
    // maxOutputTokens caps thinking plus the answer (Gemini thinking docs, "Token limits").
    expect(config.maxOutputTokens).toBe(4096 + 20_000);
    expect(config.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
    expect(config.toolConfig).toBeUndefined();
    expect(config.systemInstruction).toBeUndefined();
  });

  it('json mode sets the JSON mime type without a schema', async () => {
    sdk.generateContent.mockResolvedValueOnce(textReply('{"a":1}'));
    const res = await createGoogleProvider(KEY).call(baseRequest({ json: true, effort: 'low' }));
    const config = sentParams().config!;
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseSchema).toBeUndefined();
    expect(config.responseJsonSchema).toBeUndefined();
    expect(config.tools).toBeUndefined();
    expect(config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(res.text).toBe('{"a":1}');
  });

  it('webSearch adds the Google Search tool and returns deduplicated citations', async () => {
    sdk.generateContent.mockResolvedValueOnce(
      textReply('Spain won.', {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'Spain won.' }] },
            finishReason: 'STOP' as never,
            groundingMetadata: {
              webSearchQueries: ['euro 2024 winner'],
              groundingChunks: [
                { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', title: 'uefa.com' } },
                { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', title: 'uefa.com' } },
                { web: { uri: 'https://example.org/report' } },
                { web: { uri: 'javascript:alert(1)', title: 'bad' } },
                { retrievedContext: { uri: 'gs://bucket/doc' } },
              ],
            },
          },
        ],
      }),
    );
    const res = await createGoogleProvider(KEY).call(baseRequest({ webSearch: true }));
    expect(sentParams().config!.tools).toEqual([{ googleSearch: {} }]);
    expect(res.citations).toEqual([
      { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', title: 'uefa.com' },
      { url: 'https://example.org/report', title: 'example.org' },
    ]);
  });

  it('uses thinking budgets for Gemini 2.x and no thinking config for Gemma or image models', async () => {
    sdk.generateContent.mockResolvedValue(textReply('ok'));
    const provider = createGoogleProvider(KEY);
    await provider.call(baseRequest({ model: 'gemini-2.5-flash-lite', effort: 'high' }));
    await provider.call(baseRequest({ model: 'models/gemini-2.5-pro', effort: 'low', maxOutputTokens: 30000 }));
    await provider.call(baseRequest({ model: 'gemma-4-31b-it' }));
    await provider.call(baseRequest({ model: 'gemini-nano-banana-3' }));
    expect(sentParams(0).config!.thinkingConfig).toEqual({ thinkingBudget: 16384 });
    expect(sentParams(0).config!.maxOutputTokens).toBe(32_768);
    expect(sentParams(1).config!.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    expect(sentParams(1).config!.maxOutputTokens).toBe(32_768);
    expect(sentParams(2).config!.thinkingConfig).toBeUndefined();
    expect(sentParams(2).config!.maxOutputTokens).toBe(4096);
    expect(sentParams(3).config!.thinkingConfig).toBeUndefined();
  });

  it('leaves room for thinking on top of a small answer budget, for chat calls and video analysis', async () => {
    sdk.generateContent.mockResolvedValue(textReply('ok'));
    const provider = createGoogleProvider(KEY);
    // deep research query planning asks for 1000 answer tokens at the default (medium) effort.
    await provider.call(baseRequest({ maxOutputTokens: 1000 }));
    expect(sentParams(0).config!.maxOutputTokens).toBe(21_000);
    await provider.call(baseRequest({ maxOutputTokens: 3000, effort: 'low' }));
    expect(sentParams(1).config!.maxOutputTokens).toBe(11_000);
    await provider.analyzeVideo!({ model: 'gemini-pro-latest', url: 'https://youtu.be/jNQXAC9IVRw', question: 'q' });
    expect(sentParams(2).config).toMatchObject({ maxOutputTokens: 24_096, thinkingConfig: { thinkingLevel: 'MEDIUM' } });
  });

  it('rejects a request without content before calling the API', async () => {
    const err = await createGoogleProvider(KEY)
      .call(baseRequest({ stable: [''], parts: [{ type: 'text', text: '' }] }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).kind).toBe('invalid_request');
    expect(sdk.generateContent).not.toHaveBeenCalled();
  });
});

describe('google adapter: call() response parsing', () => {
  it('collects text without thoughts, tool calls with ids, usage and the served model', async () => {
    sdk.generateContent.mockResolvedValueOnce(
      reply({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'private reasoning', thought: true },
                { text: 'I will click. ' },
                { functionCall: { id: 'fc_1', name: 'browser_click', args: { ref: 'e12' } } },
                { functionCall: { name: 'finish' } },
              ],
            },
            finishReason: 'STOP' as never,
          },
        ],
        modelVersion: 'gemini-3.1-pro-preview',
        usageMetadata: {
          promptTokenCount: 5000,
          cachedContentTokenCount: 4000,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 200,
          toolUsePromptTokenCount: 900,
        } as never,
      }),
    );
    const res = await createGoogleProvider(KEY).call(baseRequest({ tools: [] }));
    expect(res.text).toBe('I will click. ');
    expect(res.stop).toBe('tool_calls');
    expect(res.model).toBe('gemini-3.1-pro-preview');
    expect(res.toolCalls[0]).toEqual({ id: 'fc_1', name: 'browser_click', args: { ref: 'e12' } });
    expect(res.toolCalls[1]?.name).toBe('finish');
    expect(res.toolCalls[1]?.args).toEqual({});
    expect(res.toolCalls[1]?.id).toMatch(/^call_/);
    expect(res.usage).toEqual({ inputTokens: 5000, cachedInputTokens: 4000, cacheWriteTokens: 0, outputTokens: 240, costUsd: 0 });
    expect(res.citations).toEqual([]);
  });

  it('maps finish reasons to stop reasons', async () => {
    const cases: [Partial<GenerateContentResponse>, string][] = [
      [{ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' as never }] }, 'end'],
      [{ candidates: [{ content: { parts: [{ text: 'x' }] } }] }, 'end'],
      [{ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'MAX_TOKENS' as never }] }, 'max_tokens'],
      [{ candidates: [{ finishReason: 'SAFETY' as never }] }, 'blocked'],
      [{ candidates: [{ finishReason: 'PROHIBITED_CONTENT' as never }] }, 'blocked'],
      [{ candidates: [{ finishReason: 'RECITATION' as never }] }, 'blocked'],
      [{ candidates: [], promptFeedback: { blockReason: 'SAFETY' as never } }, 'blocked'],
      [{ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' as never }] }, 'other'],
      [{}, 'other'],
    ];
    const provider = createGoogleProvider(KEY);
    for (const [response, stop] of cases) {
      sdk.generateContent.mockResolvedValueOnce(reply(response));
      const res = await provider.call(baseRequest());
      expect(res.stop, JSON.stringify(response)).toBe(stop);
      expect(res.model).toBe('gemini-pro-latest');
      expect(res.usage.inputTokens).toBe(0);
    }
  });

  it('keeps the requested model when modelVersion is not a model id', async () => {
    sdk.generateContent.mockResolvedValueOnce(textReply('ok', { modelVersion: '3.0' }));
    expect((await createGoogleProvider(KEY).call(baseRequest())).model).toBe('gemini-pro-latest');
    sdk.generateContent.mockResolvedValueOnce(textReply('ok', { modelVersion: 'models/gemini-3.8-flash' }));
    expect((await createGoogleProvider(KEY).call(baseRequest())).model).toBe('gemini-3.8-flash');
  });
});

describe('google adapter: error mapping', () => {
  it.each([
    [401, 'Unauthenticated', 'auth'],
    [403, 'Permission denied', 'auth'],
    [402, 'Your prepayment credits are depleted.', 'auth'],
    [429, 'Resource has been exhausted (e.g. check quota).', 'rate_limit'],
    [500, 'Internal error', 'overloaded'],
    [503, 'The model is overloaded. Please try again later.', 'overloaded'],
    [504, 'Deadline exceeded', 'overloaded'],
    [400, 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 'context_length'],
    [400, 'Invalid JSON payload received. Unknown name "bogus"', 'invalid_request'],
    [404, 'models/gemini-nope is not found for API version v1beta', 'invalid_request'],
  ] as const)('HTTP %i → %s', async (status, message, kind) => {
    const err = await callError(apiError(status, message));
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(status);
    expect(err.provider).toBe('google');
    expect(err.message).toContain(message.slice(0, 20));
    expect(err.message).not.toContain(KEY);
  });

  it('passes the retry delay Google asks for on a 429', async () => {
    const err = await callError(
      apiError(429, 'Quota exceeded for metric: input_token_count, limit: 1000000', {
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '41s' }],
      }),
    );
    expect(err).toMatchObject({ kind: 'rate_limit', retryAfterMs: 41_000 });
  });

  it('treats an invalid API key (HTTP 400) as auth', async () => {
    const err = await callError(
      apiError(400, 'API key not valid. Please pass a valid API key.', {
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
      }),
    );
    expect(err.kind).toBe('auth');
  });

  it('maps errors from the Interactions client (status on the error object)', async () => {
    const err = await callError(Object.assign(new Error('402 Your prepayment credits are depleted.'), { status: 402 }));
    expect(err.kind).toBe('auth');
    expect(err.message).toMatch(/^Gemini API 402: Your prepayment/);
    const unprocessable = await callError(Object.assign(new Error('Unprocessable'), { statusCode: 422 }));
    expect(unprocessable.kind).toBe('invalid_request');
  });

  it('maps network failures, timeouts and aborts', async () => {
    expect((await callError(new TypeError('fetch failed'))).kind).toBe('network');
    const timeout = new Error('This operation was aborted');
    timeout.name = 'AbortError';
    expect((await callError(timeout)).kind).toBe('network');
    const controller = new AbortController();
    controller.abort();
    sdk.generateContent.mockClear();
    const aborted = await createGoogleProvider(KEY)
      .call(baseRequest({ signal: controller.signal }))
      .catch((e: unknown) => e);
    expect((aborted as LlmError).kind).toBe('aborted');
    expect(sdk.generateContent).not.toHaveBeenCalled();
  });

  it('reports a caller abort during the request as aborted', async () => {
    const controller = new AbortController();
    sdk.generateContent.mockImplementationOnce(async () => {
      controller.abort();
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    });
    const err = await createGoogleProvider(KEY)
      .call(baseRequest({ signal: controller.signal }))
      .catch((e: unknown) => e);
    expect((err as LlmError).kind).toBe('aborted');
    expect((err as LlmError).retryable).toBe(false);
  });

  it('falls back to unknown for unrecognised failures', async () => {
    expect((await callError(new Error('weird'))).kind).toBe('unknown');
  });
});

describe('google adapter: listModels / validate', () => {
  function pager(models: Partial<Model>[]) {
    return {
      async *[Symbol.asyncIterator]() {
        yield* models;
      },
    };
  }
  const chat = ['generateContent', 'countTokens'];

  it('filters to chat and image models and sorts aliases, newest and strongest first', async () => {
    sdk.list.mockResolvedValueOnce(
      pager([
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedActions: chat, inputTokenLimit: 1048576 },
        { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedActions: chat },
        { name: 'models/gemini-embedding-2', displayName: 'Embedding', supportedActions: ['embedContent'] },
        { name: 'models/gemini-3.8-flash-tts', displayName: 'TTS', supportedActions: chat },
        { name: 'models/gemini-nano-banana-2.1', displayName: 'Nano Banana 2.1', supportedActions: chat },
        { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedActions: chat },
        { name: 'models/gemini-flash-latest', displayName: 'Gemini Flash Latest', supportedActions: chat },
        { name: 'models/gemma-4-31b-it', displayName: 'Gemma', supportedActions: chat },
        { name: 'models/deep-research-preview-04-2026', displayName: 'Deep Research', supportedActions: chat },
        { name: 'models/gemini-4-carbon', displayName: 'Gemini 4 Carbon', supportedActions: chat },
        { name: 'models/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', supportedActions: chat },
        { name: 'models/gemini-nano-banana-3', displayName: 'Nano Banana 3', supportedActions: chat },
        { name: 'models/gemini-3.1-pro-preview-customtools', displayName: 'Custom tools', supportedActions: chat },
        { name: 'models/gemini-pro-latest', displayName: 'Gemini Pro Latest', supportedActions: chat },
        { name: 'models/gemini-4-live', displayName: 'Live', supportedActions: ['bidiGenerateContent'] },
        { name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', supportedActions: chat },
        { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite', supportedActions: chat },
      ]),
    );
    const models = await createGoogleProvider(KEY).listModels();
    expect(sdk.list).toHaveBeenCalledWith({ config: { pageSize: 1000 } });
    expect(models.map((m) => m.id)).toEqual([
      'gemini-pro-latest',
      'gemini-flash-latest',
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-pro-preview',
      'gemini-2.5-flash',
      'gemini-nano-banana-3',
      'gemini-nano-banana-2.1',
    ]);
    expect(models[0]).toEqual({
      id: 'gemini-pro-latest',
      label: 'Gemini Pro Latest',
      provider: 'google',
      vision: true,
      tools: true,
      image: false,
      contextWindow: null,
    });
    expect(models.find((m) => m.id === 'gemini-2.5-flash')?.contextWindow).toBe(1048576);
    expect(models.find((m) => m.id === 'gemini-nano-banana-3')).toMatchObject({ image: true, tools: false });
  });

  it('validate makes one cheap authenticated call and maps a rejected key to auth', async () => {
    sdk.list.mockResolvedValueOnce(pager([]));
    await expect(createGoogleProvider(KEY).validate()).resolves.toBeUndefined();
    expect(sdk.list).toHaveBeenCalledWith({ config: { pageSize: 1 } });
    sdk.list.mockRejectedValueOnce(apiError(400, 'API key not valid. Please pass a valid API key.'));
    const err = await createGoogleProvider('bad').validate().catch((e: unknown) => e);
    expect((err as LlmError).kind).toBe('auth');
  });

  it('maps listing failures', async () => {
    sdk.list.mockRejectedValueOnce(apiError(503, 'unavailable'));
    const err = await createGoogleProvider(KEY).listModels().catch((e: unknown) => e);
    expect((err as LlmError).kind).toBe('overloaded');
  });
});

describe('google adapter: generateImage', () => {
  it('requests an image only, with aspect ratio and no maxOutputTokens, and returns the final image', async () => {
    const finalPng = Buffer.from('final-image').toString('base64');
    sdk.generateContent.mockResolvedValueOnce(
      reply({
        candidates: [
          {
            content: {
              parts: [
                { inlineData: { mimeType: 'image/png', data: Buffer.from('draft').toString('base64') }, thought: true },
                { text: 'Here you go' },
                { inlineData: { mimeType: 'image/jpeg', data: finalPng } },
              ],
            },
            finishReason: 'STOP' as never,
          },
        ],
        modelVersion: 'gemini-nano-banana-3',
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1120, thoughtsTokenCount: 80 } as never,
      }),
    );
    const res = await createGoogleProvider(KEY).generateImage!({ model: 'gemini-nano-banana-3', prompt: 'A red apple', aspectRatio: '16:9' });
    const params = sentParams();
    expect(params.model).toBe('gemini-nano-banana-3');
    expect(params.contents).toEqual([{ role: 'user', parts: [{ text: 'A red apple' }] }]);
    expect(params.config).toMatchObject({ responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9' } });
    expect(params.config).not.toHaveProperty('maxOutputTokens');
    expect(params.config).not.toHaveProperty('thinkingConfig');
    expect(res.mime).toBe('image/jpeg');
    expect(res.data.toString()).toBe('final-image');
    expect(res.model).toBe('gemini-nano-banana-3');
    expect(res.usage.outputTokens).toBe(1200);
  });

  it('reports blocked prompts and missing images as errors', async () => {
    const provider = createGoogleProvider(KEY);
    sdk.generateContent.mockResolvedValueOnce(reply({ candidates: [{ finishReason: 'IMAGE_SAFETY' as never }] }));
    const blocked = await provider.generateImage!({ model: 'gemini-nano-banana-3', prompt: 'x' }).catch((e: unknown) => e);
    expect(blocked).toMatchObject({ kind: 'invalid_request' });
    expect((blocked as LlmError).message).toContain('IMAGE_SAFETY');
    sdk.generateContent.mockResolvedValueOnce(reply({ candidates: [{ content: { parts: [{ text: 'no' }] }, finishReason: 'NO_IMAGE' as never }] }));
    const missing = await provider.generateImage!({ model: 'gemini-nano-banana-3', prompt: 'x' }).catch((e: unknown) => e);
    expect(missing).toMatchObject({ kind: 'unknown' });
    const empty = await provider.generateImage!({ model: 'gemini-nano-banana-3', prompt: '  ' }).catch((e: unknown) => e);
    expect(empty).toMatchObject({ kind: 'invalid_request' });
    expect(sdk.generateContent).toHaveBeenCalledTimes(2);
  });
});

describe('google adapter: analyzeVideo', () => {
  it('sends the canonical YouTube URL as fileData before the question', async () => {
    sdk.generateContent.mockResolvedValue(textReply('A man at the zoo.'));
    const provider = createGoogleProvider(KEY);
    const res = await provider.analyzeVideo!({ model: 'gemini-flash-latest', url: 'https://youtu.be/jNQXAC9IVRw?t=3', question: 'What happens?' });
    expect(res.text).toBe('A man at the zoo.');
    const params = sentParams();
    expect(params.model).toBe('gemini-flash-latest');
    expect(params.contents).toEqual([
      { role: 'user', parts: [{ fileData: { fileUri: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' } }, { text: 'What happens?' }] },
    ]);
    expect(params.config?.systemInstruction).toBeDefined();
    for (const url of ['https://m.youtube.com/watch?v=jNQXAC9IVRw&list=x', 'https://www.youtube.com/shorts/jNQXAC9IVRw']) {
      await provider.analyzeVideo!({ model: 'gemini-flash-latest', url, question: 'q' });
    }
    for (const index of [1, 2]) {
      expect(sentParams(index).contents).toEqual([
        { role: 'user', parts: [{ fileData: { fileUri: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' } }, { text: 'q' }] },
      ]);
    }
  });

  it('rejects anything that is not a YouTube video URL', async () => {
    const provider = createGoogleProvider(KEY);
    for (const url of ['https://vimeo.com/123', 'https://evil.com/watch?v=jNQXAC9IVRw', 'file:///etc/passwd', 'https://www.youtube.com/feed', 'nonsense']) {
      const err = await provider.analyzeVideo!({ model: 'gemini-flash-latest', url, question: 'q' }).catch((e: unknown) => e);
      expect(err, url).toMatchObject({ kind: 'invalid_request' });
    }
    expect(sdk.generateContent).not.toHaveBeenCalled();
  });
});

describe('google adapter: deepResearch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const running = (id: string, steps: unknown[] = []) => ({ id, status: 'in_progress', steps });
  const thought = (text: string) => ({ type: 'thought', summary: [{ type: 'text', text }] });
  const search = (...queries: string[]) => ({ type: 'google_search_call', id: 's1', arguments: { queries } });

  it('starts a background agent run, polls with progress notes and returns the cited report', async () => {
    sdk.create.mockResolvedValueOnce({ id: 'int_1', status: 'in_progress' });
    sdk.get
      .mockResolvedValueOnce(running('int_1', [thought('Planning the research')]))
      .mockResolvedValueOnce(running('int_1', [thought('Planning the research'), search('crm pricing 2026', 'crm reviews')]))
      .mockResolvedValueOnce({
        id: 'int_1',
        status: 'completed',
        steps: [
          thought('Planning the research'),
          search('crm pricing 2026', 'crm reviews'),
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: '# Report\nCRMs cost money.',
                annotations: [
                  { type: 'url_citation', url: 'https://a.example/pricing', title: 'A pricing' },
                  { type: 'url_citation', url: 'https://a.example/pricing', title: 'dup' },
                  { type: 'url_citation', url: 'https://b.example/' },
                ],
              },
            ],
          },
        ],
        usage: { total_input_tokens: 200_000, total_cached_tokens: 120_000, total_output_tokens: 50_000, total_thought_tokens: 10_000, total_tool_use_tokens: 5_000 },
      });
    const notes: string[] = [];
    const promise = createGoogleProvider(KEY).deepResearch!({ model: 'gemini-pro-latest', question: ' Research CRM pricing ', onProgress: (n) => notes.push(n) });
    await vi.advanceTimersByTimeAsync(31_000);
    const result = await promise;

    expect(sdk.create).toHaveBeenCalledTimes(1);
    const [params, options] = sdk.create.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(params).toEqual({
      agent: 'deep-research-preview-04-2026',
      input: 'Research CRM pricing',
      background: true,
      store: true,
      agent_config: { type: 'deep-research', thinking_summaries: 'auto', visualization: 'off' },
    });
    expect(options).toHaveProperty('timeout_ms');
    expect(sdk.get).toHaveBeenCalledTimes(3);
    expect(sdk.get.mock.calls[0]?.[0]).toBe('int_1');
    expect(notes).toEqual([
      'Deep research started',
      'Planning the research',
      'Searching: crm pricing 2026; crm reviews',
      'Deep research finished',
    ]);
    expect(result.report).toBe('# Report\nCRMs cost money.');
    expect(result.citations).toEqual([
      { url: 'https://a.example/pricing', title: 'A pricing' },
      { url: 'https://b.example/', title: 'b.example' },
    ]);
    expect(result.model).toBe('deep-research-preview-04-2026');
    expect(result.usage).toEqual({ inputTokens: 205_000, cachedInputTokens: 120_000, cacheWriteTokens: 0, outputTokens: 60_000, costUsd: 0 });
    expect(sdk.cancel).not.toHaveBeenCalled();
  });

  it('uses a deep-research model when one is named, falls back to markdown links and zero usage', async () => {
    sdk.create.mockResolvedValueOnce({
      id: 'int_2',
      status: 'completed',
      output_text: 'See [Source one](https://one.example/a) and [two](https://two.example).',
      steps: [],
    });
    const result = await createGoogleProvider(KEY).deepResearch!({ model: 'deep-research-max-preview-04-2026', question: 'q' });
    expect((sdk.create.mock.calls[0]?.[0] as { agent: string }).agent).toBe('deep-research-max-preview-04-2026');
    expect(result.model).toBe('deep-research-max-preview-04-2026');
    expect(result.citations).toEqual([
      { url: 'https://one.example/a', title: 'Source one' },
      { url: 'https://two.example', title: 'two' },
    ]);
    expect(result.usage.inputTokens).toBe(0);
    expect(sdk.get).not.toHaveBeenCalled();
  });

  it('fails clearly when the run fails, without cancelling a finished run', async () => {
    sdk.create.mockResolvedValueOnce({ id: 'int_3', status: 'in_progress' });
    sdk.get.mockResolvedValueOnce({ id: 'int_3', status: 'failed', errors: [{ code: 'internal', message: 'agent crashed' }] });
    const promise = createGoogleProvider(KEY).deepResearch!({ model: 'gemini-pro-latest', question: 'q' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = (await promise) as LlmError;
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toContain('agent crashed');
    expect(sdk.cancel).not.toHaveBeenCalled();
  });

  it('cancels the run when maxMinutes is exceeded and sends heartbeats meanwhile', async () => {
    sdk.create.mockResolvedValueOnce({ id: 'int_4', status: 'in_progress' });
    sdk.get.mockResolvedValue(running('int_4'));
    sdk.cancel.mockResolvedValueOnce({ id: 'int_4', status: 'cancelled' });
    const notes: string[] = [];
    const promise = createGoogleProvider(KEY).deepResearch!({ model: 'x', question: 'q', maxMinutes: 2, onProgress: (n) => notes.push(n) }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    const err = (await promise) as LlmError;
    expect(err.message).toContain('2 minutes');
    expect(sdk.cancel).toHaveBeenCalledWith('int_4', null, expect.anything());
    expect(notes.some((n) => n.startsWith('Still researching'))).toBe(true);
  });

  it('reports the usage of a run it gives up on, so the brain can charge it', async () => {
    sdk.create.mockResolvedValueOnce({ id: 'int_8', status: 'in_progress' });
    sdk.get.mockResolvedValue({ ...running('int_8'), usage: { total_input_tokens: 90_000, total_output_tokens: 4_000 } });
    sdk.cancel.mockResolvedValueOnce({ id: 'int_8', status: 'cancelled', usage: { total_input_tokens: 100_000, total_output_tokens: 5_000, total_thought_tokens: 1_000 } });
    const promise = createGoogleProvider(KEY).deepResearch!({ model: 'gemini-pro-latest', question: 'q', maxMinutes: 1 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const err = (await promise) as LlmError;
    expect(err).toBeInstanceOf(LlmError);
    expect(err.billedModel).toBe('deep-research-preview-04-2026');
    expect(err.billedUsage).toEqual({ inputTokens: 100_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 6_000, costUsd: 0 });

    // A failed run without reported usage still says it was billed (zero tokens: the brain charges the flat price).
    sdk.create.mockResolvedValueOnce({ id: 'int_9', status: 'in_progress' });
    sdk.get.mockReset();
    sdk.get.mockResolvedValueOnce({ id: 'int_9', status: 'failed', errors: [{ code: 'internal', message: 'agent crashed' }] });
    const failed = createGoogleProvider(KEY).deepResearch!({ model: 'x', question: 'q' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(((await failed) as LlmError).billedUsage).toEqual({ inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 });
  });

  it('cancels the run and reports aborted when the caller aborts', async () => {
    sdk.create.mockResolvedValueOnce({ id: 'int_5', status: 'in_progress' });
    sdk.get.mockResolvedValue(running('int_5'));
    sdk.cancel.mockRejectedValueOnce(new Error('cancel failed'));
    const controller = new AbortController();
    const promise = createGoogleProvider(KEY).deepResearch!({ model: 'x', question: 'q', signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(25_000);
    controller.abort();
    const err = (await promise) as LlmError;
    expect(err.kind).toBe('aborted');
    expect(sdk.cancel).toHaveBeenCalledWith('int_5', null, expect.anything());
  });

  it('tolerates transient polling errors but gives up on permanent ones', async () => {
    sdk.create.mockResolvedValueOnce({ id: 'int_6', status: 'in_progress' });
    sdk.get
      .mockRejectedValueOnce(Object.assign(new Error('503 busy'), { status: 503 }))
      .mockResolvedValueOnce({ id: 'int_6', status: 'completed', output_text: 'done' });
    const promise = createGoogleProvider(KEY).deepResearch!({ model: 'x', question: 'q' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await promise).report).toBe('done');

    sdk.create.mockResolvedValueOnce({ id: 'int_7', status: 'in_progress' });
    sdk.get.mockRejectedValueOnce(Object.assign(new Error('403 denied'), { status: 403 }));
    const failing = createGoogleProvider(KEY).deepResearch!({ model: 'x', question: 'q' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failing).toMatchObject({ kind: 'auth' });
    expect(sdk.cancel).toHaveBeenCalledWith('int_7', null, expect.anything());
  });

  it('maps a rejected start (e.g. no billing) and an empty question', async () => {
    sdk.create.mockRejectedValueOnce(Object.assign(new Error('402 Your prepayment credits are depleted.'), { status: 402 }));
    const provider = createGoogleProvider(KEY);
    expect(await provider.deepResearch!({ model: 'x', question: 'q' }).catch((e: unknown) => e)).toMatchObject({ kind: 'auth' });
    expect(await provider.deepResearch!({ model: 'x', question: ' ' }).catch((e: unknown) => e)).toMatchObject({ kind: 'invalid_request' });
    expect(sdk.create).toHaveBeenCalledTimes(1);
  });
});
