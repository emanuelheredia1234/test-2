import { useSyncExternalStore } from 'react';
import { errorMessage } from './api';

export type ToastTone = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  tone: ToastTone;
  message: string;
  action?: { label: string; run: () => void };
}

let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function dismissToast(id: number): void {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  toasts = toasts.filter((x) => x.id !== id);
  emit();
}

function push(tone: ToastTone, message: string, action?: Toast['action'], ms?: number): number {
  const id = nextId++;
  // The same message twice in a row (e.g. a retry loop) shows once.
  toasts = [...toasts.filter((t) => t.message !== message), { id, tone, message, action }].slice(-3);
  timers.set(id, setTimeout(() => dismissToast(id), ms ?? (tone === 'error' ? 7000 : 3500)));
  emit();
  return id;
}

export const toast = {
  info: (message: string, action?: Toast['action']) => push('info', message, action),
  success: (message: string) => push('success', message),
  error: (messageOrError: unknown, action?: Toast['action']) =>
    push('error', typeof messageOrError === 'string' ? messageOrError : errorMessage(messageOrError), action),
};

export function useToasts(): readonly Toast[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => toasts,
    () => toasts,
  );
}
