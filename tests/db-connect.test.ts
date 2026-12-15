import { describe, expect, it } from 'vitest';
import { isLocalDatabaseHost, isPrivateDatabaseHost, postgresOptions, withPostgresTlsFallback, type PostgresConnectOptions } from '../server/db';

const noTls = () => new Error('The server does not support SSL connections');

describe('PostgreSQL connection options', () => {
  it('treats this machine and unix sockets as local', () => {
    expect(isLocalDatabaseHost('postgresql://u:p@localhost:5432/db')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://u:p@127.0.0.1/db')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://u:p@[::1]/db')).toBe(true);
    expect(isLocalDatabaseHost('postgresql:///db?host=/var/run/postgresql')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://u:p@db.example.com/db')).toBe(false);
    expect(isLocalDatabaseHost('not a url')).toBe(false);
  });

  it('recognises hosts that can only be on a private network', () => {
    for (const host of ['helium', 'db', 'postgres.internal', 'pg.svc.cluster.local', '10.0.0.5', '172.20.1.1', '192.168.1.9', '169.254.10.10', '100.64.0.1', '[fd12:3456::1]', '[fe80::1]']) {
      expect(isPrivateDatabaseHost(`postgresql://u:p@${host}/db`), host).toBe(true);
    }
    for (const host of ['db.example.com', 'ep-cool-name.us-east-2.aws.neon.tech', '8.8.8.8', '172.32.0.1', '100.128.0.1', '[2606:4700::1111]']) {
      expect(isPrivateDatabaseHost(`postgresql://u:p@${host}/db`), host).toBe(false);
    }
    expect(isPrivateDatabaseHost('not a url')).toBe(false);
  });

  it('asks for verified TLS unless the server is local or the URL says otherwise', () => {
    expect(postgresOptions('postgresql://u:p@db.example.com/db')).toEqual({ connectionString: 'postgresql://u:p@db.example.com/db', ssl: { rejectUnauthorized: true } });
    expect(postgresOptions('postgresql://u:p@helium/db').ssl).toEqual({ rejectUnauthorized: true });
    expect(postgresOptions('postgresql://u:p@127.0.0.1/db').ssl).toBeUndefined();
    expect(postgresOptions('postgresql://u:p@db.example.com/db?sslmode=no-verify').ssl).toBeUndefined();
    expect(postgresOptions('postgresql://u:p@helium/db?sslmode=disable').ssl).toBeUndefined();
  });
});

describe('withPostgresTlsFallback', () => {
  it('connects with TLS when the server offers it', async () => {
    const seen: PostgresConnectOptions[] = [];
    const out = await withPostgresTlsFallback('postgresql://u:p@db.example.com/db', async (o) => (seen.push(o), 'ok'));
    expect(out).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('retries without TLS for a private-network server that offers none, and says so', async () => {
    const seen: PostgresConnectOptions[] = [];
    const warnings: string[] = [];
    const out = await withPostgresTlsFallback(
      'postgresql://u:p@helium/db',
      async (o) => {
        seen.push(o);
        if (o.ssl) throw noTls();
        return 'plain';
      },
      (m) => warnings.push(m),
    );
    expect(out).toBe('plain');
    expect(seen.map((o) => o.ssl)).toEqual([{ rejectUnauthorized: true }, false]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('u:p');
  });

  it('never downgrades a server on a public address', async () => {
    let calls = 0;
    await expect(
      withPostgresTlsFallback('postgresql://u:p@db.example.com/db', async () => {
        calls += 1;
        throw noTls();
      }),
    ).rejects.toThrow(/does not support SSL/);
    expect(calls).toBe(1);
  });

  it('does not retry on other failures (wrong password, bad certificate)', async () => {
    let calls = 0;
    await expect(
      withPostgresTlsFallback('postgresql://u:p@helium/db', async () => {
        calls += 1;
        throw new Error('self-signed certificate');
      }),
    ).rejects.toThrow(/self-signed/);
    expect(calls).toBe(1);
  });
});
