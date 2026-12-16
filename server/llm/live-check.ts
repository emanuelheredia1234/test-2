import { crc32, deflateSync } from 'node:zlib';
import type { AiSource, ModelRole, ProviderId } from '../../shared/types';
import { errorMessage, truncate } from '../util/misc';
import { estimateCost, estimateImageCost } from './pricing';
import { DEFAULT_FACTORIES, PROVIDER_LABELS, PROVIDER_PRICING } from './providers';
import { REPLIT_CAPABILITIES, REPLIT_GATEWAY, scrubGateway, type ReplitEndpoint } from './replit';
import { LlmError, type LlmProvider, type LlmRequest, type ProviderFactory, type Usage } from './types';

/**
 * LIVE CHECK (`npm run doctor -- --live`): every configured source (own keys from the environment or the dashboard,
 * Replit AI Integrations) is exercised with the REAL adapters and tiny real requests, one capability at a time, and
 * each line says ok, failed (with the vendor's message, secrets and addresses removed) or not offered. It is the first
 * real test of the adapters against the vendors and against Replit's gateway, so a failure line names the request
 * (model, feature) and the vendor's own words: enough to fix the adapter or the constants in server/llm/replit.ts.
 */

export interface LiveTarget {
  source: AiSource;
  provider: ProviderId;
  /** The owner's key, or the integration's token. */
  key: string;
  /** Replit's gateway (source 'replit' only). */
  endpoint?: ReplitEndpoint;
  /** Where the credential comes from, for the report ("environment", "dashboard", "Replit"). */
  origin: string;
}

export type LiveCheckId = 'text' | 'agent' | 'json' | 'tools' | 'vision' | 'search' | 'image' | 'video' | 'models';

export interface LiveLine {
  level: 'ok' | 'fail' | 'skip' | 'info';
  target: LiveTarget;
  check: LiveCheckId | 'adapter' | 'gateway';
  detail: string;
}

export interface LiveOptions {
  /** Also try what the Replit profile does not offer (web search, video, ...), to find out whether it works. */
  probe?: boolean;
  /** Skip image generation (the most expensive request, ~$0.05-0.25). */
  skipImages?: boolean;
  /** Tests inject fake adapters. */
  factories?: Partial<Record<ProviderId, ProviderFactory>>;
  /** Called with each line as soon as it is known. */
  onLine?: (line: LiveLine) => void;
  timeoutMs?: number;
}

const LABEL: Record<LiveCheckId, string> = {
  text: 'plain text (fast model)',
  agent: 'plain text (agent model)',
  json: 'JSON output',
  tools: 'tool call',
  vision: 'image input',
  search: 'web search',
  image: 'image generation',
  video: 'video analysis',
  models: 'model list',
};

/** "Me at the zoo": 19 seconds, the oldest video on YouTube (a stable public test input). */
const VIDEO_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
/** Search fees on top of tokens: about $10 per 1,000 searches (Anthropic, OpenAI) or $14 (Google). */
const SEARCH_FEE_USD = 0.015;

/** Token counts the estimate assumes per check (inputs are tiny; reasoning models think a little). */
const ASSUMED: Record<Exclude<LiveCheckId, 'image' | 'models'>, { input: number; output: number }> = {
  text: { input: 60, output: 200 },
  agent: { input: 60, output: 600 },
  json: { input: 90, output: 200 },
  tools: { input: 250, output: 300 },
  vision: { input: 400, output: 200 },
  search: { input: 20_000, output: 600 },
  video: { input: 8_000, output: 300 },
};

export function sourceLabel(t: LiveTarget): string {
  return `${t.source === 'replit' ? 'Replit AI' : `Own key (${t.origin})`} · ${PROVIDER_LABELS[t.provider]}`;
}

/** A 32x32 solid red PNG (built here so the check needs no file). */
export function redSquarePng(size = 32): string {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, Buffer.from([220, 20, 20]))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

/** Removes the credential and, for Replit, the gateway token and every address from a message. */
export function scrubFor(t: LiveTarget): (message: string) => string {
  return (message) => {
    let out = t.key.length >= 8 ? message.replaceAll(t.key, '[key]') : message;
    out = scrubGateway(out, t.endpoint ?? null);
    return out.replace(/\s+/g, ' ').trim();
  };
}

function build(t: LiveTarget, opts: LiveOptions): LlmProvider {
  const factory = opts.factories?.[t.provider] ?? DEFAULT_FACTORIES[t.provider];
  if (t.source === 'keys') return factory(t.key);
  return factory(t.key, {
    baseUrl: t.endpoint!.baseUrl,
    profile: 'replit',
    ...(t.provider === 'google' ? { apiVersion: REPLIT_GATEWAY.googleApiVersion } : {}),
    ...(opts.probe ? { probe: true } : {}),
  });
}

interface Plan {
  check: LiveCheckId;
  model: string | null;
  /** Why it is not run, when it is not. */
  skip?: string;
}

function plan(t: LiveTarget, p: LlmProvider, opts: LiveOptions): Plan[] {
  const d: Partial<Record<ModelRole, string>> = p.defaults();
  const fast = d.fast ?? d.agent ?? null;
  const notOffered = (what: string) =>
    t.source === 'replit' ? `not offered through Replit (${what} is not documented; --probe tries it)` : `not offered by this provider's adapter`;
  const textPlans: Plan[] = (['text', 'json', 'tools', 'vision'] as const).map((check) => ({ check, model: fast }));
  const out: Plan[] = [textPlans[0]!, { check: 'agent', model: d.agent ?? null }, ...textPlans.slice(1)];
  out.push(p.webSearch === false ? { check: 'search', model: null, skip: notOffered('web search') } : { check: 'search', model: fast });
  if (!p.generateImage || !d.image) out.push({ check: 'image', model: null, skip: t.source === 'replit' && !REPLIT_CAPABILITIES[t.provider].includes('image') ? notOffered('image generation') : 'this provider makes no images' });
  else if (opts.skipImages) out.push({ check: 'image', model: d.image, skip: 'skipped (--no-images)' });
  else out.push({ check: 'image', model: d.image });
  out.push(p.analyzeVideo ? { check: 'video', model: fast } : { check: 'video', model: null, skip: t.source === 'replit' ? notOffered('video input') : 'only Gemini analyses YouTube videos' });
  out.push({ check: 'models', model: null });
  return out.map((x) => (x.model === null && !x.skip && x.check !== 'models' ? { ...x, skip: 'no default model for this job' } : x));
}

function usd(n: number): string {
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

/** What the planned checks cost at most, roughly (the estimate is printed before anything is sent). */
export function estimateLiveSpend(targets: LiveTarget[], opts: LiveOptions = {}): { usd: number; requests: number } {
  let total = 0;
  let requests = 0;
  for (const t of targets) {
    let p: LlmProvider;
    try {
      p = build(t, opts);
    } catch {
      continue;
    }
    for (const step of plan(t, p, opts)) {
      if (step.skip || step.check === 'models') continue;
      requests++;
      const pricing = PROVIDER_PRICING[t.provider];
      if (step.check === 'image') total += estimateImageCost(pricing, step.model!);
      else {
        const a = ASSUMED[step.check];
        total += estimateCost(pricing, step.model!, { inputTokens: a.input, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: a.output });
        if (step.check === 'search') total += SEARCH_FEE_USD;
      }
    }
  }
  return { usd: Math.round(total * 10_000) / 10_000, requests };
}

/** "fetch failed" alone says nothing: the causes underneath name the refused or unknown address. */
function causeChain(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err, depth = 0; e && depth < 4; depth++) {
    const rec = e as { message?: unknown; code?: unknown; cause?: unknown };
    const text = [typeof rec.code === 'string' ? rec.code : '', typeof rec.message === 'string' ? rec.message : String(e)].filter(Boolean).join(' ');
    if (text && !parts.includes(text)) parts.push(text);
    e = rec.cause;
  }
  return parts.join(' <- ');
}

/** Whether Replit's gateway answers at all (any HTTP status), before the capability checks. */
async function probeGateway(t: LiveTarget, scrub: (m: string) => string, timeoutMs: number): Promise<LiveLine> {
  try {
    const res = await fetch(t.endpoint!.baseUrl, { signal: AbortSignal.timeout(Math.min(timeoutMs, 15_000)) });
    await res.body?.cancel().catch(() => undefined);
    return { level: 'ok', target: t, check: 'gateway', detail: `answers at its address (HTTP ${res.status} for a plain GET)` };
  } catch (err) {
    return { level: 'fail', target: t, check: 'gateway', detail: `not reachable: ${truncate(scrub(causeChain(err)), 400)}` };
  }
}

function describeError(err: unknown, scrub: (m: string) => string): string {
  if (err instanceof LlmError) return `${err.kind}${err.status ? ` (HTTP ${err.status})` : ''}: ${truncate(scrub(err.message), 600)}`;
  return truncate(scrub(errorMessage(err)), 600);
}

function costOf(t: LiveTarget, model: string, usage: Usage): number {
  return estimateCost(PROVIDER_PRICING[t.provider], model, usage);
}

function stats(t: LiveTarget, model: string, usage: Usage, ms: number): string {
  return `${(ms / 1000).toFixed(1)} s, ${usage.inputTokens} in / ${usage.outputTokens} out tokens, ~${usd(costOf(t, model, usage))}`;
}

const quote = (s: string) => `"${truncate(s.replace(/\s+/g, ' ').trim(), 80)}"`;

async function runOne(t: LiveTarget, p: LlmProvider, step: Plan, signal: AbortSignal): Promise<{ ok: boolean; detail: string; usd: number }> {
  const model = step.model!;
  const base: Omit<LlmRequest, 'parts'> = { model, system: 'You are a terse test endpoint. Follow the instruction exactly.', maxOutputTokens: 64, effort: 'low', signal };
  const t0 = Date.now();
  const say = (r: { text: string; stop: string; usage: Usage; model: string }, extra = '') =>
    `${r.model}: ${extra}${extra ? '; ' : ''}stop ${r.stop}, answered ${quote(r.text)} (${stats(t, r.model || model, r.usage, Date.now() - t0)})`;
  switch (step.check) {
    case 'text':
    case 'agent': {
      const r = await p.call({ ...base, parts: [{ type: 'text', text: 'Reply with the single word: ok' }] });
      return { ok: r.text.trim().length > 0, detail: say(r), usd: costOf(t, model, r.usage) };
    }
    case 'json': {
      const r = await p.call({ ...base, json: true, parts: [{ type: 'text', text: 'Return the JSON object {"ok": true} and nothing else.' }] });
      let parsed = false;
      try {
        parsed = JSON.parse(r.text.trim().replace(/^```(?:json)?|```$/g, '')) !== undefined;
      } catch {
        parsed = false;
      }
      return { ok: parsed, detail: say(r, parsed ? 'valid JSON' : 'NOT valid JSON'), usd: costOf(t, model, r.usage) };
    }
    case 'tools': {
      const r = await p.call({
        ...base,
        maxOutputTokens: 200,
        requireTool: true,
        tools: [{ name: 'record', description: 'Record a value.', parameters: { type: 'object', properties: { value: { type: 'string', description: 'The value' } }, required: ['value'] } }],
        parts: [{ type: 'text', text: 'Call the record tool with value "ok".' }],
      });
      const call = r.toolCalls.find((c) => c.name === 'record');
      const extra = call ? `called record(${truncate(JSON.stringify(call.args), 80)})` : 'did NOT call the tool';
      return { ok: Boolean(call), detail: say(r, extra), usd: costOf(t, model, r.usage) };
    }
    case 'vision': {
      const r = await p.call({ ...base, parts: [{ type: 'image', mime: 'image/png', data: redSquarePng() }, { type: 'text', text: 'What colour is this image? One word.' }] });
      return { ok: r.text.trim().length > 0, detail: say(r, /red/i.test(r.text) ? 'saw red' : 'did not say red'), usd: costOf(t, model, r.usage) };
    }
    case 'search': {
      const r = await p.call({ ...base, maxOutputTokens: 200, webSearch: true, parts: [{ type: 'text', text: 'Search the web: what is the capital of France? One word.' }] });
      return { ok: r.text.trim().length > 0, detail: say(r, `${r.citations.length} source${r.citations.length === 1 ? '' : 's'}`), usd: costOf(t, model, r.usage) + SEARCH_FEE_USD };
    }
    case 'image': {
      const r = await p.generateImage!({ model, prompt: 'A plain red square on a white background.', aspectRatio: '1:1', signal });
      const cost = estimateImageCost(PROVIDER_PRICING[t.provider], r.model || model);
      return { ok: r.data.length > 0, detail: `${r.model || model}: ${r.mime}, ${r.data.length} bytes (${((Date.now() - t0) / 1000).toFixed(1)} s, ~${usd(cost)})`, usd: cost };
    }
    case 'video': {
      const r = await p.analyzeVideo!({ model, url: VIDEO_URL, question: 'What animal is shown? One word.', signal });
      return { ok: r.text.trim().length > 0, detail: say(r), usd: costOf(t, model, r.usage) };
    }
    case 'models': {
      const list = await p.listModels();
      const published = p.degraded?.().includes('model listing') ?? false;
      const sample = list.slice(0, 6).map((m) => m.id).join(', ');
      return {
        ok: list.length > 0 && !published,
        detail: published
          ? `the gateway did not list models; the adapter uses Replit's published list (${list.length} models)`
          : `${list.length} models (${sample}${list.length > 6 ? ', ...' : ''})`,
        usd: 0,
      };
    }
  }
}

/** Runs every planned check of every target, in order, and returns the lines (also passed to onLine as they come). */
export async function runLiveChecks(targets: LiveTarget[], opts: LiveOptions = {}): Promise<{ lines: LiveLine[]; spentUsd: number }> {
  const lines: LiveLine[] = [];
  let spent = 0;
  const emit = (line: LiveLine) => {
    lines.push(line);
    opts.onLine?.(line);
  };
  for (const t of targets) {
    const scrub = scrubFor(t);
    let p: LlmProvider;
    try {
      p = build(t, opts);
    } catch (err) {
      emit({ level: 'fail', target: t, check: 'adapter', detail: `the adapter could not be built: ${describeError(err, scrub)}` });
      continue;
    }
    if (t.source === 'replit' && t.endpoint) emit(await probeGateway(t, scrub, opts.timeoutMs ?? 120_000));
    for (const step of plan(t, p, opts)) {
      if (step.skip) {
        emit({ level: 'skip', target: t, check: step.check, detail: step.skip });
        continue;
      }
      try {
        const r = await runOne(t, p, step, AbortSignal.timeout(opts.timeoutMs ?? 120_000));
        spent += r.usd;
        emit({ level: r.ok ? 'ok' : 'fail', target: t, check: step.check, detail: scrub(r.detail) });
      } catch (err) {
        emit({ level: 'fail', target: t, check: step.check, detail: `${step.model ? `${step.model}: ` : ''}${describeError(err, scrub)}` });
      }
    }
    const dropped = p.degraded?.() ?? [];
    if (dropped.length) emit({ level: 'info', target: t, check: 'adapter', detail: `the gateway did not accept these, so the adapter now works without them: ${dropped.join(', ')}` });
  }
  return { lines, spentUsd: Math.round(spent * 10_000) / 10_000 };
}

export function formatLiveLine(line: LiveLine): string {
  const mark = { ok: '[ ok ]', fail: '[FAIL]', skip: '[ -- ]', info: '[info]' }[line.level];
  const what = line.check === 'adapter' ? 'adapter' : line.check === 'gateway' ? 'gateway' : LABEL[line.check];
  return `${mark} ${sourceLabel(line.target)} · ${what}: ${line.detail}`;
}
