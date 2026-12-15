import { ClipboardPaste } from 'lucide-react';
import { forwardRef, useImperativeHandle, useRef, type KeyboardEvent } from 'react';
import type { LiveClientMessage } from '../../../../shared/api';
import { cx } from '../../lib/cx';
import { useVisualViewport } from '../../lib/hooks';
import {
  FORWARDED_EDIT_KEYS,
  isCompositionKey,
  modifiersOf,
  SOFT_KEYBOARD_SENTINEL,
  softKeyboardMessages,
  SPECIAL_KEYS,
} from '../../lib/keys';

export interface SoftKeyboardHandle {
  /** Must run inside the tap handler so mobile browsers agree to show the keyboard. */
  open: () => void;
  close: () => void;
}

/**
 * An invisible textarea that receives the phone's soft keyboard. It always holds a sentinel with the caret at
 * the end; after every edit the difference becomes `text` / Backspace / Enter messages and the sentinel is
 * restored, so even Backspace on an "empty" field works and IME compositions are sent once committed.
 */
export const SoftKeyboardInput = forwardRef<
  SoftKeyboardHandle,
  {
    send: (msg: LiveClientMessage) => boolean;
    onOpenChange: (open: boolean) => void;
    onComposing: (text: string | null) => void;
  }
>(function SoftKeyboardInput({ send, onOpenChange, onComposing }, ref) {
  const el = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);

  const reset = () => {
    const t = el.current;
    if (!t) return;
    t.value = SOFT_KEYBOARD_SENTINEL;
    t.setSelectionRange(SOFT_KEYBOARD_SENTINEL.length, SOFT_KEYBOARD_SENTINEL.length);
  };
  const flush = () => {
    const t = el.current;
    if (!t) return;
    for (const msg of softKeyboardMessages(SOFT_KEYBOARD_SENTINEL, t.value)) send(msg);
    reset();
  };

  useImperativeHandle(ref, () => ({
    open: () => {
      const t = el.current;
      if (!t) return;
      t.focus({ preventScroll: true });
      reset();
    },
    close: () => el.current?.blur(),
  }));

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isCompositionKey({ key: e.key, isComposing: e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode })) return;
    const modifiers = modifiersOf(e);
    const shortcut = (e.ctrlKey || e.metaKey) && e.key.length === 1;
    if (FORWARDED_EDIT_KEYS.has(e.key) || shortcut) {
      e.preventDefault();
      send({ type: 'key', action: 'press', key: e.key, code: e.code || e.key, ...(modifiers ? { modifiers } : {}) });
    }
  };

  return (
    <textarea
      ref={el}
      aria-label="Type into the live browser"
      rows={1}
      autoCapitalize="off"
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="enter"
      defaultValue={SOFT_KEYBOARD_SENTINEL}
      onFocus={() => {
        reset();
        onOpenChange(true);
      }}
      onBlur={() => {
        composing.current = false;
        onComposing(null);
        onOpenChange(false);
      }}
      onKeyDown={onKeyDown}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionUpdate={(e) => onComposing(e.data || null)}
      onCompositionEnd={() => {
        composing.current = false;
        onComposing(null);
        flush();
      }}
      onInput={(e) => {
        if (composing.current || (e.nativeEvent as InputEvent).isComposing) return;
        flush();
      }}
      // Kept inside the picture (so focusing scrolls the picture into view), but invisible and inert to taps.
      className="pointer-events-none absolute left-0 top-0 h-11 w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-base text-transparent caret-transparent opacity-0 outline-none"
    />
  );
});

/** Keys soft keyboards lack, docked right above the keyboard while it is open. */
export function SpecialKeysRow({
  send,
  docked,
  composing,
}: {
  send: (msg: LiveClientMessage) => boolean;
  docked: boolean;
  composing: string | null;
}) {
  const vv = useVisualViewport();
  // Dock above the on-screen keyboard only once it really takes space (a hardware keyboard shows none).
  const dock = docked && vv.bottomInset > 80;
  const canPaste = typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
  const keep = (e: { preventDefault: () => void }) => e.preventDefault(); // keep focus (and the keyboard) where it is

  return (
    <div
      className={cx(
        'border-line bg-surface/95 backdrop-blur',
        dock ? 'fixed inset-x-0 z-50 border-t pb-1 pt-1 shadow-pop' : 'rounded-card border',
      )}
      style={dock ? { bottom: vv.bottomInset } : undefined}
    >
      {composing ? (
        <p className="truncate px-3 pt-1 text-xs text-ink-3" aria-live="polite">
          Typing: <span className="font-medium text-ink">{composing}</span>
        </p>
      ) : null}
      <div role="toolbar" aria-label="Special keys" className="flex gap-1 overflow-x-auto px-1.5 py-1 no-scrollbar">
        {SPECIAL_KEYS.map((k) => (
          <button
            key={k.key}
            type="button"
            aria-label={k.name}
            onMouseDown={keep}
            onClick={() => send({ type: 'key', action: 'press', key: k.key, code: k.code })}
            className="min-h-11 min-w-11 flex-1 shrink-0 rounded-control bg-surface-2 px-2.5 text-sm font-semibold text-ink active:bg-surface-3"
          >
            {k.label}
          </button>
        ))}
        {canPaste ? (
          <button
            type="button"
            aria-label="Paste from clipboard"
            onMouseDown={keep}
            onClick={async () => {
              try {
                const text = await navigator.clipboard.readText();
                if (text) send({ type: 'text', text });
              } catch {
                // permission denied: nothing to paste
              }
            }}
            className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-control bg-surface-2 text-ink active:bg-surface-3"
          >
            <ClipboardPaste className="size-4" aria-hidden />
          </button>
        ) : null}
      </div>
    </div>
  );
}
