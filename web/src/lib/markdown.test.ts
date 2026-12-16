import { describe, expect, it } from 'vitest';
import { markdownToHtml } from './markdown';

describe('markdownToHtml', () => {
  it('renders markdown and shows raw HTML as text instead of parsing it', () => {
    const html = markdownToHtml('Today I did **two things**:\n\n- [a page](https://example.com/p)\n\n<img src="x" onerror="window.__pwned=1"><script>window.__pwned=2</script>');
    expect(html).toContain('<strong>two things</strong>');
    expect(html).toContain('<a href="https://example.com/p">a page</a>');
    expect(html).not.toMatch(/<img|<script/i);
    expect(html).toContain('&lt;img src=&quot;x&quot; onerror=&quot;window.__pwned=1&quot;&gt;');
  });

  it('escapes inline tags too, and leaves code spans as code', () => {
    expect(markdownToHtml('a <b onmouseover="x()">b</b> `<i>`')).toBe('<p>a &lt;b onmouseover=&quot;x()&quot;&gt;b&lt;/b&gt; <code>&lt;i&gt;</code></p>\n');
  });
});
