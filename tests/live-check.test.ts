import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { estimateLiveSpend, formatLiveLine, redSquarePng, runLiveChecks, type LiveLine, type LiveTarget } from '../server/llm/live-check';
import type { ReplitEndpoint } from '../server/llm/replit';
import { LlmError, ZERO_USAGE, type LlmProvider, type ProviderFactory } from '../server/llm/types';

/**
 * The live self-check (`npm run doctor -- --live`). The first part runs the REAL adapters (real SDKs, real HTTP)
 * against a local stand-in for Replit's gateway that behaves the way the gateway might: no Responses API, no
 * streaming, no beta headers, no model listing for Anthropic. It proves that each SDK reaches the base address with
 * the gateway token, that the adapters degrade once and say so, and that the report never shows an address or token.
 * The second part checks the report itself with fake adapters.
 */

// Direct loopback connections: not through the sandbox's environment proxy (see tests/net.test.ts).
const savedProxyFlag = process.env.NODE_USE_ENV_PROXY;
delete process.env.NODE_USE_ENV_PROXY;

interface Seen {
  method: string;
  path: string;
  auth: string;
  body: Record<string, unknown>;
}

let server: http.Server;
let origin = '';
let seen: Seen[] = [];
const TOKENS = { anthropic: 'gw-anthropic-token-123', openai: 'gw-openai-token-123', google: 'gw-gemini-token-123' } as const;
const PNG = redSquarePng(4);

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function anthropicGateway(req: Seen, res: http.ServerResponse): void {
  if (req.method === 'GET') return send(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not Found' } });
  if (req.body.stream) return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'stream: streaming is not supported by this gateway' } });
  if (req.body.fallbacks) return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.' } });
  const tools = (req.body.tools as { name?: string; type?: string }[] | undefined) ?? [];
  const text = JSON.stringify(req.body.messages);
  const usage = { input_tokens: 40, output_tokens: 6, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const message = (content: unknown[], stop = 'end_turn') => ({ id: 'msg_1', type: 'message', role: 'assistant', model: req.body.model, content, stop_reason: stop, stop_sequence: null, usage });
  if (tools.some((t) => t.name === 'record')) return send(res, 200, message([{ type: 'tool_use', id: 'toolu_1', name: 'record', input: { value: 'ok' } }], 'tool_use'));
  if (tools.some((t) => t.type?.startsWith('web_search'))) {
    return send(res, 200, message([{ type: 'text', text: 'Paris', citations: [{ type: 'web_search_result_location', url: 'https://en.wikipedia.org/wiki/Paris', title: 'Paris', cited_text: 'Paris', encrypted_index: 'x' }] }]));
  }
  if (text.includes('"type":"image"')) return send(res, 200, message([{ type: 'text', text: 'Red' }]));
  if (text.includes('JSON')) return send(res, 200, message([{ type: 'text', text: '{"ok": true}' }]));
  send(res, 200, message([{ type: 'text', text: 'ok' }]));
}

function openaiGateway(req: Seen, res: http.ServerResponse): void {
  if (req.method === 'GET' && !req.path.endsWith('/models')) return send(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
  if (req.path.endsWith('/responses')) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return void res.end(`Cannot POST ${req.path}`);
  }
  if (req.path.endsWith('/models')) return send(res, 200, { object: 'list', data: [{ id: 'gpt-6-luna', object: 'model', created: 1, owned_by: 'openai' }, { id: 'gpt-image-2', object: 'model', created: 1, owned_by: 'openai' }] });
  if (req.path.endsWith('/images/generations')) return send(res, 200, { created: 1, data: [{ b64_json: PNG }], usage: { input_tokens: 10, output_tokens: 100 } });
  const messages = JSON.stringify(req.body.messages);
  const tools = (req.body.tools as unknown[] | undefined) ?? [];
  const msg = tools.length
    ? { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'record', arguments: '{"value":"ok"}' } }] }
    : { role: 'assistant', content: messages.includes('image_url') ? 'red' : req.body.response_format ? '{"ok":true}' : 'ok', refusal: null };
  send(res, 200, {
    id: 'chatcmpl_1',
    object: 'chat.completion',
    created: 1,
    model: req.body.model,
    choices: [{ index: 0, message: msg, finish_reason: tools.length ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
  });
}

function geminiGateway(req: Seen, res: http.ServerResponse): void {
  if (req.method === 'GET') {
    return send(res, 200, { models: [{ name: 'models/gemini-3.7-flash', displayName: 'Gemini 3.7 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 }] });
  }
  const config = (req.body.generationConfig ?? {}) as Record<string, unknown>;
  if (config.thinkingConfig) {
    return send(res, 400, { error: { code: 400, message: 'Invalid JSON payload received. Unknown name "thinkingConfig" at \'generation_config\': Cannot find field.', status: 'INVALID_ARGUMENT' } });
  }
  const usageMetadata = { promptTokenCount: 30, candidatesTokenCount: 5 };
  const reply = (parts: unknown[]) => send(res, 200, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata, modelVersion: String(req.path.split('/').pop()).split(':')[0] });
  const text = JSON.stringify(req.body.contents);
  if (Array.isArray(config.responseModalities)) return reply([{ inlineData: { mimeType: 'image/png', data: PNG } }]);
  if (req.body.tools && JSON.stringify(req.body.tools).includes('record')) return reply([{ functionCall: { name: 'record', args: { value: 'ok' } } }]);
  if (text.includes('inlineData')) return reply([{ text: 'Red' }]);
  if (config.responseMimeType === 'application/json') return reply([{ text: '{"ok": true}' }]);
  reply([{ text: 'ok' }]);
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (c: Buffer) => (raw += c.toString()));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://x');
      const seenReq: Seen = {
        method: request.method ?? 'GET',
        path: url.pathname,
        auth: String(request.headers['x-api-key'] ?? request.headers['x-goog-api-key'] ?? request.headers.authorization ?? ''),
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      if (request.headers['anthropic-beta']) seenReq.body = { ...seenReq.body, fallbacks: 'header' };
      seen.push(seenReq);
      if (url.pathname.startsWith('/modelfarm/anthropic')) return anthropicGateway(seenReq, response);
      if (url.pathname.startsWith('/modelfarm/openai')) return openaiGateway(seenReq, response);
      if (url.pathname.startsWith('/modelfarm/gemini')) return geminiGateway(seenReq, response);
      send(response, 404, { error: 'unknown' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (savedProxyFlag !== undefined) process.env.NODE_USE_ENV_PROXY = savedProxyFlag;
});

beforeEach(() => {
  seen = [];
});

function replitTargets(): LiveTarget[] {
  const ep = (p: string, apiKey: string): ReplitEndpoint => ({ apiKey, baseUrl: `${origin}/modelfarm/${p}` });
  return [
    { source: 'replit', provider: 'anthropic', key: TOKENS.anthropic, endpoint: ep('anthropic', TOKENS.anthropic), origin: 'Replit' },
    { source: 'replit', provider: 'openai', key: TOKENS.openai, endpoint: ep('openai', TOKENS.openai), origin: 'Replit' },
    { source: 'replit', provider: 'google', key: TOKENS.google, endpoint: ep('gemini', TOKENS.google), origin: 'Replit' },
  ];
}

const byCheck = (lines: LiveLine[], provider: string) => Object.fromEntries(lines.filter((l) => l.target.provider === provider && l.check !== 'adapter').map((l) => [l.check, l.level]));

describe('live check with the real adapters against a stand-in gateway', () => {
  it('reaches each base address with the gateway token, degrades once, and reports every capability', async () => {
    const { lines, spentUsd } = await runLiveChecks(replitTargets(), { timeoutMs: 20_000 });
    const report = lines.map(formatLiveLine).join('\n');

    expect(lines.filter((l) => l.check === 'gateway').map((l) => l.detail)).toEqual(Array(3).fill('answers at its address (HTTP 404 for a plain GET)').map((d, i) => (i === 2 ? 'answers at its address (HTTP 200 for a plain GET)' : d)));
    expect(byCheck(lines, 'anthropic')).toEqual({ gateway: 'ok', text: 'ok', agent: 'ok', json: 'ok', tools: 'ok', vision: 'ok', search: 'ok', image: 'skip', video: 'skip', models: 'fail' });
    expect(byCheck(lines, 'openai')).toEqual({ gateway: 'ok', text: 'ok', agent: 'ok', json: 'ok', tools: 'ok', vision: 'ok', search: 'skip', image: 'ok', video: 'skip', models: 'ok' });
    expect(byCheck(lines, 'google')).toEqual({ gateway: 'ok', text: 'ok', agent: 'ok', json: 'ok', tools: 'ok', vision: 'ok', search: 'skip', image: 'ok', video: 'skip', models: 'ok' });
    expect(spentUsd).toBeGreaterThan(0);

    // What the gateway refused is said once per provider, in plain words.
    const info = lines.filter((l) => l.level === 'info').map((l) => `${l.target.provider}: ${l.detail}`);
    expect(info).toEqual([
      expect.stringMatching(/^anthropic: .*the server-side fallback beta.*streaming.*model listing/),
      expect.stringMatching(/^openai: .*the Responses API \(using Chat Completions\)/),
      expect.stringMatching(/^google: .*the thinking setting/),
    ]);
    expect(report).toMatch(/Replit AI · Anthropic \(Claude\) · plain text \(agent model\): claude-opus-5: stop end, answered "ok"/);
    expect(report).toMatch(/Replit AI · Google \(Gemini\) · video analysis: not offered through Replit/);
    expect(report).toMatch(/Replit AI · Anthropic \(Claude\) · model list: the gateway did not list models; the adapter uses Replit's published list/);

    // Every request went to its gateway path with its own token; nothing reached a vendor or carried a version segment.
    expect(seen.length).toBeGreaterThan(20);
    // The reachability probe is a bare GET of the base address, without the token; everything else carries it.
    const probes = seen.filter((s) => s.method === 'GET' && /^\/modelfarm\/[a-z]+$/.test(s.path));
    expect(probes.map((s) => [s.path, s.auth])).toEqual([
      ['/modelfarm/anthropic', ''],
      ['/modelfarm/openai', ''],
      ['/modelfarm/gemini', ''],
    ]);
    for (const s of seen.filter((x) => !probes.includes(x))) {
      const provider = s.path.split('/')[2] as 'anthropic' | 'openai' | 'gemini';
      const token = provider === 'gemini' ? TOKENS.google : TOKENS[provider];
      expect(s.auth, s.path).toContain(token);
    }
    expect(seen.some((s) => s.path === '/modelfarm/anthropic/v1/messages')).toBe(true);
    expect(seen.some((s) => s.path === '/modelfarm/gemini/models/gemini-3.7-flash:generateContent')).toBe(true);
    expect(seen.some((s) => s.path === '/modelfarm/gemini/models/gemini-3-pro-image:generateContent')).toBe(true);
    expect(seen.some((s) => s.path === '/modelfarm/openai/chat/completions')).toBe(true);
    // Degraded once: the agent check (Opus 5) was first streamed with the beta header, then sent complete, then sent
    // without the header; no later request carried either, nor a thinking config to Gemini or a Responses call.
    const anthropicPosts = seen.filter((s) => s.path.startsWith('/modelfarm/anthropic') && s.method === 'POST');
    expect(anthropicPosts.slice(1, 4).map((s) => `${s.body.model} stream:${Boolean(s.body.stream)} beta:${Boolean(s.body.fallbacks)}`)).toEqual([
      'claude-opus-5 stream:true beta:true',
      'claude-opus-5 stream:false beta:true',
      'claude-opus-5 stream:false beta:false',
    ]);
    expect(anthropicPosts.slice(4).filter((s) => s.body.stream || s.body.fallbacks)).toEqual([]);
    expect(seen.filter((s) => s.path.endsWith('/responses'))).toHaveLength(1);
    expect(seen.filter((s) => s.path.startsWith('/modelfarm/gemini') && JSON.stringify(s.body).includes('thinkingConfig'))).toHaveLength(1);

    // The report never shows the gateway's address or token.
    expect(report).not.toContain(origin.replace('http://', ''));
    for (const token of Object.values(TOKENS)) expect(report).not.toContain(token);
  }, 60_000);
});

describe('live check report', () => {
  function fake(id: 'anthropic' | 'openai' | 'google', behave: (kind: string) => Error | null): ProviderFactory {
    return (key, endpoint) => {
      const p: LlmProvider = {
        id,
        call: async (req) => {
          const err = behave(req.json ? 'json' : req.tools ? 'tools' : 'text');
          if (err) throw err;
          return { text: req.json ? '{"a":1}' : 'ok', toolCalls: req.tools ? [{ id: '1', name: 'record', args: {} }] : [], stop: 'end', model: req.model, usage: { ...ZERO_USAGE, inputTokens: 10, outputTokens: 2 }, citations: [] };
        },
        listModels: async () => [{ id: `${id}-m`, label: 'm', provider: id }],
        validate: async () => undefined,
        defaults: () => (id === 'anthropic' ? { agent: 'claude-opus-5', fast: 'claude-haiku-4-5' } : { agent: 'gpt-6-astra', fast: 'gpt-6-luna' }),
      };
      void key;
      void endpoint;
      return p;
    };
  }

  it('says ok, failed (with the vendor message, secrets removed) or not run, and estimates the spend first', async () => {
    const target: LiveTarget = { source: 'keys', provider: 'anthropic', key: 'sk-ant-own-secret-key-123', origin: 'environment' };
    const factories = {
      anthropic: fake('anthropic', (kind) => (kind === 'json' ? new LlmError('anthropic', 'invalid_request', 'Anthropic API 400: bad key sk-ant-own-secret-key-123 at https://api.anthropic.com/v1/messages', 400) : null)),
    };
    const estimate = estimateLiveSpend([target], { factories });
    expect(estimate.requests).toBe(6); // text, agent, json, tools, image input, search (no images or video here)
    expect(estimate.usd).toBeGreaterThan(0);
    expect(estimate.usd).toBeLessThan(0.1);
    const out: string[] = [];
    const { lines } = await runLiveChecks([target], { factories, onLine: (l) => out.push(formatLiveLine(l)) });
    expect(lines.map((l) => `${l.check}:${l.level}`)).toEqual(['text:ok', 'agent:ok', 'json:fail', 'tools:ok', 'vision:ok', 'search:ok', 'image:skip', 'video:skip', 'models:ok']);
    const json = out.find((l) => l.includes('JSON output'))!;
    expect(json).toBe('[FAIL] Own key (environment) · Anthropic (Claude) · JSON output: claude-haiku-4-5: invalid_request (HTTP 400): Anthropic API 400: bad key [key] at [address]');
    expect(out.join('\n')).not.toContain('sk-ant-own-secret-key-123');
  });

  it('a capability check that answers but misses the point fails, and --no-images is respected', async () => {
    const target: LiveTarget = { source: 'keys', provider: 'openai', key: 'sk-x-123456789', origin: 'dashboard' };
    const factory: ProviderFactory = (key) => ({
      ...fake('openai', () => null)(key),
      call: async (req) => ({ text: req.json ? 'not json' : 'ok', toolCalls: [], stop: 'end', model: req.model, usage: { ...ZERO_USAGE }, citations: [] }),
      generateImage: async () => {
        throw new Error('should not run');
      },
      defaults: () => ({ agent: 'gpt-a', fast: 'gpt-f', image: 'gpt-image-2' }),
    });
    const { lines } = await runLiveChecks([target], { factories: { openai: factory }, skipImages: true });
    expect(lines.map((l) => `${l.check}:${l.level}`)).toEqual(['text:ok', 'agent:ok', 'json:fail', 'tools:fail', 'vision:ok', 'search:ok', 'image:skip', 'video:skip', 'models:ok']);
    expect(lines.find((l) => l.check === 'tools')?.detail).toMatch(/did NOT call the tool/);
    expect(lines.find((l) => l.check === 'image')?.detail).toBe('skipped (--no-images)');
  });
});

describe('live check: an unreachable gateway', () => {
  it('says so first, with the cause and without the address', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const endpoint = { apiKey: 'gw-token-unreachable', baseUrl: `http://127.0.0.1:${port}/modelfarm/anthropic` };
    const target: LiveTarget = { source: 'replit', provider: 'anthropic', key: endpoint.apiKey, endpoint, origin: 'Replit' };
    const { lines } = await runLiveChecks([target], { skipImages: true, timeoutMs: 5_000 });
    const gateway = lines.find((l) => l.check === 'gateway')!;
    expect(gateway.level).toBe('fail');
    expect(gateway.detail).toMatch(/not reachable: .*ECONNREFUSED/);
    const report = lines.map(formatLiveLine).join('\n');
    expect(report).not.toContain(String(port));
    expect(report).not.toContain(endpoint.apiKey);
  });
});
