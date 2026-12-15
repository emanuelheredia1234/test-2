import type { FormEvent, ReactNode } from 'react';
import { cx } from '../../lib/cx';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';

/**
 * A settings card holding one form: heading, short explanation, fields, and a Save / Discard row that only
 * appears once something changed (so an untouched screen stays calm).
 */
export function FormCard({
  title,
  description,
  children,
  dirty,
  saving,
  onSubmit,
  onDiscard,
  error,
  saveLabel = 'Save changes',
  id,
  className,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  dirty: boolean;
  saving: boolean;
  onSubmit: () => void;
  onDiscard: () => void;
  error?: string | null;
  saveLabel?: string;
  id?: string;
  className?: string;
}) {
  const headingId = id ? `${id}-title` : undefined;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    onSubmit();
    // Inline errors render on the next frame: move focus to the first one so it is seen (and announced).
    requestAnimationFrame(() => form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
  };
  return (
    <Card className={cx('scroll-mt-20 p-4 sm:p-5', className)} aria-labelledby={headingId} id={id}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-5">
        <SectionHeading id={headingId} title={title} description={description} />
        {children}
        {error ? (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        ) : null}
        {dirty || saving ? (
          <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={onDiscard} disabled={saving}>
              Discard
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              {saveLabel}
            </Button>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

/** Title + one-line explanation used at the top of every settings card. */
export function SectionHeading({
  id,
  title,
  description,
  action,
}: {
  id?: string;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
      <div className="min-w-0 flex-1 basis-56">
        <h2 id={id} className="text-[1.0625rem] font-semibold tracking-tight text-ink">
          {title}
        </h2>
        {description ? <div className="mt-0.5 text-sm text-ink-3">{description}</div> : null}
      </div>
      {action ? <div className="flex shrink-0 flex-wrap gap-2">{action}</div> : null}
    </div>
  );
}
