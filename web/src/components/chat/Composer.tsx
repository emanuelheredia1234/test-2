import { Send } from 'lucide-react';
import { useEffect, useRef, type FormEvent, type KeyboardEvent } from 'react';
import { useIsTouch } from '../../lib/hooks';
import { IconButton } from '../ui/Button';

/** Auto-growing message box. Enter sends on a physical keyboard; on phones Enter is a new line. */
export function Composer({
  value,
  onChange,
  onSend,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  onSend: (text: string) => void;
  placeholder: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const isTouch = useIsTouch();

  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, 168)}px`;
  }, [value]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = value.trim();
    if (!text) return;
    onSend(text);
    onChange('');
    ref.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !isTouch && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form onSubmit={submit} className="flex items-end gap-2">
      <label htmlFor="chat-input" className="sr-only">
        Message to the agent
      </label>
      <textarea
        id="chat-input"
        ref={ref}
        rows={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        enterKeyHint={isTouch ? 'enter' : 'send'}
        className="max-h-42 min-h-11 flex-1 resize-none rounded-[1.375rem] border border-field bg-surface px-4 py-2.5 leading-snug text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
      />
      <IconButton type="submit" icon={Send} label="Send" variant="primary" disabled={!value.trim()} className="rounded-full" />
    </form>
  );
}
