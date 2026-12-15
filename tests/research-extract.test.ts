import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { cleanText, decodeText, extractDocx, extractHtml, extractPdf, MAX_PDF_PAGES } from '../server/research/extract';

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

// ───────────────────────────────────────────────────────────── Word documents (zip bombs)

/** Zip with deflated entries; `declared` overrides the uncompressed size written in both headers (a lying archive). */
function deflatedZip(entries: { name: string; content: Buffer; declared?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const comp = zlib.deflateRawSync(e.content, { level: 9 });
    const name = Buffer.from(e.name);
    const crc = zlib.crc32(e.content);
    const size = e.declared ?? e.content.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, comp);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function docxEntries(documentXml: Buffer, declared?: number) {
  return [
    {
      name: '[Content_Types].xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ),
    },
    {
      name: '_rels/.rels',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
    },
    { name: 'word/document.xml', content: documentXml, declared },
  ];
}

const docXml = (inner: Buffer | string) =>
  Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'),
    Buffer.from(inner),
    Buffer.from('</w:t></w:r></w:p></w:body></w:document>'),
  ]);

describe('extractDocx', () => {
  it('reads a deflated Word document', async () => {
    const doc = await extractDocx(deflatedZip(docxEntries(docXml('Sourdough delivered daily'))), 1000);
    expect(doc.text).toBe('Sourdough delivered daily');
  });

  it('refuses a zip bomb whose headers under-declare the inflated size, without inflating it', async () => {
    // 64 MB of text compresses to ~64 KB; the archive claims the entry is 1000 bytes.
    const bomb = deflatedZip(docxEntries(docXml(Buffer.alloc(64 * 1024 * 1024, 0x41)), 1000));
    expect(bomb.length).toBeLessThan(200_000);
    await expect(extractDocx(bomb, 1000)).rejects.toThrow('too large');
  });
});

// ───────────────────────────────────────────────────────────── PDF work caps

/** PDF with `n` pages; only page `textOn` (1-based) carries text. */
function manyPagePdf(n: number, textOn = 0): Buffer {
  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [];
  let len = parts[0]!.length;
  const add = (s: string) => {
    parts.push(s);
    len += Buffer.byteLength(s);
  };
  offsets[1] = len;
  add('1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n');
  offsets[2] = len;
  add(`2 0 obj<</Type/Pages/Count ${n}/MediaBox[0 0 200 200]/Kids[${Array.from({ length: n }, (_, i) => `${i + 5} 0 R`).join(' ')}]>>endobj\n`);
  offsets[3] = len;
  add('3 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n');
  const stream = 'BT /F1 12 Tf 10 100 Td (Hidden on a late page) Tj ET';
  offsets[4] = len;
  add(`4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\n`);
  for (let i = 0; i < n; i++) {
    offsets[i + 5] = len;
    const content = i + 1 === textOn ? '/Contents 4 0 R/Resources<</Font<</F1 3 0 R>>>>' : '';
    add(`${i + 5} 0 obj<</Type/Page/Parent 2 0 R${content}>>endobj\n`);
  }
  const xref = len;
  const total = n + 5;
  add(`xref\n0 ${total}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`);
  add(`trailer<</Size ${total}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.from(parts.join(''), 'latin1');
}

describe('extractPdf', () => {
  it('reads text within the page cap', async () => {
    const pdf = await extractPdf(manyPagePdf(20, 7), 1000);
    expect(pdf).toMatchObject({ pages: 20, text: 'Hidden on a late page', truncated: false });
  });

  it('stops after MAX_PDF_PAGES pages of a text-less PDF and says the text is incomplete', async () => {
    const pages = MAX_PDF_PAGES + 700;
    const started = Date.now();
    const pdf = await extractPdf(manyPagePdf(pages, pages), 1000);
    expect(pdf.pages).toBe(pages);
    expect(pdf.text).toBe('');
    expect(pdf.truncated).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});
