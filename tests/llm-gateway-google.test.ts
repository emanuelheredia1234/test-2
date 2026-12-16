import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';

/**
 * The Gemini adapter against another base address (Replit AI Integrations): construction without an API version
 * segment, Replit's defaults, the capabilities Replit documents, and the degrade-once behaviour. The SDK client is
 * mocked like in llm-google.test.ts.
 */

const sdk = vi.hoisted(() => ({ options: [] as unknown[], generateContent: vi.fn(), list: vi.fn() }));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  class FakeGoogleGenAI {
    models = { generateContent: sdk.generateContent, list: sdk.list };
    interactions = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() };
    constructor(options: unknown) {
      sdk.options.push(options);
    }
  }
  return { ...actual, GoogleGenAI: FakeGoogleGenAI };
});

import { createGoogleProvider } from '../server/llm/google';
import { REPLIT_DEFAULTS } from '../server/llm/replit';
import type { LlmRequest, ProviderEndpoint } from '../server/llm/types';

const TOKEN = 'replit-gemini-token';
const ENDPOINT: ProviderEndpoint = { baseUrl: 'http://localhost:1106/modelfarm/gemini', profile: 'replit', apiVersion: '' };

function textReply(text: string): GenerateContentResponse {
  return {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    modelVersion: 'gemini-3.1-pro-preview',
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 },
  } as unknown as GenerateContentResponse;
}

function sentParams(i: number): GenerateContentParameters {
  return sdk.generateContent.mock.calls[i]?.[0] as GenerateContentParameters;
}

function request(over: Partial<LlmRequest> = {}): LlmRequest {
  return { model: 'gemini-3.1-pro-preview', system: 'You are a sales agent.', parts: [{ type: 'text', text: 'Next?' }], ...over };
}

beforeEach(() => {
  sdk.options.length = 0;
  sdk.generateContent.mockReset();
  sdk.list.mockReset();
  sdk.generateContent.mockResolvedValue(textReply('ok'));
});

describe('google adapter through a gateway', () => {
  it('is built against the base address without an API version segment, with Replit defaults', () => {
    const provider = createGoogleProvider(TOKEN, ENDPOINT);
    expect(sdk.options).toEqual([{ apiKey: TOKEN, httpOptions: { apiVersion: '', baseUrl: ENDPOINT.baseUrl, timeout: 300_000 } }]);
    expect(provider.defaults()).toEqual(REPLIT_DEFAULTS.google);
    expect(provider.defaults()).toEqual({ agent: 'gemini-3.1-pro-preview', research: 'gemini-3.1-pro-preview', fast: 'gemini-3.7-flash', image: 'gemini-3-pro-image' });
  });

  it('offers text and images (documented) but not Google Search, YouTube analysis or Deep Research unless probing', () => {
    const provider = createGoogleProvider(TOKEN, ENDPOINT);
    expect(typeof provider.generateImage).toBe('function');
    expect(provider.analyzeVideo).toBeUndefined();
    expect(provider.deepResearch).toBeUndefined();
    expect(provider.webSearch).toBe(false);
    const probing = createGoogleProvider(TOKEN, { ...ENDPOINT, probe: true });
    expect(typeof probing.analyzeVideo).toBe('function');
    expect(probing.webSearch).toBe(true);
  });

  it('drops a rejected thinking setting once and keeps the rest of the request', async () => {
    const provider = createGoogleProvider(TOKEN, ENDPOINT);
    sdk.generateContent.mockRejectedValueOnce(
      new ApiError({ status: 400, message: JSON.stringify({ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "thinkingLevel" at \'generation_config.thinking_config\': Cannot find field.', status: 'INVALID_ARGUMENT' } }) }),
    );
    const res = await provider.call(request());
    expect(res.text).toBe('ok');
    expect(sentParams(0).config?.thinkingConfig).toBeDefined();
    expect(sentParams(1).config?.thinkingConfig).toBeUndefined();
    expect(sentParams(1).config?.systemInstruction).toBeDefined();
    await provider.call(request());
    expect(sentParams(2).config?.thinkingConfig).toBeUndefined();
    expect(provider.degraded?.()).toEqual(['the thinking setting']);
  });

  it("falls back to Replit's published list when the gateway does not list models", async () => {
    const provider = createGoogleProvider(TOKEN, ENDPOINT);
    sdk.list.mockRejectedValue(new ApiError({ status: 404, message: 'Not Found' }));
    const models = await provider.listModels();
    expect(models.find((m) => m.id === 'gemini-3-pro-image')).toMatchObject({ image: true });
    expect(models.map((m) => m.id)).toContain('gemini-3.7-flash');
    expect(provider.degraded?.()).toEqual(['model listing']);
  });

  it('with the own key the client and requests are as before (v1beta, no degrading)', async () => {
    const provider = createGoogleProvider('AIza-own-key');
    expect(sdk.options).toEqual([{ apiKey: 'AIza-own-key', apiVersion: 'v1beta', httpOptions: { timeout: 300_000 } }]);
    expect(provider.degraded).toBeUndefined();
    expect(typeof provider.analyzeVideo).toBe('function');
    sdk.generateContent.mockRejectedValueOnce(new ApiError({ status: 400, message: JSON.stringify({ error: { code: 400, message: 'Unknown name "thinkingLevel"' } }) }));
    await expect(provider.call(request())).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(sdk.generateContent).toHaveBeenCalledTimes(1);
  });
});
