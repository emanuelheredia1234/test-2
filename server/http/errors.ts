import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { ApiError } from '../../shared/api';
import { PROVIDER_LABELS } from '../llm/providers';
import { LlmError } from '../llm/types';
import { BudgetExceededError, HttpError, NoProviderError } from '../util/errors';
import type { Logger } from '../util/log';
import { UnsafeUrlError } from '../util/net';
import { PLAIN_PAGE_CSP, plainPage } from './html';
import { describeZodError } from './validate';

export interface MappedError {
  status: number;
  body: ApiError;
  /** Unexpected failures are logged with their stack; expected ones are not. */
  unexpected: boolean;
}

function llmMessage(err: LlmError): string {
  const name = PROVIDER_LABELS[err.provider] ?? err.provider;
  switch (err.kind) {
    case 'auth':
      return `${name}: the provider rejected this key. Check that it was copied completely and that the account has API access and billing enabled.`;
    case 'rate_limit':
      return `${name} is rate-limiting requests right now. Wait a minute and try again.`;
    case 'overloaded':
      return `${name} is temporarily unavailable. Try again shortly.`;
    case 'network':
      return `Could not reach ${name}: ${err.message}`;
    default:
      return `${name}: ${err.message}`;
  }
}

/** body-parser / http-errors style errors carry a 4xx `status` and `expose: true`. */
function clientError(err: unknown): { status: number; type?: string; message: string } | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { status?: unknown; statusCode?: unknown; expose?: unknown; type?: unknown; message?: unknown };
  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : null;
  if (status === null || status < 400 || status >= 500 || e.expose !== true) return null;
  return { status, type: typeof e.type === 'string' ? e.type : undefined, message: typeof e.message === 'string' ? e.message : 'Bad request' };
}

export function mapError(err: unknown): MappedError {
  const expected = (status: number, code: string, error: string): MappedError => ({ status, body: { error, code }, unexpected: false });
  if (err instanceof HttpError) return expected(err.status, err.code, err.message);
  if (err instanceof z.ZodError) return expected(400, 'invalid', describeZodError(err));
  if (err instanceof LlmError) return expected(400, err.kind === 'auth' ? 'provider_auth' : 'provider_error', llmMessage(err));
  if (err instanceof NoProviderError) return expected(400, 'no_provider', err.message);
  if (err instanceof BudgetExceededError) return expected(400, 'budget', err.message);
  if (err instanceof UnsafeUrlError) return expected(400, 'invalid', err.message);
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return expected(413, 'too_large', 'A file is larger than the 25 MB limit');
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return expected(400, 'invalid', 'Upload at most 10 files at once, in the form field "files"');
    }
    return expected(400, 'invalid', `Upload rejected: ${err.message}`);
  }
  const client = clientError(err);
  if (client) {
    if (client.type === 'entity.too.large') return expected(413, 'too_large', 'The request body is too large');
    if (client.type === 'entity.parse.failed') return expected(400, 'invalid', 'The request body is not valid JSON');
    return expected(client.status, 'invalid', client.message);
  }
  return { status: 500, body: { error: 'Something went wrong on the server', code: 'internal' }, unexpected: true };
}

/** Public HTML routes answer errors with a small page; everything else gets ApiError JSON. */
function wantsHtml(req: Request): boolean {
  if (req.path.startsWith('/api/') || req.path.startsWith('/hook/') || req.is('application/json')) return false;
  return /^\/(p|r|f)\//.test(req.path) || req.accepts(['json', 'html']) === 'html';
}

function sendError(req: Request, res: Parameters<RequestHandler>[1], mapped: MappedError): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (mapped.status === 429 && !res.getHeader('Retry-After')) res.setHeader('Retry-After', '60');
  if (wantsHtml(req)) {
    const title = mapped.status === 404 ? 'Page not found' : mapped.status === 429 ? 'Too many requests' : 'Something went wrong';
    res
      .status(mapped.status)
      .set({ 'Content-Security-Policy': PLAIN_PAGE_CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
      .type('html')
      .send(plainPage(title, [mapped.body.error]));
    return;
  }
  res.status(mapped.status).json(mapped.body);
}

export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    const mapped = mapError(err);
    if (mapped.unexpected) log.error(`${req.method} ${req.path} failed`, err);
    sendError(req, res, mapped);
  };
}

export const notFoundHandler: RequestHandler = (req, res) => {
  sendError(req, res, { status: 404, body: { error: 'Not found', code: 'not_found' }, unexpected: false });
};
