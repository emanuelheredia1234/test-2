import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertPublicUrl, isPrivateAddress, safeFetch, UnsafeUrlError, type Resolver } from '../server/util/net';

// These tests exercise direct connections. In a sandbox that routes Node through an environment proxy
// (NODE_USE_ENV_PROXY=1) the guard deliberately leaves name resolution to the proxy, so the flag is cleared here.
const savedProxyFlag = process.env.NODE_USE_ENV_PROXY;
delete process.env.NODE_USE_ENV_PROXY;
afterAll(() => {
  if (savedProxyFlag !== undefined) process.env.NODE_USE_ENV_PROXY = savedProxyFlag;
});

/** A loopback server that counts requests and serves a few fixed routes. */
let server: http.Server;
let port = 0;
let hits = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/to-mapped') {
      res.writeHead(302, { location: `http://[::ffff:127.0.0.1]:${port}/secret` }).end();
    } else if (req.url === '/to-mapped-hex') {
      res.writeHead(302, { location: `http://[0:0:0:0:0:ffff:7f00:1]:${port}/secret` }).end();
    } else if (req.url === '/gzip') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end(zlib.gzipSync('compressed hello'));
    } else if (req.url === '/echo' && req.method === 'POST') {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ body, type: req.headers['content-type'] })));
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('loopback secret');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('isPrivateAddress', () => {
  it('recognises IPv4 embedded in IPv6 in every notation', () => {
    for (const a of [
      '::ffff:127.0.0.1',
      '::ffff:7f00:1', // what new URL() turns [::ffff:127.0.0.1] into
      '0:0:0:0:0:ffff:7f00:1',
      '::ffff:a9fe:a9fe', // 169.254.169.254
      '::ffff:a00:1', // 10.0.0.1
      '::7f00:1', // IPv4-compatible
      '::ffff:0:7f00:1', // IPv4-translated
      '64:ff9b::a9fe:a9fe', // NAT64
      '2002:7f00:1::', // 6to4
      '::',
      '::1',
      'fe80::1%eth0',
      'fd00::1',
      'ff02::1',
      'not-an-ip',
    ]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ['8.8.8.8', '2606:4700:4700::1111', '::ffff:808:808', '64:ff9b::808:808', '2002:808:808::']) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });
  it('refuses IPv4-mapped literals as the URL parser spells them', async () => {
    for (const u of ['http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/latest/', 'http://[0:0:0:0:0:ffff:7f00:1]/', 'http://[64:ff9b::a9fe:a9fe]/']) {
      await expect(assertPublicUrl(u), u).rejects.toThrow(UnsafeUrlError);
    }
  });
});

describe('safeFetch', () => {
  it('refuses a redirect hop to an IPv4-mapped loopback address', async () => {
    for (const path of ['/to-mapped', '/to-mapped-hex']) {
      const before = hits;
      await expect(safeFetch(`http://127.0.0.1:${port}${path}`, { policy: { allowHosts: ['127.0.0.1'] } })).rejects.toThrow(UnsafeUrlError);
      expect(hits - before).toBe(1); // only the allowed first hop reached the server
    }
  });

  it('connects to the address it checked, so a rebinding host name cannot reach a private address', async () => {
    let calls = 0;
    // First answer public (the check), every later answer loopback (what a TTL-0 rebinding name does).
    const resolve: Resolver = async () => (calls++ === 0 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    const before = hits;
    await expect(safeFetch(`http://rebind.example:${port}/secret`, { policy: { resolve } })).rejects.toThrow(UnsafeUrlError);
    expect(hits).toBe(before);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('refuses when the name only resolves at connect time and then to a private address', async () => {
    let calls = 0;
    const resolve: Resolver = async () => {
      if (calls++ === 0) throw Object.assign(new Error('SERVFAIL'), { code: 'EAI_AGAIN' });
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const before = hits;
    await expect(safeFetch(`http://flaky.example:${port}/secret`, { policy: { resolve } })).rejects.toThrow(UnsafeUrlError);
    expect(hits).toBe(before);
  });

  it('uses the checked address for allowed hosts and behaves like fetch', async () => {
    const resolve: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const policy = { resolve, allowHosts: ['own.example'] };
    const res = await safeFetch(`http://own.example:${port}/hello`, { policy });
    expect(res.status).toBe(200);
    expect(res.url).toBe(`http://own.example:${port}/hello`);
    expect(await res.text()).toBe('loopback secret');
    const gz = await safeFetch(`http://own.example:${port}/gzip`, { policy });
    expect(await gz.text()).toBe('compressed hello');
    const post = await safeFetch(`http://own.example:${port}/echo`, {
      policy,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(await post.json()).toEqual({ body: '{"a":1}', type: 'application/json' });
    await expect(safeFetch(`http://127.0.0.1:1/`, { policy: { allowHosts: ['127.0.0.1'] } })).rejects.toThrow('fetch failed');
  });
});
