import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config';

/**
 * Encryption at rest for API keys, account passwords and the browser's login state (AES-256-GCM),
 * plus an HMAC used for session cookies and anonymous visitor hashes.
 *
 * Master key, in order of preference:
 *   1. APP_SECRET (environment secret)              → source "env"      (recommended)
 *   2. derived from DATABASE_URL                    → source "derived"  (zero-config on Replit; a database dump alone
 *                                                      cannot decrypt, but rotating the database password loses the secrets)
 *   3. random key file <DATA_DIR>/secret.key        → source "file"     (local development)
 */
export interface CryptoBox {
  readonly source: 'env' | 'derived' | 'file';
  /** Returns "v1:<iv>:<tag>:<ciphertext>" (base64url parts). */
  encrypt(plain: string | Buffer): string;
  /** Throws DecryptError when the payload is malformed or was encrypted with another key. */
  decrypt(payload: string): Buffer;
  decryptString(payload: string): string;
  /** base64url HMAC-SHA256 of `data`, optionally namespaced. */
  hmac(data: string, namespace?: string): string;
  /** Constant-time comparison of two strings. */
  safeEqual(a: string, b: string): boolean;
}

export class DecryptError extends Error {
  constructor(message = 'Could not decrypt: the encryption key changed or the data is corrupted') {
    super(message);
    this.name = 'DecryptError';
  }
}

function deriveKey(material: Buffer | string, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', material, Buffer.from('rainmaker-salt-v1'), Buffer.from(info), 32));
}

function loadKeyMaterial(config: Pick<Config, 'appSecret' | 'databaseUrl' | 'dataDir'>): {
  material: Buffer;
  source: CryptoBox['source'];
} {
  if (config.appSecret) return { material: Buffer.from(config.appSecret, 'utf8'), source: 'env' };
  if (config.databaseUrl) return { material: Buffer.from(`db:${config.databaseUrl}`, 'utf8'), source: 'derived' };
  const file = path.join(config.dataDir, 'secret.key');
  if (existsSync(file)) {
    const hex = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) return { material: Buffer.from(hex, 'hex'), source: 'file' };
  }
  const fresh = randomBytes(32);
  writeFileSync(file, fresh.toString('hex'), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort on filesystems without modes */
  }
  return { material: fresh, source: 'file' };
}

export function createCryptoBox(config: Pick<Config, 'appSecret' | 'databaseUrl' | 'dataDir'>): CryptoBox {
  const { material, source } = loadKeyMaterial(config);
  const encKey = deriveKey(material, 'encrypt');
  const macKey = deriveKey(material, 'mac');

  const decrypt = (payload: string): Buffer => {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new DecryptError('Malformed encrypted value');
    try {
      const iv = Buffer.from(parts[1]!, 'base64url');
      const tag = Buffer.from(parts[2]!, 'base64url');
      const data = Buffer.from(parts[3]!, 'base64url');
      // Only full 16-byte tags: a truncated tag would make forging a ciphertext far easier.
      const decipher = createDecipheriv('aes-256-gcm', encKey, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]);
    } catch {
      throw new DecryptError();
    }
  };

  return {
    source,
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encKey, iv);
      const data = Buffer.concat([cipher.update(typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${data.toString('base64url')}`;
    },
    decrypt,
    decryptString: (payload) => decrypt(payload).toString('utf8'),
    hmac(data, namespace = '') {
      return createHmac('sha256', macKey).update(`${namespace}\n${data}`).digest('base64url');
    },
    safeEqual(a, b) {
      const ba = Buffer.from(a);
      const bb = Buffer.from(b);
      return ba.length === bb.length && timingSafeEqual(ba, bb);
    },
  };
}
