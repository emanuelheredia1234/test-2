import type { JsonSchema } from '../llm/types';

/**
 * Validates tool arguments from the model against a tool's portable JSON schema (type, enum, items, properties,
 * required). Models often send numbers as strings, booleans as "true", single values where a list is expected or
 * explicit nulls for optional fields; those are coerced instead of rejected so a step is not wasted on formatting.
 * Unknown properties are dropped.
 */

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: string[] };

interface PropSchema {
  type?: string;
  enum?: unknown[];
  items?: PropSchema;
  properties?: Record<string, PropSchema>;
  required?: string[];
}

export function validateArgs(schema: JsonSchema, args: unknown): ValidationResult {
  const errors: string[] = [];
  let input: unknown = args;
  if (typeof input === 'string') input = parseJson(input);
  if (input === undefined || input === null) input = {};
  const value = checkObject(schema as PropSchema, input, '', errors);
  return errors.length > 0 || value === undefined ? { ok: false, errors } : { ok: true, value: value as Record<string, unknown> };
}

function checkObject(schema: PropSchema, input: unknown, path: string, errors: string[]): Record<string, unknown> | undefined {
  if (!isRecord(input)) {
    errors.push(`${label(path)} must be an object`);
    return undefined;
  }
  const out: Record<string, unknown> = {};
  const props = schema.properties ?? {};
  for (const [key, prop] of Object.entries(props)) {
    const raw = input[key];
    if (raw === undefined || raw === null) continue;
    const coerced = checkValue(prop, raw, join(path, key), errors);
    if (coerced !== undefined) out[key] = coerced;
  }
  for (const key of schema.required ?? []) {
    if (out[key] !== undefined) continue;
    const name = label(join(path, key));
    if (!errors.some((e) => e.startsWith(name))) errors.push(`${name} is required`);
  }
  return out;
}

function checkValue(schema: PropSchema, raw: unknown, path: string, errors: string[]): unknown {
  let value: unknown;
  switch (schema.type) {
    case 'string':
      value = toStringValue(raw);
      break;
    case 'number':
    case 'integer':
      value = toNumber(raw);
      if (value === undefined) break;
      if (schema.type === 'integer' && !Number.isInteger(value)) {
        errors.push(`${label(path)} must be a whole number (got ${String(raw)})`);
        return undefined;
      }
      break;
    case 'boolean':
      value = toBoolean(raw);
      break;
    case 'array':
      return checkArray(schema, raw, path, errors);
    case 'object':
      return checkObject(schema, typeof raw === 'string' ? parseJson(raw) : raw, path, errors);
    default:
      value = raw;
  }
  if (value === undefined) {
    errors.push(`${label(path)} must be ${article(schema.type ?? 'value')} (got ${describe(raw)})`);
    return undefined;
  }
  if (schema.enum && schema.enum.length > 0) {
    const match = schema.enum.find((e) => e === value || (typeof e === 'string' && typeof value === 'string' && e.toLowerCase() === value.trim().toLowerCase()));
    if (match === undefined) {
      errors.push(`${label(path)} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')} (got ${describe(raw)})`);
      return undefined;
    }
    return match;
  }
  return value;
}

function checkArray(schema: PropSchema, raw: unknown, path: string, errors: string[]): unknown[] | undefined {
  let list: unknown = raw;
  if (typeof list === 'string') {
    const parsed = parseJson(list);
    list = Array.isArray(parsed) ? parsed : [list];
  }
  if (!Array.isArray(list)) list = [list];
  const out: unknown[] = [];
  (list as unknown[]).forEach((item, i) => {
    if (item === undefined || item === null) return;
    const v = schema.items ? checkValue(schema.items, item, `${path}[${i}]`, errors) : item;
    if (v !== undefined) out.push(v);
  });
  return out;
}

function toStringValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return String(raw);
  return undefined;
}

function toNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string') {
    const t = raw.trim().replace(/^\$/, '');
    if (t !== '' && /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return Number(t);
  }
  return undefined;
}

function toBoolean(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase();
    if (t === 'true' || t === 'yes' || t === '1') return true;
    if (t === 'false' || t === 'no' || t === '0') return false;
  }
  if (raw === 1) return true;
  if (raw === 0) return false;
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const join = (path: string, key: string) => (path ? `${path}.${key}` : key);
const label = (path: string) => (path ? `"${path}"` : 'the arguments');
const article = (type: string) => (type === 'integer' ? 'a whole number' : /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`);

function describe(raw: unknown): string {
  if (raw === null) return 'null';
  if (Array.isArray(raw)) return 'a list';
  if (typeof raw === 'string') return JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}…` : raw);
  if (typeof raw === 'object') return 'an object';
  return String(raw);
}
