import { useState } from 'react';
import { useAppState } from '../../lib/appState';
import type { SetupStep } from '../../lib/setup';
import { AuthLayout } from './AuthLayout';
import { StepBusiness } from './StepBusiness';
import { StepKeys } from './StepKeys';
import { StepProduct } from './StepProduct';

type SignedInStep = Exclude<SetupStep, 'password'>;

/** First-run steps 2-4 (the password step runs before sign-in, see App). */
export function SetupWizard({ startAt, onDone }: { startAt: SignedInStep; onDone: () => void }) {
  const { state } = useAppState();
  const [step, setStep] = useState<SignedInStep>(startAt);
  const hasKey = state.providers.some((p) => p.configured);
  return (
    <AuthLayout appName={state.appName} wide>
      {step === 'keys' ? <StepKeys onNext={() => setStep('product')} /> : null}
      {step === 'product' ? (
        <StepProduct onNext={() => setStep('business')} onBack={hasKey && startAt === 'keys' ? () => setStep('keys') : undefined} />
      ) : null}
      {step === 'business' ? <StepBusiness onDone={onDone} onBack={() => setStep('product')} /> : null}
    </AuthLayout>
  );
}
