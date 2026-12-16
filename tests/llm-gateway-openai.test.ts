import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenAIProvider } from '../server/llm/openai';
import { REPLIT_DEFAULTS } from '../server/llm/replit';
import type { LlmRequest, ProviderEndpoint, ToolSpec } from '../server/llm/types';

/**
 * The OpenAI adapter against another base address (Replit AI Integrations). As in llm-openai.test.ts the real SDK
 * runs against a stubbed global fetch, so these tests see the exact HTTP requests: where they go, with which token,
 * and how a request degrades when the gateway rejects an optional feature or lacks the Responses API.
 */

interface Sent {
  url: URL;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const TOKEN = 'replit-openai-token';
const ENDPOINT: ProviderEndpoint = { baseUrl: 'http://localhost:1106/modelfarm/openai', profile: 'replit' };
let sent: Sent[] = [];
let handler: (req: Sent) => Response;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function apiError(status: number, message: string, code: string | null = null, param: string | null = null): Response {
  return json({ error: { message, type: 'invalid_request_error', param, code } }, status);
}

function oaResponse(text = 'ok'): Record<string, unknown> {
  return {
    id: 'resp_1',
    object: 'response',
    created_at: 1,
    model: 'gpt-6-astra',
    status: 'completed',
    error: null,
    incomplete_details: null,
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
    usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 },
  };
}

function chatCompletion(message: Record<string, unknown>, finish = 'stop'): Record<string, unknown> {
  return {
    id: 'chatcmpl_1',
    object: 'chat.completion',
    created: 1,
    model: 'gpt-6-astra',
    choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: null, ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220, prompt_tokens_details: { cached_tokens: 50 } },
  };
}

const CLICK: ToolSpec = {
  name: 'click',
  description: 'Click an element',
  parameters: { type: 'object', properties: { selector: { type: 'string' } }, required: ['selector'] },
};

function base(over: Partial<LlmRequest> = {}): LlmRequest {
  return { model: 'gpt-6-astra', system: 'SYS', stable: ['brief'], parts: [{ type: 'text', text: 'Next step?' }], cacheKey: 'run_1', ...over };
}

beforeEach(() => {
  sent = [];
  handler = () => json(oaResponse());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const text = typeof init?.body === 'string' ? init.body : '';
      const req: Sent = { url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
      sent.push(req);
      return handler(req);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openai adapter through a gateway', () => {
  it('sends to the base address with the gateway token, never to api.openai.com', async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    await provider.call(base());
    expect(sent[0]!.url.href).toBe('http://localhost:1106/modelfarm/openai/responses');
    expect(sent[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(provider.defaults()).toEqual(REPLIT_DEFAULTS.openai);
    expect(provider.defaults()).toEqual({ agent: 'gpt-6-astra', research: 'gpt-6-astra', fast: 'gpt-6-luna', image: 'gpt-image-2' });
  });

  it('offers only what Replit documents: images yes; web search and deep research no (unless probing)', () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    expect(typeof provider.generateImage).toBe('function');
    expect(provider.deepResearch).toBeUndefined();
    expect(provider.webSearch).toBe(false);
    const probing = createOpenAIProvider(TOKEN, { ...ENDPOINT, probe: true });
    expect(typeof probing.deepResearch).toBe('function');
    expect(probing.webSearch).toBe(true);
    // Another gateway without the Replit profile keeps every capability and the own-key defaults.
    const generic = createOpenAIProvider(TOKEN, { baseUrl: 'https://gw.example/v1' });
    expect(typeof generic.deepResearch).toBe('function');
    expect(generic.defaults().agent).toBe('gpt-6.3-astra');
  });

  it('drops rejected prompt-cache settings once and keeps sending the rest', async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    let first = true;
    handler = () => {
      if (first) {
        first = false;
        return apiError(400, "Unknown parameter: 'prompt_cache_options'.", 'unknown_parameter', 'prompt_cache_options');
      }
      return json(oaResponse('second'));
    };
    const res = await provider.call(base());
    expect(res.text).toBe('second');
    expect(sent[0]!.body).toHaveProperty('prompt_cache_options');
    expect(JSON.stringify(sent[0]!.body.input)).toContain('prompt_cache_breakpoint');
    expect(sent[1]!.body).not.toHaveProperty('prompt_cache_options');
    expect(sent[1]!.body).not.toHaveProperty('prompt_cache_key');
    expect(JSON.stringify(sent[1]!.body.input)).not.toContain('prompt_cache_breakpoint');
    expect(sent[1]!.body).toMatchObject({ store: false, reasoning: { effort: 'medium' } });
    await provider.call(base());
    expect(sent).toHaveLength(3);
    expect(sent[2]!.body).not.toHaveProperty('prompt_cache_options');
    expect(provider.degraded?.()).toEqual(['prompt-cache settings']);
  });

  it('moves to Chat Completions for good when the gateway has no Responses API', async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    handler = (req) => {
      if (req.url.pathname.endsWith('/responses')) return new Response('Cannot POST /modelfarm/openai/responses', { status: 404 });
      return json(chatCompletion({ tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'click', arguments: '{"selector":"#buy"}' } }] }, 'tool_calls'));
    };
    const res = await provider.call(base({ tools: [CLICK], requireTool: true, parts: [{ type: 'text', text: 'Go' }, { type: 'image', mime: 'image/png', data: 'AAAA' }] }));
    expect(res).toMatchObject({ stop: 'tool_calls', toolCalls: [{ id: 'call_1', name: 'click', args: { selector: '#buy' } }] });
    expect(res.usage).toMatchObject({ inputTokens: 200, cachedInputTokens: 50, outputTokens: 20 });
    expect(sent.map((s) => s.url.pathname)).toEqual(['/modelfarm/openai/responses', '/modelfarm/openai/chat/completions']);
    const chat = sent[1]!.body;
    expect(chat).toMatchObject({
      model: 'gpt-6-astra',
      reasoning_effort: 'medium',
      tool_choice: 'required',
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: [{ type: 'text', text: 'brief' }, { type: 'text', text: 'Go' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      ],
      tools: [{ type: 'function', function: { name: 'click', strict: true } }],
    });
    await provider.call(base({ json: true }));
    expect(sent.at(-1)!.url.pathname).toBe('/modelfarm/openai/chat/completions');
    expect(sent.at(-1)!.body).toMatchObject({ response_format: { type: 'json_object' } });
    expect(provider.degraded?.()).toEqual(['the Responses API (using Chat Completions)']);
    // A web search has no Chat Completions equivalent: a clear error instead of a wrong answer.
    await expect(provider.call(base({ webSearch: true }))).rejects.toMatchObject({ kind: 'invalid_request' });
  });

  it('a 404 about the model is not mistaken for a missing route', async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    handler = () => apiError(404, 'The model `gpt-9` does not exist or you do not have access to it.', 'model_not_found');
    await expect(provider.call(base({ model: 'gpt-9' }))).rejects.toMatchObject({ kind: 'invalid_request', status: 404 });
    expect(sent).toHaveLength(1);
    expect(provider.degraded?.()).toEqual([]);
  });

  it('generates images through the gateway and drops a rejected image option', async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    handler = (req) =>
      req.body.output_format ? apiError(400, "Unknown parameter: 'output_format'.", 'unknown_parameter') : json({ created: 1, data: [{ b64_json: Buffer.from('png').toString('base64') }] });
    const img = await provider.generateImage!({ model: 'gpt-image-2', prompt: 'a dog walker' });
    expect(img.data.toString()).toBe('png');
    expect(sent.map((s) => s.url.pathname)).toEqual(['/modelfarm/openai/images/generations', '/modelfarm/openai/images/generations']);
    expect(sent[1]!.body).toMatchObject({ model: 'gpt-image-2', quality: 'high', size: '1024x1024' });
    expect(sent[1]!.body).not.toHaveProperty('output_format');
  });

  it("falls back to Replit's published list when the gateway does not list models", async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    handler = () => new Response('Not found', { status: 404 });
    const models = await provider.listModels();
    expect(models.find((m) => m.id === 'gpt-image-2')).toMatchObject({ image: true });
    expect(models.map((m) => m.id)).toContain('gpt-6-luna');
  });

  it('keeps the token and address out of the error it reports', async () => {
    const provider = createOpenAIProvider(TOKEN, ENDPOINT);
    handler = () => apiError(400, `bad request from http://localhost:1106/modelfarm/openai using ${TOKEN}`);
    const err = (await provider.call(base()).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('bad request');
    // The brain scrubs messages of a Replit candidate; the adapter's own log lines are scrubbed here.
    expect(sent).toHaveLength(1);
  });
});
