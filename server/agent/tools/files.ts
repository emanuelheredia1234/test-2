import type { FileMeta } from '../../../shared/types';
import type { AgentTool, ToolContext } from '../types';
import { bool, defineTool, fail, int, ok, params, str } from './shared';

const TEXT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  ics: 'text/calendar',
  vcf: 'text/vcard',
};

function sanitizeName(name: string): string | null {
  const base = name.trim().replace(/^.*[\\/]/, '').replace(/[^A-Za-z0-9._ -]+/g, '-').replace(/\s+/g, '-').replace(/^[.-]+/, '').slice(0, 120);
  return base && /\.[A-Za-z0-9]+$/.test(base) ? base : null;
}

function isTextual(mime: string): boolean {
  return /^text\//.test(mime) || /json|xml|svg|csv|markdown|javascript/.test(mime);
}

async function visibleFile(ctx: ToolContext, id: string): Promise<FileMeta | null> {
  const f = await ctx.deps.repos.files.get(id);
  return f && (f.campaignId === null || f.campaignId === ctx.campaign.id) ? f : null;
}

const listFiles = defineTool<Record<string, never>>({
  name: 'list_files',
  group: 'files',
  description:
    "List the files you can use: the owner's uploads about the product, images you generated, files you saved, and browser downloads. Public files have a URL anyone can open.",
  parameters: params({}),
  async run(_args, ctx) {
    const { repos, marketing } = ctx.deps;
    const [own, shared] = await Promise.all([repos.files.list({ campaignId: ctx.campaign.id }), repos.files.list({ campaignId: null })]);
    const files = [...own, ...shared].slice(-80);
    if (files.length === 0) return ok('No files yet.');
    return ok(
      files
        .map(
          (f) =>
            `[${f.id}] ${f.name} · ${f.mime} · ${Math.max(1, Math.round(f.size / 1024))} KB · ${f.kind}${f.hasText ? ' · has text' : ''}${f.isPublic ? ` · public ${marketing.fileUrl(f)}` : ''}`,
        )
        .join('\n'),
    );
  },
});

const readFile = defineTool<{ file_id: string; offset?: number; max_chars?: number }>({
  name: 'read_file',
  group: 'files',
  description: 'Read the text of a document (PDF, Word, text, CSV, JSON, HTML…) in parts of up to 5,500 characters.',
  parameters: params(
    { file_id: str('File id.'), offset: int('Character offset (default 0).'), max_chars: int('Characters to return (default and maximum 5500).') },
    ['file_id'],
  ),
  async run(args, ctx) {
    const f = await visibleFile(ctx, args.file_id);
    if (!f) return fail(`No file ${args.file_id}. Call list_files.`);
    let text = await ctx.deps.repos.files.getText(f.id);
    if (!text && isTextual(f.mime) && f.size <= 2_000_000) text = (await ctx.deps.repos.files.getData(f.id))?.toString('utf8') ?? null;
    if (!text) return ok(`${f.name} (${f.mime}) has no readable text${f.mime.startsWith('image/') ? '; it is an image' : ''}.`);
    const offset = Math.max(0, args.offset ?? 0);
    const size = Math.min(Math.max(args.max_chars ?? 5500, 200), 5500);
    const part = text.slice(offset, offset + size);
    const end = offset + part.length;
    const more = end < text.length ? `more follows — call read_file with offset ${end}` : 'end of file';
    return ok(`${f.name} — characters ${offset}-${end} of ${text.length} (${more}):\n\n${part}`);
  },
});

const saveFile = defineTool<{ name: string; content: string; public?: boolean }>({
  name: 'save_file',
  group: 'files',
  description:
    'Save a text file you wrote (markdown, CSV, JSON, HTML, plain text…): drafts, outreach lists you are allowed to keep, content calendars, reports for the owner. public=true gives it a URL anyone can open (only for material meant to be shared).',
  parameters: params(
    { name: str('File name with extension, e.g. "content-calendar.md".'), content: str('The file content.'), public: bool('Make it publicly reachable (default false).') },
    ['name', 'content'],
  ),
  async run(args, ctx) {
    const name = sanitizeName(args.name);
    if (!name) return fail('Give a file name with an extension, e.g. "notes.md".');
    const ext = name.split('.').pop()!.toLowerCase();
    const mime = TEXT_TYPES[ext];
    if (!mime) return fail(`Only text files can be saved (${Object.keys(TEXT_TYPES).join(', ')}).`);
    if (Buffer.byteLength(args.content) > 1_000_000) return fail('The content is larger than 1 MB.');
    const file = await ctx.deps.repos.files.create({
      campaignId: ctx.campaign.id,
      name,
      mime,
      kind: 'asset',
      isPublic: args.public ?? false,
      data: Buffer.from(args.content, 'utf8'),
      textExtract: args.content,
    });
    return ok(`Saved [${file.id}] ${file.name}${file.isPublic ? ` — ${ctx.deps.marketing.fileUrl(file)}` : ''}.`, {
      redactedArgs: { name: args.name, public: args.public, content: `<${args.content.length} chars>` },
    });
  },
});

export const FILE_TOOLS: AgentTool[] = [listFiles, readFile, saveFile];
