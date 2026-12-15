import { ChevronDown, Map as MapIcon, Pencil } from 'lucide-react';
import { useState } from 'react';
import type { Campaign } from '../../../../../shared/types';
import { api, errorMessage } from '../../../lib/api';
import { useAppState } from '../../../lib/appState';
import { cx } from '../../../lib/cx';
import { toast } from '../../../lib/toast';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { EmptyState } from '../../ui/EmptyState';
import { TextArea } from '../../ui/Field';
import { Markdown } from '../../ui/Markdown';
import { RelativeTime } from '../../ui/RelativeTime';
import { Segmented } from '../../ui/Segmented';
import { SectionHeading } from '../FormCard';

const LONG = 900;
const MAX = 100_000;

/** The agent's go-to-market strategy (markdown it rewrites at each review): read it, or edit it. */
export function StrategyCard({ campaign }: { campaign: Campaign }) {
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const text = campaign.strategy.trim();
  const long = text.length > LONG;
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="strategy-title">
      <SectionHeading
        id="strategy-title"
        title="Strategy"
        description={
          campaign.lastReviewAt ? (
            <>
              Its plan for selling this product. Last reviewed <RelativeTime iso={campaign.lastReviewAt} />; it rewrites the plan at each review.
            </>
          ) : (
            'Its plan for selling this product. It rewrites the plan at each review.'
          )
        }
        action={
          !editing ? (
            <Button size="sm" icon={Pencil} onClick={() => setEditing(true)} aria-label={text ? 'Edit strategy' : undefined}>
              {text ? 'Edit' : 'Write it yourself'}
            </Button>
          ) : null
        }
      />
      {editing ? (
        <StrategyEditor campaign={campaign} onDone={() => setEditing(false)} />
      ) : text ? (
        <>
          <div id="strategy-text" className={cx('relative', long && !open && 'max-h-72 overflow-hidden')}>
            <Markdown text={text} className="text-[0.9375rem] text-ink" />
            {long && !open ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-surface to-transparent" aria-hidden />
            ) : null}
          </div>
          {long ? (
            <Button
              variant="ghost"
              size="sm"
              iconRight={ChevronDown}
              aria-expanded={open}
              aria-controls="strategy-text"
              onClick={() => setOpen((o) => !o)}
              className={cx('self-start [&>svg:last-child]:transition-transform', open && '[&>svg:last-child]:rotate-180')}
            >
              {open ? 'Show less' : 'Read the whole strategy'}
            </Button>
          ) : null}
        </>
      ) : (
        <EmptyState icon={MapIcon} title="No strategy yet" className="py-4">
          It writes one after the brief, and updates it as it learns what sells.
        </EmptyState>
      )}
    </Card>
  );
}

function StrategyEditor({ campaign, onDone }: { campaign: Campaign; onDone: () => void }) {
  const { upsertCampaign } = useAppState();
  const [text, setText] = useState(campaign.strategy);
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (text.length > MAX) {
      setError(`The strategy is too long (at most ${MAX.toLocaleString()} characters).`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await api.campaigns.update(campaign.id, {
        strategy: text.trim(),
      });
      upsertCampaign(updated);
      toast.success('Strategy saved. The agent follows it from its next task.');
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Segmented
        label="Editor view"
        value={mode}
        options={[
          { value: 'write', label: 'Write' },
          { value: 'preview', label: 'Preview' },
        ]}
        onChange={setMode}
        className="self-start"
      />
      {mode === 'write' ? (
        <TextArea
          aria-label="Strategy (Markdown)"
          rows={14}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="font-mono text-[0.9375rem]"
        />
      ) : (
        <div className="min-h-40 rounded-control border border-line p-3.5">
          {text.trim() ? <Markdown text={text} className="text-[0.9375rem]" /> : <p className="text-sm text-ink-3">Nothing to preview yet.</p>}
        </div>
      )}
      <p className="text-sm text-ink-3">Markdown works: ## headings, **bold**, lists. At its next review the agent may revise what you write.</p>
      {error ? (
        <p role="alert" className="text-sm text-bad">
          {error}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row sm:justify-end">
        <Button variant="ghost" onClick={onDone} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={saving}>
          Save strategy
        </Button>
      </div>
    </form>
  );
}
