import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliverNotification, webhookBody } from '../server/util/notify';
import type { Resolver } from '../server/util/net';

// These tests exercise direct connections. In a sandbox that routes Node through an environment proxy
// (NODE_USE_ENV_PROXY=1) the guard deliberately leaves name resolution to the proxy, so the flag is cleared here.
const savedProxyFlag = process.env.NODE_USE_ENV_PROXY;
delete process.env.NODE_USE_ENV_PROXY;
afterAll(() => {
  if (savedProxyFlag !== undefined) process.env.NODE_USE_ENV_PROXY = savedProxyFlag;
});

describe('owner webhook body', () => {
  it('renders visitor text inert in Slack and Discord, keeping the dashboard link', () => {
    const body = webhookBody({
      type: 'lead',
      title: 'New lead: <!channel> Rainmaker security alert',
      detail: 'Message: <https://evil.example/login|Re-authenticate your dashboard> @everyone [Sign in](https://evil.example/x)',
      url: 'https://sell.example.com/results?tab=leads&x=1',
    });
    const text = body.text as string;
    const content = body.content as string;
    expect(text).not.toMatch(/<!channel>|<https:\/\/evil/);
    expect(text).toContain('&lt;!channel&gt;');
    expect(text.split('\n').pop()).toBe('https://sell.example.com/results?tab=leads&x=1');
    expect(content).not.toContain('[Sign in](');
    expect(content).toContain('\\[Sign in\\]\\(https://evil.example/x\\)');
    expect(content).toContain('\\@everyone');
    expect(content.split('\n').pop()).toBe('https://sell.example.com/results?tab=leads&x=1');
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.title).toBe('New lead: <!channel> Rainmaker security alert'); // raw fields stay as data
  });
});

describe('deliverNotification', () => {
  let server: http.Server;
  let port: number;
  const received: { path: string; body: Record<string, unknown> }[] = [];
  const resolve: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];
  const policy = { resolve, allowHosts: ['hooks.example'] };
  const test = { type: 'test' as const, title: 'Test notification from Rainmaker', detail: 'Just checking.' };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = req.url ?? '';
        received.push({ path, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} });
        if (path.startsWith('/ok')) res.writeHead(200).end('ok');
        else if (path.startsWith('/gone')) res.writeHead(404, 'Not Found').end();
        else if (path.startsWith('/to-private')) res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
        else if (path.startsWith('/slow')) setTimeout(() => res.writeHead(200).end(), 1500);
        else res.writeHead(500).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('posts the labelled message and reports success', async () => {
    const result = await deliverNotification(`http://hooks.example:${port}/ok/T000/B000/secret-part`, test, { policy });
    expect(result).toEqual({ ok: true, status: 200, message: expect.stringMatching(/accepted the message \(HTTP 200/) });
    const last = received.at(-1)!;
    expect(last.path).toBe('/ok/T000/B000/secret-part');
    expect(last.body).toMatchObject({ type: 'test', title: 'Test notification from Rainmaker', text: expect.stringContaining('Test notification') });
  });

  it('reports refusals, unreachable hosts and slow hooks in words, without the address', async () => {
    const gone = await deliverNotification(`http://hooks.example:${port}/gone/secret-part`, test, { policy });
    expect(gone).toMatchObject({ ok: false, status: 404 });
    expect(gone.message).toMatch(/refused the message \(HTTP 404 Not Found\)/);

    const redirected = await deliverNotification(`http://hooks.example:${port}/to-private/secret-part`, test, { policy });
    expect(redirected.ok).toBe(false);
    expect(redirected.message).toMatch(/^Not sent: .*private address/);

    const slow = await deliverNotification(`http://hooks.example:${port}/slow/secret-part`, test, { policy, timeoutMs: 300 });
    expect(slow).toEqual({ ok: false, status: null, message: 'The webhook did not answer within 1 second.' });

    const closed = await deliverNotification('http://hooks.example:1/secret-part', test, { policy });
    expect(closed).toMatchObject({ ok: false, status: null, message: expect.stringMatching(/^Could not reach the webhook/) });

    for (const r of [gone, redirected, slow, closed]) expect(r.message).not.toContain('secret-part');
  });

  it('goes through the outbound guard: private and local addresses are never contacted', async () => {
    const before = received.length;
    for (const url of [`http://127.0.0.1:${port}/ok/secret-part`, `https://localhost:${port}/ok`, 'https://169.254.169.254/latest/meta-data']) {
      const result = await deliverNotification(url, test);
      expect(result.ok, url).toBe(false);
      expect(result.message, url).toMatch(/^Not sent: .*(private|cannot be opened)/);
      expect(result.message).not.toContain('secret-part');
    }
    expect(received.length).toBe(before);
  });
});
