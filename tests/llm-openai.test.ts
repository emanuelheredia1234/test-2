import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenAIProvider, OPENAI_DEFAULTS, OPENAI_PRICING } from '../server/llm/openai';
import { estimateCost, estimateImageCost, priceFor } from '../server/llm/pricing';
import { LlmError, type LlmRequest, type ToolSpec } from '../server/llm/types';

/**
 * The real OpenAI SDK runs against a stubbed global fetch (the SDK reads it when the client is built), so these
 * tests check the exact HTTP requests the SDK sends and its real error classes. Nothing leaves the process.
 */
interface Sent {
  method: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const KEY = 'sk-test-0123456789abcdef';
let sent: Sent[] = [];
let handler: (req: Sent, signal?: AbortSignal | null) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'req_test' },
  });
}

function apiError(status: number, message: string, code: string | null, type = 'invalid_request_error'): Response {
  return json({ error: { message, type, param: null, code } }, status);
}

function oaResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'resp_1',
    object: 'response',
    created_at: 1,
    model: 'gpt-6.3-astra',
    status: 'completed',
    error: null,
    incomplete_details: null,
    output: [],
    usage: usage(1200, 0, 0, 80),
    ...over,
  };
}

function usage(input: number, cached: number, written: number, output: number) {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: Math.floor(output / 2) },
    total_tokens: input + output,
  };
}

function message(text: string, annotations: unknown[] = []) {
  return { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations }] };
}

function fnCall(name: string, args: string, callId: string) {
  return { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: args, status: 'completed' };
}

function searchCall(queries: string[], sources: string[] = []) {
  return {
    type: 'web_search_call',
    id: 'ws_1',
    status: 'completed',
    action: { type: 'search', queries, sources: sources.map((url) => ({ type: 'url', url })) },
  };
}

const CLICK: ToolSpec = {
  name: 'click',
  description: 'Click an element',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector' },
      button: { type: 'string', enum: ['left', 'right'] },
      tags: { type: 'array', items: { type: 'string' } },
    },
    required: ['selector'],
  },
};

function base(over: Partial<LlmRequest> = {}): LlmRequest {
  return { model: 'gpt-6.3-astra', system: 'You are a sales agent.', parts: [{ type: 'text', text: 'Next step?' }], ...over };
}

function lastBody(): Record<string, unknown> {
  return sent.at(-1)!.body;
}

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LlmError);
  return err as LlmError;
}

beforeEach(() => {
  sent = [];
  handler = () => json(oaResponse({ output: [message('ok')] }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const text = typeof init?.body === 'string' ? init.body : '';
      const req: Sent = {
        method: init?.method ?? 'GET',
        path: url.pathname,
        headers: new Headers(init?.headers),
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      };
      sent.push(req);
      if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      return handler(req, init?.signal);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('openai request shape', () => {
  it('sends system, stable blocks and parts in order with explicit cache breakpoints on GPT-5.6+', async () => {
    const provider = createOpenAIProvider(KEY);
    await provider.call(
      base({
        system: 'SYS',
        stable: ['brief', 'step 1', 'step 2'],
        parts: [
          { type: 'text', text: 'page state' },
          { type: 'image', mime: 'image/png', data: 'iVBORw0KGgo=' },
        ],
        tools: [CLICK],
        requireTool: true,
        effort: 'high',
        maxOutputTokens: 16_000,
        cacheKey: 'run_42',
      }),
    );
    const req = sent[0]!;
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v1/responses');
    expect(req.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    const bp = { mode: 'explicit' };
    expect(req.body).toEqual({
      model: 'gpt-6.3-astra',
      store: false,
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'SYS', prompt_cache_breakpoint: bp }] },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'brief' },
            { type: 'input_text', text: 'step 1', prompt_cache_breakpoint: bp },
            { type: 'input_text', text: 'step 2', prompt_cache_breakpoint: bp },
            { type: 'input_text', text: 'page state' },
            { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'auto' },
          ],
        },
      ],
      max_output_tokens: 16_000 + 40_000,
      reasoning: { effort: 'high' },
      prompt_cache_options: { mode: 'explicit' },
      tool_choice: 'required',
      tools: [
        {
          type: 'function',
          name: 'click',
          description: 'Click an element',
          strict: true,
          parameters: {
            type: 'object',
            properties: {
              selector: { type: 'string', description: 'CSS selector' },
              button: { type: ['string', 'null'], enum: ['left', 'right', null] },
              tags: { type: ['array', 'null'], items: { type: 'string' } },
            },
            required: ['selector', 'button', 'tags'],
            additionalProperties: false,
          },
        },
      ],
    });
  });

  it('uses implicit caching with a routing key and default budgets on older models', async () => {
    await createOpenAIProvider(KEY).call(base({ model: 'gpt-5.5', stable: ['brief'], cacheKey: 'r'.repeat(100) }));
    const body = lastBody();
    expect(JSON.stringify(body)).not.toContain('prompt_cache_breakpoint');
    expect(body.prompt_cache_options).toBeUndefined();
    expect(body.prompt_cache_key).toBe('r'.repeat(64));
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body.max_output_tokens).toBe(4096 + 20_000);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    for (const forbidden of ['temperature', 'top_p', 'instructions', 'previous_response_id']) expect(body).not.toHaveProperty(forbidden);
  });

  it('sends no reasoning to non-reasoning models and clamps the output budget to the model limit', async () => {
    await createOpenAIProvider(KEY).call(base({ model: 'gpt-4.1', maxOutputTokens: 50_000 }));
    expect(lastBody().reasoning).toBeUndefined();
    expect(lastBody().max_output_tokens).toBe(32_768);
  });

  it('falls back to a non-strict tool when the schema is not portable', async () => {
    const loose: ToolSpec = {
      name: 'note',
      description: 'Save a note',
      parameters: { type: 'object', properties: { meta: { type: 'object' }, text: { type: 'string', format: 'email' } } },
    };
    await createOpenAIProvider(KEY).call(base({ tools: [loose, { ...CLICK, name: 'noop', parameters: { type: 'object', properties: {} } }] }));
    const tools = lastBody().tools as Record<string, unknown>[];
    expect(tools[0]).toEqual({ type: 'function', name: 'note', description: 'Save a note', parameters: loose.parameters, strict: false });
    expect(tools[1]!.parameters).toEqual({ type: 'object', properties: {}, required: [], additionalProperties: false });
    expect(tools[1]!.strict).toBe(true);
  });

  it('json mode uses json_object and adds a JSON hint only when the context never mentions JSON', async () => {
    const provider = createOpenAIProvider(KEY);
    await provider.call(base({ json: true }));
    expect(lastBody().text).toEqual({ format: { type: 'json_object' } });
    let content = (lastBody().input as { content: { text?: string }[] }[])[1]!.content;
    expect(content.at(-1)!.text).toMatch(/JSON/);

    await provider.call(base({ json: true, parts: [{ type: 'text', text: 'Reply as JSON: {"ok":true}' }] }));
    content = (lastBody().input as { content: { text?: string }[] }[])[1]!.content;
    expect(content).toHaveLength(1);
  });

  it('webSearch adds the built-in web_search tool and asks for the sources', async () => {
    await createOpenAIProvider(KEY).call(base({ webSearch: true }));
    expect(lastBody().tools).toEqual([{ type: 'web_search' }]);
    expect(lastBody().include).toEqual(['web_search_call.action.sources']);
  });

  it('rejects a request with no content without calling the API', async () => {
    const err = await failure(createOpenAIProvider(KEY).call(base({ parts: [] })));
    expect(err.kind).toBe('invalid_request');
    expect(sent).toHaveLength(0);
  });
});

describe('openai response parsing', () => {
  it('returns text, tool calls (nulls dropped, bad JSON tolerated), usage and the answering model', async () => {
    handler = () =>
      json(
        oaResponse({
          model: 'gpt-6.3-astra-2026-12-01',
          output: [
            { type: 'reasoning', id: 'rs_1', summary: [] },
            message('Clicking the pricing link.'),
            fnCall('click', '{"selector":"#pricing","button":null,"tags":null}', 'call_a'),
            fnCall('type', 'not json', 'call_b'),
          ],
          usage: usage(10_000, 6_000, 2_000, 900),
        }),
      );
    const res = await createOpenAIProvider(KEY).call(base({ tools: [CLICK] }));
    expect(res.text).toBe('Clicking the pricing link.');
    expect(res.toolCalls).toEqual([
      { id: 'call_a', name: 'click', args: { selector: '#pricing' } },
      { id: 'call_b', name: 'type', args: {} },
    ]);
    expect(res.stop).toBe('tool_calls');
    expect(res.model).toBe('gpt-6.3-astra-2026-12-01');
    expect(res.usage).toEqual({ inputTokens: 10_000, cachedInputTokens: 6_000, cacheWriteTokens: 2_000, outputTokens: 900, costUsd: 0 });
    expect(res.citations).toEqual([]);
  });

  it.each([
    [{ status: 'completed', output: [message('Done.')] }, 'end', 'Done.'],
    [{ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }, 'max_tokens', ''],
    [{ status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [message('Par')] }, 'blocked', 'Par'],
    [
      {
        status: 'completed',
        output: [{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }],
      },
      'refusal',
      'I cannot help with that.',
    ],
    [{ status: 'failed', error: { code: 'bio_policy', message: 'blocked' }, output: [] }, 'blocked', ''],
  ])('maps %j to stop %s', async (over, stop, text) => {
    handler = () => json(oaResponse(over));
    const res = await createOpenAIProvider(KEY).call(base());
    expect(res.stop).toBe(stop);
    expect(res.text).toBe(text);
  });

  it('throws overloaded when the response failed with a server error', async () => {
    handler = () => json(oaResponse({ status: 'failed', error: { code: 'server_error', message: 'oops' } }));
    const err = await failure(createOpenAIProvider(KEY).call(base()));
    expect(err.kind).toBe('overloaded');
    expect(err.retryable).toBe(true);
  });

  it('returns deduplicated URL citations with titles', async () => {
    handler = () =>
      json(
        oaResponse({
          output: [
            searchCall(['acme pricing'], ['https://acme.example/pricing']),
            message('Acme costs $10 [1][2][3].', [
              { type: 'url_citation', url: 'https://acme.example/pricing?utm_source=openai', title: 'Acme pricing', start_index: 0, end_index: 5 },
              { type: 'url_citation', url: 'https://acme.example/pricing#plans', title: 'Acme pricing', start_index: 6, end_index: 9 },
              { type: 'url_citation', url: 'https://news.example/acme', title: 'Acme news', start_index: 10, end_index: 12 },
              { type: 'url_citation', url: 'javascript:alert(1)', title: 'bad', start_index: 13, end_index: 14 },
            ]),
          ],
        }),
      );
    const res = await createOpenAIProvider(KEY).call(base({ webSearch: true }));
    expect(res.citations).toEqual([
      { url: 'https://acme.example/pricing', title: 'Acme pricing' },
      { url: 'https://news.example/acme', title: 'Acme news' },
    ]);
  });

  it('falls back to the searched sources when the answer has no citations', async () => {
    handler = () => json(oaResponse({ output: [searchCall(['q'], ['https://a.example/x', 'https://a.example/x']), message('Answer.')] }));
    const res = await createOpenAIProvider(KEY).call(base({ webSearch: true }));
    expect(res.citations).toEqual([{ url: 'https://a.example/x', title: 'a.example' }]);
  });
});

describe('openai error mapping', () => {
  it.each([
    [401, 'Incorrect API key provided', 'invalid_api_key', 'auth'],
    [403, 'Project does not have access to model', 'model_not_found', 'auth'],
    [404, 'The model `gpt-9` does not exist', 'model_not_found', 'invalid_request'],
    [429, 'Rate limit reached', 'rate_limit_exceeded', 'rate_limit'],
    [429, 'You exceeded your current quota', 'insufficient_quota', 'auth'],
    [500, 'Internal error', null, 'overloaded'],
    [503, 'The server is overloaded', 'server_is_overloaded', 'overloaded'],
    [400, "This model's maximum context length is 1050000 tokens", 'context_length_exceeded', 'context_length'],
    [400, "Unsupported parameter: 'temperature'", 'unsupported_parameter', 'invalid_request'],
  ])('HTTP %i (%s) -> %s', async (status, msg, code, kind) => {
    handler = () => apiError(status, msg, code);
    const err = await failure(createOpenAIProvider(KEY).call(base()));
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(status);
    expect(err.provider).toBe('openai');
  });

  it("passes the API's Retry-After on rate limits", async () => {
    handler = () => {
      const res = apiError(429, 'Rate limit reached', 'rate_limit_exceeded');
      res.headers.set('retry-after-ms', '35000');
      return res;
    };
    expect(await failure(createOpenAIProvider(KEY).call(base()))).toMatchObject({ kind: 'rate_limit', retryAfterMs: 35_000 });
    handler = () => {
      const res = apiError(429, 'Rate limit reached', 'rate_limit_exceeded');
      res.headers.set('retry-after', '20');
      return res;
    };
    expect(await failure(createOpenAIProvider(KEY).call(base()))).toMatchObject({ kind: 'rate_limit', retryAfterMs: 20_000 });
  });

  it.each([
    [400, 'invalid_prompt'],
    [403, 'misalignment_policy_violation'],
  ])('HTTP %i %s becomes a blocked answer instead of an error', async (status, code) => {
    handler = () => apiError(status, 'Request stopped', code);
    const res = await createOpenAIProvider(KEY).call(base());
    expect(res.stop).toBe('blocked');
    expect(res.toolCalls).toEqual([]);
  });

  it('never echoes an API key in the error message', async () => {
    handler = () => apiError(401, `Incorrect API key provided: sk-proj-abcdef1234567890. Find your key.`, 'invalid_api_key');
    const err = await failure(createOpenAIProvider(KEY).call(base()));
    expect(err.message).not.toContain('sk-proj-abcdef1234567890');
    expect(err.message).toContain('[redacted key]');
  });

  it('maps network failures to network', async () => {
    handler = () => {
      throw new TypeError('fetch failed');
    };
    const err = await failure(createOpenAIProvider(KEY).call(base()));
    expect(err.kind).toBe('network');
    expect(err.retryable).toBe(true);
  });

  it('honours an already-aborted signal and an abort mid-request', async () => {
    const provider = createOpenAIProvider(KEY);
    expect((await failure(provider.call(base({ signal: AbortSignal.abort() })))).kind).toBe('aborted');

    const controller = new AbortController();
    handler = (_req, signal) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const pending = provider.call(base({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 5);
    expect((await failure(pending)).kind).toBe('aborted');
  });

  it('times a request out after 5 minutes as a network error', async () => {
    vi.useFakeTimers();
    handler = (_req, signal) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    let settled = false;
    const pending = failure(createOpenAIProvider(KEY).call(base())).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    const err = await pending;
    expect(err.kind).toBe('network');
    expect(err.message).toMatch(/timed out/);
  });
});

describe('openai models', () => {
  const ids = [
    ['gpt-6-luna'],
    ['gpt-6.3-astra'],
    ['gpt-5.4-mini'],
    ['gpt-4o', '2027-01-14'],
    ['gpt-5', '2026-12-11'],
    ['gpt-6.2-sol'],
    ['gpt-6.3-astra-2026-12-01'],
    ['gpt-realtime-2'],
    ['text-embedding-3-large'],
    ['whisper-1'],
    ['gpt-5.5-pro'],
    ['chat-latest'],
    ['gpt-6-cyber'],
    ['o3-deep-research'],
    ['ft:gpt-4.1:acme::abc123'],
    ['dall-e-3'],
    ['gpt-image-2', '2027-02-10'],
    ['gpt-image-2.6-flare'],
    ['gpt-image-2.6-sunburst'],
  ];

  it('lists chat models best first, then image models, with labels and capabilities', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z'), toFake: ['Date'] });
    handler = () =>
      json({ object: 'list', data: ids.map(([id, shutdown]) => ({ id, object: 'model', created: 1, owned_by: 'openai', shutdown_date: shutdown ?? null })) });
    const models = await createOpenAIProvider(KEY).listModels();
    expect(sent[0]).toMatchObject({ method: 'GET', path: '/v1/models' });
    expect(models.map((m) => [m.id, m.label])).toEqual([
      ['gpt-6.3-astra', 'GPT-6.3 Astra'],
      ['gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['gpt-6-luna', 'GPT-6 Luna'],
      ['gpt-5.4-mini', 'GPT-5.4 mini'],
      ['gpt-4o', 'GPT-4o (retiring 2027-01-14)'],
      ['gpt-image-2.6-sunburst', 'GPT-Image-2.6 Sunburst'],
      ['gpt-image-2.6-flare', 'GPT-Image-2.6 Flare'],
      ['gpt-image-2', 'GPT-Image-2 (retiring 2027-02-10)'],
    ]);
    expect(models[0]).toEqual({ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'openai', vision: true, tools: true, contextWindow: 1_050_000 });
    expect(models.find((m) => m.id === 'gpt-5.4-mini')!.contextWindow).toBe(400_000);
    expect(models.find((m) => m.id === 'gpt-image-2.6-sunburst')).toMatchObject({ image: true, contextWindow: null });
  });

  it('validate makes one authenticated call and maps a bad key to auth', async () => {
    handler = () => json({ object: 'list', data: [] });
    await createOpenAIProvider(KEY).validate();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);

    handler = () => apiError(401, 'Incorrect API key provided', 'invalid_api_key');
    expect((await failure(createOpenAIProvider('sk-wrong-key-000000').validate())).kind).toBe('auth');
  });

  it('works without a key for defaults and reports auth on calls', async () => {
    const provider = createOpenAIProvider('  ');
    expect(provider.defaults()).toEqual(OPENAI_DEFAULTS);
    expect((await failure(provider.validate())).kind).toBe('auth');
    expect(sent).toHaveLength(0);
  });
});

describe('openai image generation', () => {
  it('calls the Images API and returns the decoded image', async () => {
    const png = Buffer.from('fake-png-bytes');
    handler = () =>
      json({
        created: 1,
        model: 'gpt-image-2.6-sunburst',
        output_format: 'png',
        data: [{ b64_json: png.toString('base64') }],
        usage: { input_tokens: 30, output_tokens: 6000, total_tokens: 6030, input_tokens_details: { image_tokens: 0, text_tokens: 30 } },
      });
    const res = await createOpenAIProvider(KEY).generateImage!({ model: 'gpt-image-2.6-sunburst', prompt: ' A lighthouse ', aspectRatio: '16:9' });
    expect(sent[0]).toMatchObject({ method: 'POST', path: '/v1/images/generations' });
    expect(sent[0]!.body).toEqual({ model: 'gpt-image-2.6-sunburst', prompt: 'A lighthouse', n: 1, size: '1536x864', quality: 'high', output_format: 'png' });
    expect(res.mime).toBe('image/png');
    expect(res.data.equals(png)).toBe(true);
    expect(res.model).toBe('gpt-image-2.6-sunburst');
    expect(res.usage).toMatchObject({ inputTokens: 30, outputTokens: 6000, costUsd: 0 });
  });

  it('rejects empty prompts and missing image data', async () => {
    const provider = createOpenAIProvider(KEY);
    expect((await failure(provider.generateImage!({ model: 'gpt-image-2.6-sunburst', prompt: '  ' }))).kind).toBe('invalid_request');
    expect(sent).toHaveLength(0);
    handler = () => json({ created: 1, data: [] });
    expect((await failure(provider.generateImage!({ model: 'gpt-image-2.6-sunburst', prompt: 'x' }))).kind).toBe('unknown');
    handler = () => apiError(400, 'Your request was rejected by the safety system', 'moderation_blocked');
    expect((await failure(provider.generateImage!({ model: 'gpt-image-2.6-sunburst', prompt: 'x' }))).kind).toBe('invalid_request');
  });
});

describe('openai deep research', () => {
  const final = oaResponse({
    id: 'resp_bg',
    output: [searchCall(['acme funding']), message('# Report\nAcme raised $5M.', [{ type: 'url_citation', url: 'https://acme.example/news', title: 'Acme news', start_index: 0, end_index: 3 }])],
    usage: usage(50_000, 0, 0, 20_000),
  });

  function route(polls: Response[]) {
    handler = (req) => {
      if (req.path === '/v1/responses') return json(oaResponse({ id: 'resp_bg', status: 'queued', output: [], usage: null }));
      if (req.path === '/v1/responses/resp_bg/cancel') return json(oaResponse({ id: 'resp_bg', status: 'cancelled' }));
      return polls.length > 1 ? polls.shift()! : polls[0]!.clone();
    };
  }

  it('runs one background request, polls it, reports progress and returns the cited report', async () => {
    vi.useFakeTimers();
    route([
      json(oaResponse({ id: 'resp_bg', status: 'in_progress', output: [searchCall(['acme funding'])] })),
      apiError(503, 'overloaded', 'server_is_overloaded'),
      json(oaResponse({ id: 'resp_bg', status: 'in_progress', output: [searchCall(['acme funding']), searchCall(['acme ceo'])] })),
      json(final),
    ]);
    const notes: string[] = [];
    const pending = createOpenAIProvider(KEY).deepResearch!({
      model: 'gpt-6.3-astra',
      question: 'Who funds Acme?',
      onProgress: (n) => notes.push(n),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const res = await pending;
    const create = sent[0]!;
    expect(create.path).toBe('/v1/responses');
    expect(create.body).toMatchObject({
      model: 'gpt-6.3-astra',
      store: false,
      background: true,
      tools: [{ type: 'web_search' }],
      include: ['web_search_call.action.sources'],
      reasoning: { effort: 'xhigh' },
    });
    expect((create.body.input as { role: string; content: string }[]).map((m) => m.role)).toEqual(['developer', 'user']);
    expect(sent.slice(1).every((s) => s.method === 'GET' && s.path === '/v1/responses/resp_bg')).toBe(true);
    expect(notes).toEqual(['Deep research started', 'Searching: acme funding', 'Searching: acme ceo', 'Deep research finished']);
    expect(res.report).toBe('# Report\nAcme raised $5M.');
    expect(res.citations).toEqual([{ url: 'https://acme.example/news', title: 'Acme news' }]);
    expect(res.usage).toMatchObject({ inputTokens: 50_000, outputTokens: 20_000 });
    expect(res.model).toBe('gpt-6.3-astra');
  });

  it('gives up after maxMinutes, cancels the run and keeps a heartbeat', async () => {
    vi.useFakeTimers();
    route([json(oaResponse({ id: 'resp_bg', status: 'in_progress', output: [] }))]);
    const notes: string[] = [];
    const pending = failure(
      createOpenAIProvider(KEY).deepResearch!({ model: 'gpt-6.3-astra', question: 'q', maxMinutes: 1, onProgress: (n) => notes.push(n) }),
    );
    await vi.advanceTimersByTimeAsync(75_000);
    const err = await pending;
    expect(err.message).toMatch(/did not finish within 1 minute/);
    expect(notes).toContain('Still researching (1 min so far)');
    expect(sent.at(-1)).toMatchObject({ method: 'POST', path: '/v1/responses/resp_bg/cancel' });
  });

  it('cancels the run when the caller aborts', async () => {
    vi.useFakeTimers();
    route([json(oaResponse({ id: 'resp_bg', status: 'in_progress', output: [] }))]);
    const controller = new AbortController();
    const pending = failure(createOpenAIProvider(KEY).deepResearch!({ model: 'gpt-6.3-astra', question: 'q', signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(25_000);
    controller.abort();
    const err = await pending;
    expect(err.kind).toBe('aborted');
    expect(sent.at(-1)!.path).toBe('/v1/responses/resp_bg/cancel');
  });

  it('reports the usage of a run it gives up on or that fails, so the brain can charge it', async () => {
    vi.useFakeTimers();
    route([json(oaResponse({ id: 'resp_bg', status: 'in_progress', output: [], usage: null }))]);
    const timedOut = failure(createOpenAIProvider(KEY).deepResearch!({ model: 'gpt-6.3-astra', question: 'q', maxMinutes: 1 }));
    await vi.advanceTimersByTimeAsync(75_000);
    // usage comes from the cancelled response returned by the cancel call
    expect(await timedOut).toMatchObject({ billedModel: 'gpt-6.3-astra', billedUsage: { inputTokens: 1200, outputTokens: 80 } });

    route([json(oaResponse({ id: 'resp_bg', status: 'failed', error: { code: 'server_error', message: 'boom' }, output: [], usage: usage(30_000, 0, 0, 9_000) }))]);
    const failed = failure(createOpenAIProvider(KEY).deepResearch!({ model: 'gpt-6.3-astra', question: 'q' }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failed).toMatchObject({ kind: 'overloaded', billedUsage: { inputTokens: 30_000, outputTokens: 9_000 } });
  });

  it('throws when the run fails', async () => {
    vi.useFakeTimers();
    route([json(oaResponse({ id: 'resp_bg', status: 'failed', error: { code: 'server_error', message: 'boom' }, output: [] }))]);
    const pending = failure(createOpenAIProvider(KEY).deepResearch!({ model: 'gpt-6.3-astra', question: 'q' }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).kind).toBe('overloaded');
  });
});

describe('openai pricing and defaults', () => {
  it('prices every default model with its own entry', () => {
    for (const role of ['agent', 'research', 'fast'] as const) {
      expect(priceFor(OPENAI_PRICING, OPENAI_DEFAULTS[role]!)).not.toBe(OPENAI_PRICING.fallback);
    }
    expect(priceFor(OPENAI_PRICING, 'gpt-6-luna').input).toBe(0.1);
    expect(priceFor(OPENAI_PRICING, 'gpt-6.2-sol-2026-10-01').input).toBe(2);
    expect(priceFor(OPENAI_PRICING, 'gpt-5.6').output).toBe(30);
    expect(estimateImageCost(OPENAI_PRICING, OPENAI_DEFAULTS.image!)).toBe(0.25);
  });

  it('bills cached reads and 30-minute cache writes at their own rates', () => {
    const cost = estimateCost(OPENAI_PRICING, 'gpt-6.3-astra', { inputTokens: 10_000, cachedInputTokens: 6_000, cacheWriteTokens: 2_000, outputTokens: 1_000 });
    // 2,000 plain x $8 + 6,000 cached x $0.40 + 2,000 written x $10 + 1,000 output x $40, per 1M tokens
    expect(cost).toBeCloseTo(0.0784, 6);
  });
});
