import DOMPurify from 'dompurify';
import { marked } from 'marked';

let hooked = false;

function ensureHooks(): void {
  if (hooked) return;
  hooked = true;
  // Agent/third-party links always open outside the dashboard and never get the opener or referrer.
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
    // GFM task lists render as checkboxes; keep them read-only and drop any other input.
    if (node.tagName === 'INPUT') {
      if (node.getAttribute('type') === 'checkbox') node.setAttribute('disabled', '');
      else node.remove();
    }
  });
}

/**
 * Agent-written markdown → sanitised HTML. Images, frames, forms and styles are dropped: content may quote
 * untrusted pages, and remote images would leak the owner's IP.
 */
export function renderMarkdown(source: string): string {
  ensureHooks();
  const html = marked.parse(source ?? '', { async: false, gfm: true, breaks: true }) as string;
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['img', 'picture', 'video', 'audio', 'iframe', 'form', 'button', 'style', 'svg', 'math'],
    FORBID_ATTR: ['style', 'class', 'id'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
}

/** Plain-text preview of markdown for one-line summaries. */
export function markdownToText(source: string, max = 280): string {
  const text = (source ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    // table separator rows such as |---|---:|
    .replace(/^[\s|:-]*-{3,}[\s|:-]*$/gm, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
