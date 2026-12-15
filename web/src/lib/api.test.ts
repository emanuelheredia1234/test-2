import { describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE } from '../../../shared/api';
import { ApiError, buildQuery, createApi, errorMessage } from './api';

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function headersOf(call: Call): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

describe('buildQuery', () => {
  it('skips empty values and comma-joins arrays', () => {
    expect(buildQuery()).toBe('');
    expect(buildQuery({ a: undefined, b: null, c: '' })).toBe('');
    expect(buildQuery({ limit: 5, status: ['open', 'done'], all: false })).toBe('?limit=5&status=open%2Cdone&all=false');
    expect(buildQuery({ status: [] })).toBe('');
  });
});

describe('createApi', () => {
  it('sends the CSRF header on every non-GET request, and JSON bodies', async () => {
    const f = fakeFetch(() => json(200, { ok: true }));
    const api = createApi({ fetch: f.fetch });
    await api.state();
    await api.agent.enable();
    await api.settings.patch({ dailyBudgetUsd: 3, learning: { enabled: false } });
    await api.leads.remove('lead 1');
    const [get, post, patch, del] = f.calls;
    expect(headersOf(get)[CSRF_HEADER]).toBeUndefined();
    expect(headersOf(post)[CSRF_HEADER]).toBe(CSRF_VALUE);
    expect(headersOf(patch)[CSRF_HEADER]).toBe(CSRF_VALUE);
    expect(headersOf(patch)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(patch.init.body))).toEqual({ dailyBudgetUsd: 3, learning: { enabled: false } });
    expect(del.init.method).toBe('DELETE');
    expect(del.url).toBe('/api/leads/lead%201');
    expect(get.init.credentials).toBe('same-origin');
  });

  it('builds query strings and base URLs', async () => {
    const f = fakeFetch(() => json(200, []));
    const api = createApi({ fetch: f.fetch, baseUrl: 'http://h' });
    await api.events.list({ afterId: 7, limit: 200 });
    expect(f.calls[0].url).toBe('http://h/api/events?afterId=7&limit=200');
    expect(api.events.streamUrl()).toBe('http://h/api/events/stream');
    expect(api.leads.exportUrl('cmp 1')).toBe('http://h/api/leads/export.csv?campaignId=cmp+1');
  });

  it('turns error bodies into ApiError with the server message and code', async () => {
    const api = createApi({ fetch: fakeFetch(() => json(409, { error: 'Already handled.', code: 'conflict' })).fetch });
    const err = await api.help.dismiss('h1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: 'conflict', message: 'Already handled.' });
    expect(errorMessage(err)).toBe('Already handled.');
  });

  it('gives a friendly message when the error has no JSON body', async () => {
    const api = createApi({ fetch: fakeFetch(() => new Response('<html>busy</html>', { status: 429 })).fetch });
    await expect(api.state()).rejects.toMatchObject({ status: 429, code: 'http', message: expect.stringMatching(/Too many/) });
  });

  it('reports a network failure as status 0', async () => {
    const api = createApi({
      fetch: fakeFetch(() => {
        throw new TypeError('Failed to fetch');
      }).fetch,
    });
    await expect(api.state()).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('rethrows aborts untouched', async () => {
    const controller = new AbortController();
    const api = createApi({
      fetch: fakeFetch(() => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      }).fetch,
    });
    const err = await api.state(controller.signal).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ApiError);
    expect(errorMessage(err)).toBe('Cancelled.');
  });

  it('signals "session gone" on 401 from protected routes only', async () => {
    const onUnauthorized = vi.fn();
    const api = createApi({ fetch: fakeFetch(() => json(401, { error: 'Sign in.', code: 'unauthorized' })).fetch, onUnauthorized });
    await expect(api.state()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    // A wrong password is a 401 too, but it must not bounce the owner to the sign-in screen again.
    await expect(api.auth.login({ password: 'nope' })).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('rejects unreadable success bodies and accepts empty ones', async () => {
    const bad = createApi({ fetch: fakeFetch(() => new Response('not json', { status: 200 })).fetch });
    await expect(bad.state()).rejects.toMatchObject({ code: 'bad_response' });
    const empty = createApi({ fetch: fakeFetch(() => new Response(null, { status: 204 })).fetch });
    await expect(empty.agent.wake()).resolves.toBeNull();
  });

  it('uploads files as multipart without forcing a JSON content type', async () => {
    const f = fakeFetch(() => json(200, []));
    const api = createApi({ fetch: f.fetch });
    await api.campaigns.uploadFiles('c1', [new File(['hello'], 'notes.txt', { type: 'text/plain' })]);
    const call = f.calls[0];
    expect(call.init.body).toBeInstanceOf(FormData);
    expect(headersOf(call)['Content-Type']).toBeUndefined();
    expect((call.init.body as FormData).get('files')).toBeInstanceOf(File);
  });
});
