import type { Lead } from '../../shared/types';

/**
 * One CSV cell. Values that a spreadsheet would treat as a formula are prefixed with a quote
 * (CSV injection: lead fields come from anonymous visitors).
 */
function cell(value: unknown): string {
  let text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const COLUMNS: [string, (lead: Lead) => unknown][] = [
  ['created_at', (l) => l.createdAt],
  ['name', (l) => l.name],
  ['email', (l) => l.email],
  ['phone', (l) => l.phone],
  ['message', (l) => l.message],
  ['status', (l) => l.status],
  ['value', (l) => (l.value === null ? '' : String(l.value))],
  ['source', (l) => l.source],
  ['notes', (l) => l.notes],
  ['campaign_id', (l) => l.campaignId],
  ['lead_id', (l) => l.id],
  ['extra_fields', (l) => (Object.keys(l.data).length ? l.data : '')],
];

/** UTF-8 CSV with a BOM so spreadsheet apps detect the encoding. */
export function leadsCsv(leads: Lead[]): string {
  const lines = [COLUMNS.map(([name]) => name).join(',')];
  for (const lead of leads) lines.push(COLUMNS.map(([, get]) => cell(get(lead))).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}
