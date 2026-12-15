import type { Request } from 'express';
import { z, type ZodType } from 'zod';
import { badRequest, notFound } from '../util/errors';
import { normalizeUrl } from '../util/net';

/** Human-readable summary of a zod failure ("name: Too small; priority: Expected number"). */
export function describeZodError(error: z.ZodError): string {
  const parts = error.issues.slice(0, 5).map((issue) => {
    const where = issue.path.map(String).join('.');
    return where ? `${where}: ${issue.message}` : issue.message;
  });
  return parts.join('; ') || 'Invalid request';
}

/** Validate a request body (unknown keys are stripped by zod objects). Throws 400 `invalid`. */
export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw badRequest(describeZodError(result.error));
  return result.data;
}

/** First value of a query parameter, trimmed; undefined when absent or empty. */
export function queryString(req: Request, name: string, max = 500): string | undefined {
  const raw = (req.query as Record<string, unknown>)[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, max);
}

export function queryInt(req: Request, name: string, opts: { min: number; max: number }): number | undefined {
  const raw = queryString(req, name, 30);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw badRequest(`${name} must be a whole number`);
  return Math.min(opts.max, Math.max(opts.min, n));
}

/** Comma-separated list restricted to `allowed`. */
export function queryList<T extends string>(req: Request, name: string, allowed: readonly T[]): T[] | undefined {
  const raw = queryString(req, name, 500);
  if (raw === undefined) return undefined;
  const values = raw.split(',').map((v) => v.trim()).filter(Boolean);
  for (const v of values) {
    if (!allowed.includes(v as T)) throw badRequest(`${name}: unknown value "${v.slice(0, 40)}"`);
  }
  return values as T[];
}

export function queryEnum<T extends string>(req: Request, name: string, allowed: readonly T[]): T | undefined {
  const raw = queryString(req, name, 60);
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw as T)) throw badRequest(`${name}: unknown value "${raw.slice(0, 40)}"`);
  return raw as T;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A route id parameter. Malformed ids cannot exist, so they answer 404 like unknown ones. */
export function idParam(req: Request, name = 'id'): string {
  const value = (req.params as Record<string, string | undefined>)[name];
  if (!value || !ID_RE.test(value)) throw notFound();
  return value;
}

// ───────────────────────────────────────────────────────────── shared field schemas

/** Optional web address: '' and null clear it; anything else must be an http(s) URL (scheme optional). */
export const optionalWebUrl = z
  .union([z.string().max(2000), z.null()])
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return undefined;
    if (value === null || value.trim() === '') return null;
    const url = normalizeUrl(value);
    if (!url) {
      ctx.addIssue({ code: 'custom', message: 'Not a valid web address (http or https)' });
      return z.NEVER;
    }
    return url;
  });

export const idString = z.string().regex(ID_RE, 'Not a valid id');

/** String restricted to a runtime list of values (the shared/types constant arrays). */
export function oneOf<T extends string>(values: readonly T[]): ZodType<T> {
  return z
    .string()
    .refine((v) => values.includes(v as T), { message: `Expected one of: ${values.join(', ')}` })
    .transform((v) => v as T);
}

/** ISO date-time string or null. */
export const isoDateOrNull = z
  .union([z.string().max(40), z.null()])
  .transform((value, ctx) => {
    if (value === null || value.trim() === '') return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      ctx.addIssue({ code: 'custom', message: 'Not a valid date' });
      return z.NEVER;
    }
    return d.toISOString();
  });
