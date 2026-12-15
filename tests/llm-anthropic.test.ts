import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  options: [] as unknown[],
  create: vi.fn(),
  stream: vi.fn(),
  list: vi.fn(),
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

import { ANTHROPIC_DEFAULTS, ANTHROPIC_PRICING, createAnthropicProvider } from '../server/llm/anthropic';
import { estimateCost, priceFor } from '../server/llm/pricing';
import { LlmError, type LlmRequest, type ToolSpec } from '../server/llm/types';

type Block = Record<string, unknown>;

function reply(content: Block[], extra: Record<string, unknown> = {}) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    container: null,
    content,
    stop_reason: 'end_turn',
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: null },
    ...extra,
  };
}

const TOOL: ToolSpec = {
  name: 'click',
  description: 'Click an element',
  parameters: { type: 'object', properties: { ref: { type: 'string', description: 'Element ref' } }, required: ['ref'] },
};

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return { model: 'claude-opus-5-5', system: 'You are a careful sales agent.', parts: [{ type: 'text', text: 'What next?' }], ...overrides };
}

/** Params and options of the n-th SDK create() call. */
function sent(n = 0): { params: Record<string, unknown>; options: { signal: AbortSignal } } {
  const [params, options] = sdk.create.mock.calls[n] as [Record<string, unknown>, { signal: AbortSignal }];
  return { params, options };
}

beforeEach(() => {
  sdk.options.length = 0;
  sdk.create.mockReset();
  sdk.stream.mockReset();
  // Requests with thinking headroom stream; by default the fake stream answers with whatever create() is set to.
  sdk.stream.mockImplementation((params: unknown, options: unknown) => ({ finalMessage: () => sdk.create(params, options) }));
  sdk.list.mockReset();
  sdk.create.mockResolvedValue(reply([{ type: 'text', text: 'Hello', citations: null }]));
});

describe('anthropic provider basics', () => {
  it('builds one SDK client with the key, a 5 minute timeout and no SDK-side retries', () => {
    const provider = createAnthropicProvider('  sk-ant-test  ');
    expect(provider.id).toBe('anthropic');
    expect(sdk.options).toEqual([{ apiKey: 'sk-ant-test', timeout: 300_000, maxRetries: 0 }]);
  });

  it('rejects a blank key as an auth error', () => {
    expect(() => createAnthropicProvider('  ')).toThrowError(LlmError);
    try {
      createAnthropicProvider('');
    } catch (err) {
      expect((err as LlmError).kind).toBe('auth');
    }
  });

  it('exposes the role defaults and only the text methods', () => {
    const provider = createAnthropicProvider('k');
    expect(provider.defaults()).toEqual({ agent: 'claude-opus-5-5', research: 'claude-opus-5-5', fast: 'claude-haiku-5-5' });
    expect(provider.defaults()).not.toBe(ANTHROPIC_DEFAULTS);
    expect(provider.generateImage).toBeUndefined();
    expect(provider.analyzeVideo).toBeUndefined();
    expect(provider.deepResearch).toBeUndefined();
  });

  it('prices models by longest prefix, with an expensive fallback', () => {
    expect(priceFor(ANTHROPIC_PRICING, 'claude-opus-5-5')).toMatchObject({ input: 4, output: 20, cachedInput: 0.2 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-opus-5')).toMatchObject({ input: 5, output: 25 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-opus-4-8')).toMatchObject({ input: 5, output: 25 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-sonnet-5-5')).toMatchObject({ input: 2, output: 10, cachedInput: 0.1 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-sonnet-4-6')).toMatchObject({ input: 3, output: 15 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-fable-5-2')).toMatchObject({ input: 8, output: 40 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-fable-5-1')).toMatchObject({ input: 10, output: 50, cachedInput: 0.25 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-haiku-5-5')).toMatchObject({ input: 0.1, output: 0.5 });
    expect(priceFor(ANTHROPIC_PRICING, 'claude-something-new')).toEqual(ANTHROPIC_PRICING.fallback);
    // 1M uncached in + 1M cache read + 1M cache write + 1M out on Opus 5.5.
    const usage = { inputTokens: 3_000_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(estimateCost(ANTHROPIC_PRICING, 'claude-opus-5-5', usage)).toBeCloseTo(4 + 0.2 + 5 + 20, 6);
  });
});

describe('request shape', () => {
  it('orders system, stable blocks and parts with cache breakpoints on the system and last stable block', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(
      request({
        stable: ['Task brief', '', 'Step 1 done'],
        parts: [
          { type: 'text', text: 'Current page' },
          { type: 'image', mime: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'text', text: '   ' },
        ],
      }),
    );
    const { params } = sent();
    expect(params.system).toEqual([{ type: 'text', text: 'You are a careful sales agent.', cache_control: { type: 'ephemeral' } }]);
    expect(params.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Task brief' },
          { type: 'text', text: 'Step 1 done', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'Current page' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      },
    ]);
  });

  it('sends adaptive thinking, explicit effort and refusal fallbacks on Opus 5.5, and no sampling parameters', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ effort: 'high', cacheKey: 'run_1' }));
    const { params } = sent();
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      // 4096 for the answer plus the thinking headroom of effort high.
      max_tokens: 4096 + 40_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    for (const key of ['temperature', 'top_p', 'top_k', 'tool_choice', 'tools', 'stream', 'metadata', 'container']) expect(params).not.toHaveProperty(key);
    expect(JSON.stringify(params)).not.toContain('budget_tokens');
    expect(JSON.stringify(params)).not.toContain('run_1');
  });

  it('defaults effort to medium and leaves fallbacks off Haiku 5.5', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ model: 'claude-haiku-5-5' }));
    const { params } = sent();
    expect(params).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } });
    expect(params).not.toHaveProperty('fallbacks');
    expect(params).not.toHaveProperty('betas');
  });

  it.each([
    ['claude-sonnet-5-5', true],
    ['claude-fable-5-2', true],
    ['claude-mythos-5-1', true],
    ['claude-mythos-5', false],
    ['claude-opus-5', true],
    ['claude-sonnet-5', false],
    ['claude-opus-4-8', false],
  ])('fallbacks on %s: %s', async (model, expected) => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ model }));
    expect('fallbacks' in sent().params).toBe(expected);
    expect(sent().params).toMatchObject({ thinking: { type: 'adaptive' } });
  });

  it('sends neither thinking nor effort to models older than Claude 4.6 or unrecognised ids', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ model: 'claude-haiku-4-5' }));
    await provider.call(request({ model: 'claude-sonnet-4-5-20250929' }));
    await provider.call(request({ model: 'claude-3-7-sonnet-latest' }));
    for (const n of [0, 1, 2]) {
      expect(sent(n).params).not.toHaveProperty('thinking');
      expect(sent(n).params).not.toHaveProperty('output_config');
    }
  });

  it('maps tools from the portable schema, keeps tool_choice auto and nudges through the prompt for requireTool', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ tools: [TOOL], requireTool: true }));
    const { params } = sent();
    expect(params.tools).toEqual([{ name: 'click', description: 'Click an element', input_schema: TOOL.parameters }]);
    expect(params.tool_choice).toEqual({ type: 'auto' });
    const content = (params.messages as Array<{ content: Block[] }>)[0].content;
    expect(content.at(-1)).toEqual({ type: 'text', text: 'Respond by calling at least one of the available tools.' });
    expect(JSON.stringify(params.tools)).not.toContain('additionalProperties');
    expect(JSON.stringify(params.tools)).not.toContain('strict');
    expect(JSON.stringify(params.tools)).not.toContain('eager_input_streaming');
  });

  it('asks for JSON through the prompt, never with an assistant prefill', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ json: true }));
    const { params } = sent();
    const messages = params.messages as Array<{ role: string; content: Block[] }>;
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
    expect(messages[0].content.at(-1)?.text).toMatch(/single valid JSON value only/);
    expect(params.output_config).toEqual({ effort: 'medium' });
  });

  it('uses the current web search tool on new models and the basic one on older models', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ webSearch: true }));
    await provider.call(request({ model: 'claude-haiku-4-5', webSearch: true }));
    expect(sent(0).params.tools).toEqual([{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }]);
    expect(sent(0).params).not.toHaveProperty('tool_choice');
    expect(sent(1).params.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]);
  });

  it('skips the system block when it is blank and rejects a request with nothing to send', async () => {
    const provider = createAnthropicProvider('k');
    await provider.call(request({ system: '  ' }));
    expect(sent().params).not.toHaveProperty('system');
    await expect(provider.call(request({ parts: [{ type: 'text', text: ' ' }] }))).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(sdk.create).toHaveBeenCalledTimes(1);
  });

  it('streams and collects the final message when max_tokens exceeds 8000', async () => {
    const finalMessage = vi.fn().mockResolvedValue(reply([{ type: 'text', text: 'Streamed', citations: null }]));
    sdk.stream.mockReturnValue({ finalMessage });
    const provider = createAnthropicProvider('k');
    const res = await provider.call(request({ maxOutputTokens: 16_000 }));
    expect(sdk.create).not.toHaveBeenCalled();
    expect(sdk.stream).toHaveBeenCalledTimes(1);
    expect(sdk.stream.mock.calls[0][0]).toMatchObject({ max_tokens: 16_000 + 20_000, model: 'claude-opus-5-5' });
    expect(res.text).toBe('Streamed');
    // A model without thinking gets exactly what was asked for and is not streamed at 8000.
    await provider.call(request({ model: 'claude-haiku-4-5', maxOutputTokens: 8_000 }));
    expect(sdk.create).toHaveBeenCalledTimes(1);
    expect(sent().params.max_tokens).toBe(8_000);
  });

  it('adds thinking room on top of maxOutputTokens, since thinking counts toward max_tokens', async () => {
    const provider = createAnthropicProvider('k');
    // deep research query planning: 1000 answer tokens at the default effort on Opus 5.5 (thinking cannot be off).
    await provider.call(request({ maxOutputTokens: 1_000 }));
    expect(sent(0).params).toMatchObject({ max_tokens: 21_000, output_config: { effort: 'medium' } });
    await provider.call(request({ model: 'claude-haiku-5-5', maxOutputTokens: 3_000, effort: 'low' }));
    expect(sent(1).params.max_tokens).toBe(11_000);
    // Capped at 64K, but never below what the caller asked for.
    await provider.call(request({ maxOutputTokens: 30_000, effort: 'high' }));
    expect(sent(2).params.max_tokens).toBe(64_000);
    await provider.call(request({ maxOutputTokens: 100_000, effort: 'high' }));
    expect(sent(3).params.max_tokens).toBe(100_000);
    for (let i = 0; i < 4; i++) expect(sent(i).params.max_tokens as number).toBeGreaterThan(1_000);
  });

  it('passes a signal that follows the caller signal', async () => {
    const provider = createAnthropicProvider('k');
    const controller = new AbortController();
    await provider.call(request({ signal: controller.signal }));
    const { options } = sent();
    expect(options.signal.aborted).toBe(false);
    controller.abort();
    expect(options.signal.aborted).toBe(true);
  });
});

describe('response parsing', () => {
  it('joins text, returns tool calls and ignores thinking blocks', async () => {
    sdk.create.mockResolvedValue(
      reply(
        [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'text', text: 'Opening the ', citations: null },
          { type: 'text', text: 'pricing page.', citations: null },
          { type: 'tool_use', id: 'toolu_1', name: 'click', input: { ref: 'e12' } },
          { type: 'tool_use', id: 'toolu_2', name: 'click', input: 'not an object' },
        ],
        { stop_reason: 'tool_use', model: 'claude-opus-5-5' },
      ),
    );
    const res = await createAnthropicProvider('k').call(request({ tools: [TOOL] }));
    expect(res).toMatchObject({ text: 'Opening the pricing page.', stop: 'tool_calls', model: 'claude-opus-5-5', citations: [] });
    expect(res.toolCalls).toEqual([
      { id: 'toolu_1', name: 'click', args: { ref: 'e12' } },
      { id: 'toolu_2', name: 'click', args: {} },
    ]);
  });

  it('separates text interrupted by server tool blocks', async () => {
    sdk.create.mockResolvedValue(
      reply([
        { type: 'text', text: 'Searching.', citations: null },
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
        { type: 'text', text: 'Found it.', citations: null },
      ]),
    );
    const res = await createAnthropicProvider('k').call(request({ webSearch: true }));
    expect(res.text).toBe('Searching.\n\nFound it.');
    expect(res.stop).toBe('end');
  });

  it('discards the partial output and tool calls of a refusal', async () => {
    sdk.create.mockResolvedValue(
      reply(
        [
          { type: 'text', text: 'Partial', citations: null },
          { type: 'tool_use', id: 'toolu_1', name: 'click', input: { ref: 'e1' } },
        ],
        { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } },
      ),
    );
    const res = await createAnthropicProvider('k').call(request({ tools: [TOOL] }));
    expect(res).toMatchObject({ text: '', toolCalls: [], stop: 'refusal', citations: [] });
  });

  it('drops a tool call cut off by max_tokens', async () => {
    sdk.create.mockResolvedValue(
      reply(
        [
          { type: 'tool_use', id: 'toolu_1', name: 'click', input: { ref: 'e1' } },
          { type: 'tool_use', id: 'toolu_2', name: 'click', input: { ref: 'e' } },
        ],
        { stop_reason: 'max_tokens' },
      ),
    );
    const res = await createAnthropicProvider('k').call(request({ tools: [TOOL] }));
    expect(res.stop).toBe('max_tokens');
    expect(res.toolCalls.map((c) => c.id)).toEqual(['toolu_1']);
  });

  it('keeps text across a mid-output fallback but only tool calls after it', async () => {
    sdk.create.mockResolvedValue(
      reply(
        [
          { type: 'text', text: 'I will open ', citations: null },
          { type: 'tool_use', id: 'toolu_old', name: 'click', input: { ref: 'e1' } },
          { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal' } },
          { type: 'text', text: 'the page.', citations: null },
          { type: 'tool_use', id: 'toolu_new', name: 'click', input: { ref: 'e2' } },
        ],
        { stop_reason: 'tool_use', model: 'claude-opus-5' },
      ),
    );
    const res = await createAnthropicProvider('k').call(request({ tools: [TOOL] }));
    expect(res.model).toBe('claude-opus-5');
    expect(res.toolCalls.map((c) => c.id)).toEqual(['toolu_new']);
    expect(res.text).toBe('I will open the page.');
  });

  it('returns deduplicated web citations, falling back to search results when the text cites none', async () => {
    const cite = (url: string, title: string | null) => ({ type: 'web_search_result_location', url, title, cited_text: 'x', encrypted_index: 'e' });
    sdk.create.mockResolvedValueOnce(
      reply([
        { type: 'text', text: 'A', citations: [cite('https://a.example/', 'Site A'), cite('https://a.example/', 'Site A again')] },
        { type: 'text', text: 'B', citations: [cite('https://b.example/', null), cite('javascript:alert(1)', 'bad')] },
      ]),
    );
    const provider = createAnthropicProvider('k');
    const first = await provider.call(request({ webSearch: true }));
    expect(first.citations).toEqual([
      { url: 'https://a.example/', title: 'Site A' },
      { url: 'https://b.example/', title: 'https://b.example/' },
    ]);
    sdk.create.mockResolvedValueOnce(
      reply([
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_1',
          content: [
            { type: 'web_search_result', url: 'https://c.example/', title: 'C', encrypted_content: 'x', page_age: null },
            { type: 'web_search_result', url: 'https://c.example/', title: 'C', encrypted_content: 'x', page_age: null },
          ],
        },
        { type: 'text', text: 'Summary', citations: null },
      ]),
    );
    const second = await provider.call(request({ webSearch: true }));
    expect(second.citations).toEqual([{ url: 'https://c.example/', title: 'C' }]);
  });

  it('resumes a paused server-tool turn with the content so far and the container, summing usage', async () => {
    const firstContent = [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
    ];
    sdk.create
      .mockResolvedValueOnce(reply(firstContent, { stop_reason: 'pause_turn', container: { id: 'cntr_1', expires_at: 'x', skills: null } }))
      .mockResolvedValueOnce(reply([{ type: 'text', text: 'Done', citations: null }]));
    const res = await createAnthropicProvider('k').call(request({ webSearch: true }));
    expect(sdk.create).toHaveBeenCalledTimes(2);
    const { params } = sent(1);
    expect(params.container).toBe('cntr_1');
    const messages = params.messages as Array<{ role: string; content: Block[] }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1].content).toEqual(firstContent);
    expect(res).toMatchObject({ text: 'Done', stop: 'end' });
    expect(res.usage).toMatchObject({ inputTokens: 20, outputTokens: 10 });
  });

  it('keeps the last container id and stops resuming after five pauses', async () => {
    const paused = (container: unknown) => reply([{ type: 'text', text: '.', citations: null }], { stop_reason: 'pause_turn', container });
    sdk.create.mockResolvedValue(paused(null)).mockResolvedValueOnce(paused({ id: 'cntr_9', expires_at: 'x', skills: null }));
    const res = await createAnthropicProvider('k').call(request({ webSearch: true }));
    expect(sdk.create).toHaveBeenCalledTimes(6);
    const last = sent(5).params;
    expect(last.container).toBe('cntr_9');
    expect((last.messages as Array<{ role: string }>).map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'assistant', 'assistant']);
    expect(sent(0).params).not.toHaveProperty('container');
    expect(res.stop).toBe('other');
  });
});
