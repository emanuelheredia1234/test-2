/**
 * Reads how long a provider asked us to wait before retrying, in milliseconds, from the response headers of a
 * failed request: `retry-after-ms` (OpenAI), then `retry-after` in seconds or as an HTTP date. Undefined when
 * there is no usable value.
 */
export function retryAfterFromHeaders(headers: unknown, now = Date.now()): number | undefined {
  const get = (name: string): string | null => {
    if (!headers || typeof headers !== 'object') return null;
    const h = headers as { get?: unknown } & Record<string, unknown>;
    if (typeof h.get === 'function') {
      const value: unknown = (h.get as (n: string) => unknown).call(headers, name);
      return typeof value === 'string' ? value : null;
    }
    const value = h[name];
    return typeof value === 'string' ? value : null;
  };
  const ms = Number(get('retry-after-ms'));
  if (get('retry-after-ms') !== null && Number.isFinite(ms) && ms > 0) return Math.ceil(ms);
  const raw = get('retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return seconds > 0 ? Math.ceil(seconds * 1000) : undefined;
  }
  const at = Date.parse(raw);
  return Number.isFinite(at) && at > now ? at - now : undefined;
}

/** Parses a protobuf Duration string such as "40s" or "1.5s" (Google RetryInfo.retryDelay) into milliseconds. */
export function durationToMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!m) return undefined;
  const ms = Math.ceil(Number(m[1]) * 1000);
  return ms > 0 ? ms : undefined;
}
