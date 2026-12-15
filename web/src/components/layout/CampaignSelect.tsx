import { useAppState } from '../../lib/appState';
import { cx } from '../../lib/cx';
import { controlClass } from '../ui/Field';

/** Switch the product in focus; renders nothing when there is only one. */
export function CampaignSelect({ className, label = 'Product' }: { className?: string; label?: string }) {
  const { state, campaign, setCampaignId } = useAppState();
  const choices = state.campaigns.filter((c) => c.status !== 'archived' || c.id === campaign?.id);
  if (choices.length < 2 || !campaign) return null;
  return (
    <label className={cx('flex flex-col gap-1 text-xs font-medium text-ink-3', className)}>
      {label}
      <select
        className={cx(controlClass, 'min-h-10 py-1.5 text-sm pointer-coarse:min-h-11')}
        value={campaign.id}
        onChange={(e) => setCampaignId(e.target.value)}
      >
        {choices.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {c.status !== 'active' ? ` (${c.status})` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
