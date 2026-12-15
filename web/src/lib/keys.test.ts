import { describe, expect, it } from 'vitest';
import { MODIFIER } from '../../../shared/api';
import {
  diffSentinel,
  isCompositionKey,
  isReservedShortcut,
  keyMessage,
  modifiersOf,
  SOFT_KEYBOARD_SENTINEL,
  softKeyboardMessages,
  type KeyLike,
} from './keys';

const NONE = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };

function key(k: string, extra: Partial<KeyLike> = {}): KeyLike {
  return { ...NONE, key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, ...extra };
}

describe('modifiers', () => {
  it('uses the protocol bit flags', () => {
    expect(modifiersOf(NONE)).toBe(0);
    expect(modifiersOf({ ...NONE, ctrlKey: true, shiftKey: true })).toBe(MODIFIER.Ctrl | MODIFIER.Shift);
    expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
  });
});

describe('keyMessage', () => {
  it('forwards a plain key without a modifiers field', () => {
    expect(keyMessage(key('a'), 'down')).toEqual({ type: 'key', action: 'down', key: 'a', code: 'KeyA' });
  });

  it('includes modifiers when held', () => {
    expect(keyMessage(key('A', { shiftKey: true }), 'up')).toEqual({
      type: 'key',
      action: 'up',
      key: 'A',
      code: 'KeyA',
      modifiers: MODIFIER.Shift,
    });
  });

  it('drops IME/composition keys, whose text arrives as input instead', () => {
    expect(keyMessage(key('Process'), 'down')).toBeNull();
    expect(keyMessage(key('a', { isComposing: true }), 'down')).toBeNull();
    expect(keyMessage(key('Unidentified', { keyCode: 229 }), 'down')).toBeNull();
    expect(isCompositionKey({ key: 'x', keyCode: 229 })).toBe(true);
    expect(isCompositionKey({ key: 'Enter' })).toBe(false);
  });
});

describe('isReservedShortcut', () => {
  it('keeps reload, address bar, tab and devtools shortcuts for the dashboard', () => {
    expect(isReservedShortcut(key('r', { ctrlKey: true }))).toBe(true);
    expect(isReservedShortcut(key('L', { metaKey: true }))).toBe(true);
    expect(isReservedShortcut(key('F5'))).toBe(true);
    expect(isReservedShortcut(key('r'))).toBe(false);
    expect(isReservedShortcut(key('a', { ctrlKey: true }))).toBe(false);
  });
});

describe('soft keyboard', () => {
  const S = SOFT_KEYBOARD_SENTINEL;

  it('keeps an invisible, non-empty sentinel so Backspace always fires an input event', () => {
    expect(S.length).toBeGreaterThan(0);
    expect(S.trim()).toBe(S);
    expect([...S].every((c) => c === '​')).toBe(true);
  });

  it('diffs typed text and deletions against the sentinel', () => {
    expect(diffSentinel(S, `${S}hi`)).toEqual({ backspaces: 0, text: 'hi' });
    expect(diffSentinel(S, S.slice(0, -1))).toEqual({ backspaces: 1, text: '' });
    expect(diffSentinel(S, '')).toEqual({ backspaces: S.length, text: '' });
    // Autocorrect replacing the last word arrives as deletions plus new text.
    expect(diffSentinel(`${S}teh`, `${S}the`)).toEqual({ backspaces: 2, text: 'he' });
  });

  it('turns an edit into text and key messages', () => {
    expect(softKeyboardMessages(S, `${S}hello`)).toEqual([{ type: 'text', text: 'hello' }]);
    expect(softKeyboardMessages(S, S.slice(0, -2))).toEqual([
      { type: 'key', action: 'press', key: 'Backspace', code: 'Backspace' },
      { type: 'key', action: 'press', key: 'Backspace', code: 'Backspace' },
    ]);
  });

  it('presses Enter for newlines so forms can be submitted', () => {
    expect(softKeyboardMessages(S, `${S}a\nb\n`)).toEqual([
      { type: 'text', text: 'a' },
      { type: 'key', action: 'press', key: 'Enter', code: 'Enter' },
      { type: 'text', text: 'b' },
      { type: 'key', action: 'press', key: 'Enter', code: 'Enter' },
    ]);
  });

  it('never forwards the sentinel characters themselves', () => {
    // A paste that re-inserted the sentinel in the middle.
    expect(softKeyboardMessages(S, `${S}x​y`)).toEqual([{ type: 'text', text: 'xy' }]);
    expect(softKeyboardMessages(S, S)).toEqual([]);
  });
});
