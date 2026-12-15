import { useCallback, useEffect, useState } from 'react';

function same<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Editable copy of server values for a settings form. While the owner has not changed anything it follows the
 * source (live updates, another device); once edited it keeps the edits until saved (`reset(saved)`) or discarded
 * (`reset()`).
 */
export function useDraft<T>(source: T): {
  draft: T;
  set: <K extends keyof T>(key: K, value: T[K]) => void;
  dirty: boolean;
  reset: (next?: T) => void;
} {
  const [state, setState] = useState<{ draft: T; base: T }>({ draft: source, base: source });
  const dirty = !same(state.draft, state.base);

  useEffect(() => {
    if (!dirty && !same(state.base, source)) setState({ draft: source, base: source });
  }, [source, dirty, state.base]);

  const set = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setState((s) => ({ ...s, draft: { ...s.draft, [key]: value } }));
  }, []);

  const reset = useCallback(
    (next?: T) => {
      const value = next ?? source;
      setState({ draft: value, base: value });
    },
    [source],
  );

  return { draft: state.draft, set, dirty, reset };
}
