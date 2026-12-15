import { ChevronDown, Eye, EyeOff, PlugZap } from 'lucide-react';
import { useState } from 'react';
import type { Campaign } from '../../../../shared/types';
import { CopyButton } from '../ui/CopyButton';
import { pixelSnippet, webhookUrl } from './resultsLogic';

function CodeLine({ text, copyText, label }: { text: string; copyText: string; label: string }) {
  return (
    <div className="flex items-start gap-1 rounded-control border border-line bg-surface-2 py-1 pl-3 pr-1">
      <code className="min-w-0 flex-1 break-all py-1.5 font-mono text-[0.8125rem] leading-snug text-ink">{text}</code>
      <CopyButton text={copyText} label={label} />
    </div>
  );
}

/**
 * How to count sales automatically: the conversion webhook (for a shop, Stripe or Zapier) and the thank-you
 * page pixel. The webhook key stays masked until the owner asks to see it; copying always copies the real URL.
 */
export function ConnectCheckout({ campaign, publicBaseUrl }: { campaign: Campaign; publicBaseUrl: string }) {
  const [reveal, setReveal] = useState(false);
  const fullUrl = webhookUrl(publicBaseUrl, campaign, true);
  return (
    <details className="group rounded-card border border-line bg-surface shadow-card">
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-3 sm:px-5 [&::-webkit-details-marker]:hidden">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
          <PlugZap className="size-[1.1rem]" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold text-ink">Count sales automatically</span>
          <span className="block text-sm text-ink-3">Connect your shop or checkout so every sale shows up here</span>
        </span>
        <ChevronDown className="size-5 shrink-0 text-ink-3 transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <div className="flex flex-col gap-5 border-t border-line px-4 pb-5 pt-4 sm:px-5">
        <section className="flex flex-col gap-2" aria-labelledby="hook-title">
          <h3 id="hook-title" className="text-sm font-semibold text-ink">
            1. Webhook for your shop, Stripe or Zapier
          </h3>
          <p className="text-sm text-ink-2">
            Have your checkout send a POST request to this address after each payment. Optional fields (JSON or form):{' '}
            <code className="font-mono text-[0.8125rem]">amount</code>, <code className="font-mono text-[0.8125rem]">currency</code>,{' '}
            <code className="font-mono text-[0.8125rem]">email</code> (matches the buyer to a lead) and{' '}
            <code className="font-mono text-[0.8125rem]">note</code>.
          </p>
          <CodeLine text={webhookUrl(publicBaseUrl, campaign, reveal)} copyText={fullUrl} label="Copy webhook address" />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-3">
            <button
              type="button"
              onClick={() => setReveal((r) => !r)}
              aria-pressed={reveal}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-control px-1 font-medium text-accent hover:underline"
            >
              {reveal ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
              {reveal ? 'Hide the secret key' : 'Show the secret key'}
            </button>
            <span>Keep it private: anyone with this address can record sales.</span>
          </div>
        </section>
        <section className="flex flex-col gap-2" aria-labelledby="pixel-title">
          <h3 id="pixel-title" className="text-sm font-semibold text-ink">
            2. Or a pixel on your thank-you page
          </h3>
          <p className="text-sm text-ink-2">
            Paste this into the page buyers see after paying. Replace 19 with the price, or remove <code className="font-mono text-[0.8125rem]">&amp;v=19</code>.
            It counts at most one sale per visitor per day.
          </p>
          <CodeLine text={pixelSnippet(publicBaseUrl, campaign, 19)} copyText={pixelSnippet(publicBaseUrl, campaign, 19)} label="Copy pixel code" />
        </section>
      </div>
    </details>
  );
}
