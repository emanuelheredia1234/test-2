import { useMemo } from 'react';
import { cx } from '../../lib/cx';
import { renderMarkdown } from '../../lib/markdown';

/** Agent-written markdown, rendered with marked and sanitised with DOMPurify. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className={cx('md', className)} dangerouslySetInnerHTML={{ __html: html }} />;
}
