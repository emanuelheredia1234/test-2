import { describe, expect, it } from 'vitest';
import { cleanText, decodeText, extractHtml } from '../server/research/extract';

// ───────────────────────────────────────────────────────────── fixtures

const LANDING = `<!doctype html><html><head><title>Acme Bread CRM</title><meta name="description" content="The CRM made for bakeries">
<script>window.secret = 1</script><style>body { color: red }</style></head>
<body>
<div id="cookie-banner" class="cookie-consent">We use cookies <button>Accept all</button></div>
<header class="site"><nav><a href="/pricing">Pricing</a> <a href="/about">About us</a> <a href="mailto:hi@acme.test">Mail</a> <a href="/pricing#plans">Plans</a></nav></header>
<header class="hero"><h1>Sell   more bread</h1><p>Orders, loyalty and delivery in one place.</p></header>
<section><h2>Features</h2><ul><li>Order tracking</li><li><p>Loyalty cards</p></li></ul></section>
<section><h2>Pricing</h2><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Basic</td><td>$29/month</td></tr></table></section>
<div style="display:none">Hidden promo</div>
<p>Read more</p><p>Read more</p>
<footer>Copyright Acme Inc. <a href="https://twitter.com/acme">Twitter</a></footer>
</body></html>`;

function articlePage(): string {
  const paragraphs = Array.from(
    { length: 10 },
    (_, i) => `<p>Paragraph ${i}: selling bread online works best when the offer is specific, the photos are honest, and delivery times are clear to every customer.</p>`,
  ).join('');
  return `<html><head><title>How to sell bread online</title></head><body><nav><a href="/">Home</a></nav>
<div class="sidebar"><h3>Related posts</h3><a href="/x">Ten bakery trends</a></div>
<article><h1>How to sell bread online</h1>${paragraphs}</article>
<div class="comments"><p>Great post, thanks!</p></div></body></html>`;
}

// ───────────────────────────────────────────────────────────── extraction

describe('extractHtml', () => {
  it('turns a landing page into clean structured text without scripts, styles or site chrome', () => {
    const page = extractHtml(LANDING, 'https://acme.test/home');
    expect(page.title).toBe('Acme Bread CRM');
    expect(page.description).toBe('The CRM made for bakeries');
    expect(page.text).toContain('# Sell more bread');
    expect(page.text).toContain('## Features\n- Order tracking\n- Loyalty cards');
    expect(page.text).toContain('Basic | $29/month');
    for (const noise of ['window.secret', 'color: red', 'We use cookies', 'Accept all', 'Hidden promo', 'Copyright', 'About us']) {
      expect(page.text).not.toContain(noise);
    }
    expect(page.text.match(/Read more/g)).toHaveLength(1);
    expect(page.text).not.toMatch(/ {2,}|\n{3,}/);
  });

  it('collects absolute, de-duplicated http(s) links from the whole page', () => {
    const { links } = extractHtml(LANDING, 'https://acme.test/home');
    expect(links).toEqual([
      { url: 'https://acme.test/pricing', text: 'Pricing' },
      { url: 'https://acme.test/about', text: 'About us' },
      { url: 'https://twitter.com/acme', text: 'Twitter' },
    ]);
  });

  it('uses Readability for article pages, dropping sidebars and comments', () => {
    const page = extractHtml(articlePage(), 'https://blog.acme.test/post');
    expect(page.text).toContain('Paragraph 9: selling bread online');
    expect(page.text).not.toContain('Related posts');
    expect(page.text).not.toContain('Great post');
  });

  it('handles fragments, entities and meta-refresh stubs', () => {
    expect(extractHtml('<p>Just a <b>fragment</b> &amp; an entity</p>').text).toBe('Just a fragment & an entity');
    const stub = extractHtml('<html><head><meta http-equiv="refresh" content="0; url=/en/"></head><body></body></html>', 'https://acme.test/');
    expect(stub.refreshUrl).toBe('https://acme.test/en/');
  });
});

describe('text helpers', () => {
  it('cleanText removes invisible characters and collapses whitespace and blank lines', () => {
    const dirty = 'Hello\u200B   world\u00A0!\r\n\r\n\r\n\tSecond\u202E line\u0007\nSecond line';
    expect(cleanText(dirty)).toBe('Hello world !\n\nSecond line');
  });

  it('cleanText plain mode keeps indentation', () => {
    expect(cleanText('{\n  "a": 1\n}\n\n\n\n', 'plain')).toBe('{\n  "a": 1\n}');
  });

  it('decodeText honours BOMs, declared charsets and falls back to windows-1252', () => {
    expect(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe('hi');
    expect(decodeText(Buffer.from('\uFEFFh\u00e9', 'utf16le'))).toBe('h\u00e9');
    expect(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe('café');
    expect(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'iso-8859-1')).toBe('café');
    expect(decodeText(Buffer.from('naïve', 'utf8'))).toBe('naïve');
  });
});
