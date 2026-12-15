import { useState } from 'react';
import type { AppSettings } from '../../../../shared/types';
import type { SettingsPatch } from '../../lib/api';
import { saveWith, useSettingsData } from './SettingsContext';
import { useDraft } from './useDraft';

export type FieldErrors<T> = Partial<Record<keyof T, string>>;

/**
 * One settings form: a draft of some fields derived from AppSettings, inline validation, and save through
 * PATCH /api/settings. `toPatch` runs only on a draft that passed `validate`.
 */
export function useSettingsForm<T extends object>(
  settings: AppSettings,
  opts: {
    pick: (s: AppSettings) => T;
    validate?: (draft: T) => FieldErrors<T>;
    toPatch: (draft: T) => SettingsPatch;
    success: string;
  },
) {
  const { save } = useSettingsData();
  const source = opts.pick(settings);
  const { draft, set, dirty, reset } = useDraft(source);
  const [errors, setErrors] = useState<FieldErrors<T>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const found = opts.validate?.(draft) ?? {};
    setErrors(found);
    setError(null);
    if (Object.values(found).some(Boolean)) return;
    setSaving(true);
    const result = await saveWith(save, opts.toPatch(draft), opts.success);
    setSaving(false);
    if (result.ok) reset(opts.pick(result.settings));
    else setError(result.error);
  };

  const discard = () => {
    reset();
    setErrors({});
    setError(null);
  };

  const update = <K extends keyof T>(key: K, value: T[K]) => {
    set(key, value);
    if (errors[key]) setErrors((e) => ({ ...e, [key]: undefined }));
  };

  return { draft, set: update, dirty, errors, saving, error, submit, discard };
}
