import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { errorMessage } from './api';
import { toast } from './toast';

const cache = new Map<string, unknown>();

/** Drop cached resources (sign-out) so the next owner never sees stale data. */
export function clearResourceCache(): void {
  cache.clear();
}

export interface Resource<T> {
  data: T | undefined;
  error: unknown;
  /** True only while there is no data yet (first load): show a skeleton. */
  loading: boolean;
  /** True while re-fetching with data on screen: keep the old render, maybe dim it. */
  refreshing: boolean;
  reload: () => Promise<void>;
  /** Local optimistic update; also updates the cache for the next mount. */
  mutate: (next: T | ((prev: T | undefined) => T)) => void;
}

interface ResourceState<T> {
  key: string | null;
  data: T | undefined;
  error: unknown;
  pending: boolean;
}

/**
 * Small stale-while-revalidate data hook. `key` identifies the data (null = do not load); the last value per
 * key is cached in memory so navigating back paints instantly. `refreshMs` re-polls while the tab is visible.
 */
export function useResource<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
  opts: { refreshMs?: number } = {},
): Resource<T> {
  const [state, setState] = useState<ResourceState<T>>(() => ({
    key,
    data: key === null ? undefined : (cache.get(key) as T | undefined),
    error: null,
    pending: key !== null,
  }));
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const controllerRef = useRef<AbortController | null>(null);

  const current: ResourceState<T> =
    state.key === key
      ? state
      : { key, data: key === null ? undefined : (cache.get(key) as T | undefined), error: null, pending: key !== null };

  const fetchNow = useCallback(async (): Promise<void> => {
    if (key === null) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setState((s) => (s.key === key ? { ...s, pending: true } : { key, data: cache.get(key) as T | undefined, error: null, pending: true }));
    try {
      const data = await loadRef.current(controller.signal);
      if (controller.signal.aborted) return;
      cache.set(key, data);
      setState({ key, data, error: null, pending: false });
    } catch (error) {
      if (controller.signal.aborted) return;
      setState((s) => ({ key, data: s.key === key ? s.data : undefined, error, pending: false }));
    }
  }, [key]);

  useEffect(() => {
    void fetchNow();
    return () => controllerRef.current?.abort();
  }, [fetchNow]);

  const refreshMs = opts.refreshMs;
  useEffect(() => {
    if (!refreshMs || key === null) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void fetchNow();
    }, refreshMs);
    return () => clearInterval(id);
  }, [refreshMs, key, fetchNow]);

  const mutate = useCallback(
    (next: T | ((prev: T | undefined) => T)) => {
      if (key === null) return;
      setState((s) => {
        const prev = s.key === key ? s.data : (cache.get(key) as T | undefined);
        const data = typeof next === 'function' ? (next as (p: T | undefined) => T)(prev) : next;
        cache.set(key, data);
        return { key, data, error: null, pending: s.key === key ? s.pending : false };
      });
    },
    [key],
  );

  return {
    data: current.data,
    error: current.error,
    loading: current.pending && current.data === undefined,
    refreshing: current.pending && current.data !== undefined,
    reload: fetchNow,
    mutate,
  };
}

/** Wraps an async action with a busy flag and an error toast. Resolves undefined when it failed. */
export function useAsyncAction<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  opts: { errorPrefix?: string; success?: string } = {},
): { run: (...args: A) => Promise<R | undefined>; busy: boolean } {
  const [busy, setBusy] = useState(false);
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { errorPrefix, success } = opts;
  const run = useCallback(
    async (...args: A): Promise<R | undefined> => {
      setBusy(true);
      try {
        const result = await fnRef.current(...args);
        if (success) toast.success(success);
        return result;
      } catch (err) {
        toast.error(errorPrefix ? `${errorPrefix}: ${errorMessage(err)}` : err);
        return undefined;
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [errorPrefix, success],
  );
  return { run, busy };
}

/** Re-renders every `ms` so relative times stay fresh. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (fn) => {
      const mql = window.matchMedia(query);
      mql.addEventListener('change', fn);
      return () => mql.removeEventListener('change', fn);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** Coarse pointer = a touch screen is the primary input. */
export function useIsTouch(): boolean {
  return useMediaQuery('(pointer: coarse)');
}

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    (fn) => {
      document.addEventListener('visibilitychange', fn);
      return () => document.removeEventListener('visibilitychange', fn);
    },
    () => document.visibilityState === 'visible',
    () => true,
  );
}

export interface VisualViewportBox {
  height: number;
  offsetTop: number;
  /** How much of the layout viewport the on-screen keyboard (or browser UI) currently covers at the bottom. */
  bottomInset: number;
}

function readViewport(): VisualViewportBox {
  const vv = window.visualViewport;
  if (!vv) return { height: window.innerHeight, offsetTop: 0, bottomInset: 0 };
  return {
    height: vv.height,
    offsetTop: vv.offsetTop,
    bottomInset: Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)),
  };
}

/** Tracks the visual viewport so UI can sit right above a soft keyboard. */
export function useVisualViewport(): VisualViewportBox {
  const [box, setBox] = useState<VisualViewportBox>(() =>
    typeof window === 'undefined' ? { height: 0, offsetTop: 0, bottomInset: 0 } : readViewport(),
  );
  useEffect(() => {
    const vv = window.visualViewport;
    const update = () => setBox(readViewport());
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  return box;
}

/** A string kept in localStorage (falls back to memory when storage is blocked). */
export function useStoredState(key: string, initial: string): [string, (v: string) => void] {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) ?? initial;
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (v: string) => {
      setValue(v);
      try {
        localStorage.setItem(key, v);
      } catch {
        // storage blocked
      }
    },
    [key],
  );
  return [value, set];
}

/** Content-box width of an element, kept current with ResizeObserver (for pixel-exact SVG charts). */
export function useElementWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    setWidth(el.clientWidth);
    observer.current = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined) setWidth(Math.round(w));
    });
    observer.current.observe(el);
  }, []);
  return [ref, width];
}
