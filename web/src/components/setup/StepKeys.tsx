import { ArrowRight } from 'lucide-react';
import { useState } from 'react';
import { PROVIDER_IDS } from '../../../../shared/types';
import { useAppState } from '../../lib/appState';
import { useAsyncAction } from '../../lib/hooks';
import { Button } from '../ui/Button';
import { ProviderKeyCard } from './ProviderKeyCard';
import { StepFrame } from './StepFrame';

/** Step 2: connect at least one AI provider. */
export function StepKeys({ onNext }: { onNext: () => void }) {
  const { state, refresh } = useAppState();
  const [providers, setProviders] = useState(() =>
    [...state.providers].sort((a, b) => PROVIDER_IDS.indexOf(a.id) - PROVIDER_IDS.indexOf(b.id)),
  );
  const ready = providers.some((p) => p.configured);
  const next = useAsyncAction(async () => {
    await refresh();
    onNext();
  });

  return (
    <StepFrame
      step="keys"
      title="Connect an AI provider"
      intro="Rainmaker thinks with your own AI account, so the provider bills you directly for what it uses. Add at least one key; you can add the others later in Settings."
    >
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
      <div className="flex flex-col gap-2">
        <Button variant="primary" size="lg" iconRight={ArrowRight} disabled={!ready} loading={next.busy} onClick={() => void next.run()} block>
          Continue
        </Button>
        {!ready ? <p className="text-center text-sm text-ink-3">Save one key to continue.</p> : null}
      </div>
    </StepFrame>
  );
}
