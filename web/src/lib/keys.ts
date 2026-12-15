import { MODIFIER, type LiveClientMessage } from '../../../shared/api';

export interface ModifierState {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** CDP-style modifier bit flags (Alt=1, Ctrl=2, Meta=4, Shift=8). */
export function modifiersOf(e: ModifierState): number {
  return (
    (e.altKey ? MODIFIER.Alt : 0) |
    (e.ctrlKey ? MODIFIER.Ctrl : 0) |
    (e.metaKey ? MODIFIER.Meta : 0) |
    (e.shiftKey ? MODIFIER.Shift : 0)
  );
}

export interface KeyLike extends ModifierState {
  key: string;
  code: string;
  isComposing?: boolean;
  keyCode?: number;
}

/** Keys a soft keyboard/IME reports while composing; their text arrives through input events instead. */
export function isCompositionKey(e: Pick<KeyLike, 'key' | 'isComposing' | 'keyCode'>): boolean {
  return Boolean(e.isComposing) || e.key === 'Process' || e.key === 'Unidentified' || e.key === 'Dead' || e.keyCode === 229;
}

/** A physical key event → `key` message (null for events that must not be forwarded). */
export function keyMessage(e: KeyLike, action: 'down' | 'up'): LiveClientMessage | null {
  if (!e.key || isCompositionKey(e)) return null;
  const modifiers = modifiersOf(e);
  return { type: 'key', action, key: e.key, code: e.code || undefined, ...(modifiers ? { modifiers } : {}) };
}

/** Keys the dashboard keeps for itself even while forwarding (so the owner can always leave/reload). */
export function isReservedShortcut(e: KeyLike): boolean {
  const mod = e.ctrlKey || e.metaKey;
  return (mod && ['r', 'R', 'l', 'L', 't', 'T', 'w', 'W'].includes(e.key)) || e.key === 'F5' || e.key === 'F11' || e.key === 'F12';
}

export interface SpecialKey {
  label: string;
  /** Spoken label for screen readers. */
  name: string;
  key: string;
  code: string;
}

/** The row of keys soft keyboards lack (or hide), shown under the live view on touch devices. */
export const SPECIAL_KEYS: readonly SpecialKey[] = [
  { label: 'Esc', name: 'Escape', key: 'Escape', code: 'Escape' },
  { label: 'Tab', name: 'Tab', key: 'Tab', code: 'Tab' },
  { label: '⌫', name: 'Backspace', key: 'Backspace', code: 'Backspace' },
  { label: '←', name: 'Arrow left', key: 'ArrowLeft', code: 'ArrowLeft' },
  { label: '↑', name: 'Arrow up', key: 'ArrowUp', code: 'ArrowUp' },
  { label: '↓', name: 'Arrow down', key: 'ArrowDown', code: 'ArrowDown' },
  { label: '→', name: 'Arrow right', key: 'ArrowRight', code: 'ArrowRight' },
  { label: 'Enter', name: 'Enter', key: 'Enter', code: 'Enter' },
];

/** Keys forwarded straight from the hidden soft-keyboard input (everything else arrives as text). */
export const FORWARDED_EDIT_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/**
 * The soft-keyboard trick: the hidden input always holds `sentinel` with the caret at its end, so even
 * Backspace on an "empty" field produces an input event. After each edit, compare the value with the
 * sentinel: characters removed from its end are Backspaces, anything after the common prefix is new text.
 */
export function diffSentinel(sentinel: string, value: string): { backspaces: number; text: string } {
  let common = 0;
  const max = Math.min(sentinel.length, value.length);
  while (common < max && sentinel[common] === value[common]) common++;
  return { backspaces: sentinel.length - common, text: value.slice(common) };
}

export const SOFT_KEYBOARD_SENTINEL = '​​​​';

/** Messages for one soft-keyboard edit. Newlines become Enter presses so forms can be submitted. */
export function softKeyboardMessages(sentinel: string, value: string): LiveClientMessage[] {
  const { backspaces, text } = diffSentinel(sentinel, value);
  const out: LiveClientMessage[] = [];
  for (let i = 0; i < backspaces; i++) out.push({ type: 'key', action: 'press', key: 'Backspace', code: 'Backspace' });
  const parts = text.replace(/​/g, '').split(/\r?\n/);
  parts.forEach((part, i) => {
    if (i > 0) out.push({ type: 'key', action: 'press', key: 'Enter', code: 'Enter' });
    if (part) out.push({ type: 'text', text: part });
  });
  return out;
}
