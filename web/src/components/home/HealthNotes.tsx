import { TriangleAlert } from 'lucide-react';
import { useAppState } from '../../lib/appState';

/** Configuration problems from /api/state (storage not durable, no Chromium…) as a quiet card. */
export function HealthNotes() {
  const { state } = useAppState();
  const notes = [...state.warnings];
  if (!state.storage.durable && !notes.some((w) => /durable|ephemeral|storage/i.test(w))) {
    notes.push('Data is stored on a temporary disk and will be lost when the app is redeployed.');
  }
  if (!notes.length) return null;
  return (
    <section aria-labelledby="health-title" className="rounded-card border border-warn/35 bg-warn-soft p-4">
      <h2 id="health-title" className="flex items-center gap-2 text-sm font-semibold text-ink">
        <TriangleAlert className="size-4 text-warn" aria-hidden />
        Worth fixing
      </h2>
      <ul className="mt-2 flex list-disc flex-col gap-1 pl-6 text-sm text-ink-2">
        {notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </section>
  );
}
