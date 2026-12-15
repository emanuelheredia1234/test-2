import { useSyncExternalStore } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

const KEY = 'rm.theme';
const THEME_COLOR: Record<Theme, string> = { light: '#f5f3ef', dark: '#121110' };
const listeners = new Set<() => void>();

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function systemTheme(): Theme {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

let pref: ThemePref = typeof window === 'undefined' ? 'system' : readPref();
let snapshot = { pref, resolved: resolve(pref) };

function resolve(p: ThemePref): Theme {
  return p === 'system' ? systemTheme() : p;
}

function apply(): void {
  const resolved = resolve(pref);
  snapshot = { pref, resolved };
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.style.colorScheme = resolved;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[resolved]);
  for (const fn of listeners) fn();
}

if (typeof window !== 'undefined') {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (pref === 'system') apply();
  });
}

export function setThemePref(next: ThemePref): void {
  pref = next;
  try {
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // private mode: the choice lasts for this visit
  }
  apply();
}

/** Current preference + resolved theme; re-renders on toggle and on OS changes in "system" mode. */
export function useTheme(): { pref: ThemePref; resolved: Theme; setPref: (p: ThemePref) => void } {
  const snap = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => snapshot,
    () => snapshot,
  );
  return { ...snap, setPref: setThemePref };
}
