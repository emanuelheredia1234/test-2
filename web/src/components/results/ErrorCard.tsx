import { CloudOff, RefreshCw } from 'lucide-react';
import { errorMessage } from '../../lib/api';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';

/** "Could not load X" with the reason and a retry, inside a card. Shared by the Results and Work screens. */
export function ErrorCard({ what, error, onRetry }: { what: string; error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="rounded-card border border-line bg-surface">
      <EmptyState
        icon={CloudOff}
        title={`${what} could not load`}
        action={
          <Button icon={RefreshCw} onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {errorMessage(error)}
      </EmptyState>
    </div>
  );
}
