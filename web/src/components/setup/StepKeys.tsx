import { ArrowRight } from 'lucide-react';
import { useState } from 'react';
import { PROVIDER_IDS, type AiSource } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { useAsyncAction } from '../../lib/hooks';
import { Button } from '../ui/Button';
import { AiSourcePicker } from './AiSourcePicker';
import { ProviderKeyCard } from './ProviderKeyCard';
import { StepFrame } from './StepFrame';

/**
 * Step 2: the AI. On Replit with Replit AI Integrations available, the owner first chooses who pays (Replit credits,
 * no key needed, or their own keys); otherwise, or with own keys, they connect at least one AI provider.
 */
export function StepKeys({ onNext }: { onNext: () => void }) {
  const { state, refresh } = useAppState();
  const [providers, setProviders] = useState(() =>
    [...state.providers].sort((a, b) => PROVIDER_IDS.indexOf(a.id) - PROVIDER_IDS.indexOf(b.id)),
  );
  const replitAvailable = state.ai?.replit.available === true;
  const [source, setSource] = useState<AiSource>(() => state.ai?.chosen ?? (replitAvailable && !state.providers.some((p) => p.configured) ? 'replit' : 'keys'));
  const useReplit = replitAvailable && source === 'replit';
  const ready = useReplit || providers.some((p) => p.configured);
  const next = useAsyncAction(
    async () => {
      // The explicit choice; own keys stay saved either way and the owner can switch in Settings.
      if (replitAvailable) await api.settings.patch({ aiSource: source });
      await refresh();
      onNext();
    },
    { errorPrefix: 'Could not save the choice' },
  );

  return (
    <StepFrame
      step="keys"
      title={replitAvailable ? 'Choose the AI' : 'Connect an AI provider'}
      intro={
        replitAvailable
          ? 'Rainmaker needs an AI model to think. On Replit it can use Replit AI with no key of your own, or your own API keys. You can switch at any time in Settings.'
          : 'Rainmaker thinks with your own AI account, so the provider bills you directly for what it uses. Add at least one key; you can add the others later in Settings.'
      }
    >
      {replitAvailable ? <AiSourcePicker value={source} onChange={setSource} disabled={next.busy} /> : null}
      {useReplit ? (
        <p className="text-sm text-ink-3">
          Usage counts against the daily AI budget you set in Settings. You can add your own keys later and switch at any time.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {providers.map((p) => (
            <ProviderKeyCard
              key={p.id}
              provider={p}
              recommended={p.id === 'anthropic'}
              onChange={(updated) => setProviders((list) => list.map((x) => (x.id === updated.id ? updated : x)))}
            />
          ))}
        </div>
      )}
      <div className="flex flex-col gap-2">
        <Button variant="primary" size="lg" iconRight={ArrowRight} disabled={!ready} loading={next.busy} onClick={() => void next.run()} block>
          Continue
        </Button>
        {!ready ? <p className="text-center text-sm text-ink-3">Save one key to continue.</p> : null}
      </div>
    </StepFrame>
  );
}
