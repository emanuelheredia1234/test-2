import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Campaign } from '../shared/types';
import type { IngestService } from '../server/deps';
import { createIngestService } from '../server/ingest';
import { sanitizeFileName } from '../server/ingest/files';
import { createResearchService } from '../server/research';
import { HttpError } from '../server/util/errors';
import { FakeBrain } from './fakes';
import { createTestBase, type TestBase } from './helpers';

// ───────────────────────────────────────────────────────────── fixtures

/** Minimal valid PDF with one text line per entry of `pages[i]`. */
function buildPdf(pages: string[][]): Buffer {
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((lines, i) => {
    const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l}) Tj T*`).join(' ')} ET`;
    objects[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objects[5 + i * 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = out.length;
    out += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Zip archive with stored (uncompressed) entries. */
function buildZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function buildDocx(paragraphs: string[]): Buffer {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  return buildZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// ───────────────────────────────────────────────────────────── setup

let base: TestBase;
let campaign: Campaign;
let ingest: IngestService;

beforeAll(async () => {
  base = await createTestBase();
});
afterAll(async () => {
  await base.close();
});
beforeEach(async () => {
  const brain = new FakeBrain();
  const offline = (): Promise<Response> => Promise.reject(new Error('uploads must not touch the network'));
  const deps = { brain, settings: base.settings, config: base.config, fetcher: offline };
  ingest = createIngestService({ ...deps, repos: base.repos, research: createResearchService(deps) });
  campaign = await base.repos.campaigns.create({ name: 'Crusty Bakery' });
});

describe('ingestFile', () => {
  it('sanitises file names', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('C:\\Users\\me\\Price list.pdf')).toBe('Price list.pdf');
    expect(sanitizeFileName('  ..hidden?<name>.txt  ')).toBe('hidden__name_.txt');
    expect(sanitizeFileName('a\u0000b\u202Ec\nd.md')).toBe('abcd.md');
    expect(sanitizeFileName('Pr\u00C3\u00A4sentation.pdf')).toBe('Pr\u00E4sentation.pdf');
    expect(sanitizeFileName('Caf\u00E9.txt')).toBe('Caf\u00E9.txt');
    expect(sanitizeFileName('...')).toBe('file');
    const long = sanitizeFileName(`${'x'.repeat(300)}.docx`);
    expect(long).toHaveLength(120);
    expect(long.endsWith('.docx')).toBe(true);
  });

  it('extracts PDF and Word text and stores the upload privately', async () => {
    const pdf = await ingest.ingestFile(campaign.id, { name: 'prices.pdf', mime: 'application/octet-stream', data: buildPdf([['Loaf subscription 12 dollars'], ['Page two']]) });
    expect(pdf).toMatchObject({ campaignId: campaign.id, name: 'prices.pdf', mime: 'application/pdf', kind: 'upload', isPublic: false, hasText: true });
    expect(await base.repos.files.getText(pdf.id)).toBe('Loaf subscription 12 dollars\n\nPage two');

    const docx = await ingest.ingestFile(campaign.id, { name: 'about.docx', mime: '', data: buildDocx(['Crusty Bakery', 'We bake   sourdough.']) });
    expect(docx.mime).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(docx.hasText).toBe(true);
    expect(await base.repos.files.getText(docx.id)).toBe('Crusty Bakery\n\nWe bake sourdough.');
  });

  it('keeps plain text types as they are and strips HTML to readable text', async () => {
    const md = await ingest.ingestFile(campaign.id, { name: 'notes.md', mime: 'text/markdown', data: Buffer.from('# Notes\r\n\r\n- item\n    indented code\n') });
    expect(await base.repos.files.getText(md.id)).toBe('# Notes\n\n- item\n    indented code');
    const csv = await ingest.ingestFile(campaign.id, { name: 'prices.csv', mime: 'text/csv', data: Buffer.from('plan,price\nweekly,12\n') });
    expect(csv.mime).toBe('text/csv');
    expect(await base.repos.files.getText(csv.id)).toBe('plan,price\nweekly,12');
    const json = await ingest.ingestFile(campaign.id, { name: 'data.json', mime: 'application/json', data: Buffer.from('{"a": 1}') });
    expect(await base.repos.files.getText(json.id)).toBe('{"a": 1}');
    const txt = await ingest.ingestFile(campaign.id, { name: 'readme', mime: 'text/plain', data: Buffer.from('plain words') });
    expect(txt.hasText).toBe(true);
    const page = await ingest.ingestFile(campaign.id, {
      name: 'page.html',
      mime: 'text/html',
      data: Buffer.from('<html><head><title>Old site</title><script>track()</script></head><body><p>We bake bread.</p></body></html>'),
    });
    expect(await base.repos.files.getText(page.id)).toBe('# Old site\n\nWe bake bread.');
  });

  it('stores images and unknown or unreadable files without text', async () => {
    const image = await ingest.ingestFile(campaign.id, { name: 'logo.png', mime: 'image/png', data: PNG });
    expect(image).toMatchObject({ mime: 'image/png', hasText: false });
    const binary = await ingest.ingestFile(campaign.id, { name: 'blob.bin', mime: 'application/x-weird', data: Buffer.from([0, 1, 2, 3, 0, 5]) });
    expect(binary).toMatchObject({ mime: 'application/x-weird', hasText: false });
    const script = await ingest.ingestFile(campaign.id, { name: 'app.js', mime: 'text/javascript', data: Buffer.from('alert(1)') });
    expect(script.hasText).toBe(false);
    const corrupt = await ingest.ingestFile(campaign.id, { name: 'broken.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-1.4 garbage') });
    expect(corrupt).toMatchObject({ mime: 'application/pdf', hasText: false });
    const fakeDocx = await ingest.ingestFile(campaign.id, { name: 'x.docx', mime: '', data: buildZip({ 'hello.txt': 'hi' }) });
    expect(fakeDocx.hasText).toBe(false);
  });

  it('caps extracted text at 200,000 characters', async () => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i} of a very long text file`).join('\n');
    const file = await ingest.ingestFile(campaign.id, { name: 'long.txt', mime: 'text/plain', data: Buffer.from(lines) });
    const text = (await base.repos.files.getText(file.id))!;
    expect(text.length).toBeLessThanOrEqual(200_000);
    expect(text.length).toBeGreaterThan(190_000);
  });

  it('rejects empty files and unknown campaigns', async () => {
    await expect(ingest.ingestFile(campaign.id, { name: 'a.txt', mime: 'text/plain', data: Buffer.alloc(0) })).rejects.toMatchObject({ status: 400 });
    const err = await ingest.ingestFile('cmp_missing', { name: 'a.txt', mime: 'text/plain', data: Buffer.from('x') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(404);
  });
});
