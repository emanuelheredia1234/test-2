import type { Lead } from '../../shared/types';
import type { MarketingService } from '../deps';
import { badRequest } from '../util/errors';
import { notifyOwner } from '../util/notify';
import { truncate } from '../util/misc';
import { dashboardResultsUrl, requireCampaign, type MarketingContext } from './context';
import { oneLine, stripControl } from './visitor';

const MAX_AMOUNT = 1e9;
const MAX_NOTE = 2000;

export function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/**
 * Deal value of a lead after a sale: the sale amount replaces an estimate; a further sale to a customer who already
 * bought adds up. Undefined = leave the value as it is.
 */
export function wonValue(lead: Pick<Lead, 'status' | 'value'>, amount: number | null): number | undefined {
  if (amount === null) return undefined;
  if (lead.status === 'won' && lead.value !== null) return Math.round((lead.value + amount) * 100) / 100;
  return amount;
}

type ConversionService = Pick<MarketingService, 'recordConversion'>;

export function createConversionService(ctx: MarketingContext): ConversionService {
  const { repos, bus, settings } = ctx;

  return {
    async recordConversion(input) {
      const campaign = await requireCampaign(ctx, input.campaignId);
      const rawAmount = input.amount ?? null;
      if (rawAmount !== null && (typeof rawAmount !== 'number' || !Number.isFinite(rawAmount) || rawAmount < 0 || rawAmount > MAX_AMOUNT)) {
        throw badRequest('The amount must be a number between 0 and 1,000,000,000');
      }
      const amount = rawAmount === null ? null : Math.round(rawAmount * 100) / 100;
      const currency = (input.currency ?? 'USD').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Use a 3-letter currency code such as USD');
      const lead = input.leadId ? await repos.leads.get(input.leadId) : null;
      if (input.leadId && (!lead || lead.campaignId !== campaign.id)) throw badRequest('That lead does not belong to this campaign');
      const source = oneLine(input.source ?? '').toLowerCase().slice(0, 40) || 'manual';

      const conversion = await repos.conversions.add({
        campaignId: campaign.id,
        leadId: lead?.id ?? null,
        amount,
        currency,
        source,
        note: truncate(stripControl(input.note ?? '').trim(), MAX_NOTE),
      });
      if (lead) await repos.leads.update(lead.id, { status: 'won', value: wonValue(lead, amount) });

      const what = amount !== null ? `New sale: ${formatMoney(amount, currency)}` : 'New conversion';
      const who = lead ? truncate(lead.name || lead.email || lead.phone, 80) : '';
      await bus.emit({
        type: 'conversion',
        level: 'success',
        campaignId: campaign.id,
        title: `${what}${who ? ` from ${who}` : ''} (${source})`,
        data: { conversion },
      });
      void notifyOwner(settings, {
        type: 'sale',
        title: `${what} for ${campaign.name}`,
        detail: [
          lead && `Customer: ${[lead.name, lead.email && `<${lead.email}>`, lead.phone].filter(Boolean).join(' ')}`,
          `Recorded by: ${source}`,
          conversion.note && `Note: ${truncate(conversion.note.replace(/\s+/g, ' '), 500)}`,
        ]
          .filter(Boolean)
          .join('\n'),
        url: dashboardResultsUrl(ctx),
        data: { conversionId: conversion.id, campaignId: campaign.id, leadId: conversion.leadId, amount, currency, source },
      });
      return conversion;
    },
  };
}
