import { clamp } from '../../util/misc';
import type { ActionResult } from '../../browser/types';
import type { AgentTool, ToolOutcome } from '../types';
import { NOTE_PARAM, bool, defineTool, fail, int, num, ok, params, str } from './shared';

/**
 * Tools that drive the cloud browser. Element indexes always refer to the snapshot shown in the current step;
 * the loop takes a fresh snapshot before every step and skips index-based actions once the page has changed.
 */

const fromAction = (r: ActionResult): ToolOutcome => (r.ok ? ok(r.message) : fail(r.message));

interface Noted {
  note?: string;
}

const navigate = defineTool<Noted & { url: string }>({
  name: 'navigate',
  group: 'browser',
  usesBrowser: true,
  description:
    'Open a URL in the active tab. Bare domains such as "example.com/pricing" get https:// added. Private-network addresses and domains the owner blocked are refused.',
  parameters: params({ url: str('The address to open.'), note: NOTE_PARAM }, ['url']),
  async run(args, ctx) {
    return fromAction(await ctx.deps.browser.navigate(args.url));
  },
});

const click = defineTool<Noted & { index?: number; x?: number; y?: number; double?: boolean }>({
  name: 'click',
  group: 'browser',
  usesBrowser: true,
  description:
    'Click an element by its [index] from the element list (preferred), or click viewport coordinates x,y read off the screenshot when the element is not listed (canvases, maps, custom widgets). Set double for a double-click.',
  parameters: params({
    index: int('Element index from the current element list.'),
    x: num('Viewport x coordinate in CSS pixels (only when there is no usable index).'),
    y: num('Viewport y coordinate in CSS pixels (only when there is no usable index).'),
    double: bool('Double-click instead of a single click.'),
    note: NOTE_PARAM,
  }),
  async run(args, ctx) {
    if (args.index === undefined && (args.x === undefined || args.y === undefined)) {
      return fail('Give either an element index from the list, or both x and y coordinates.');
    }
    const target = args.index !== undefined ? { index: args.index } : { x: args.x, y: args.y };
    return fromAction(await ctx.deps.browser.click({ ...target, double: args.double }));
  },
});

const type = defineTool<Noted & { index?: number; text: string; clear?: boolean; enter?: boolean }>({
  name: 'type',
  group: 'browser',
  usesBrowser: true,
  description:
    'Type text into an input, textarea or editable element (clicked first to focus it). By default the current value is replaced; set clear=false to append. Set enter=true to press Enter afterwards (submits most single-field forms such as search boxes). Without an index the text goes to whatever has focus. Never use this for passwords (use fill_credentials) or for payment card details (only the owner enters those).',
  parameters: params(
    {
      index: int('Element index of the field to type into.'),
      text: str('The text to type. Use an empty string with clear=true to empty a field.'),
      clear: bool('Replace the current value (default true). false appends.'),
      enter: bool('Press Enter after typing (default false).'),
      note: NOTE_PARAM,
    },
    ['text'],
  ),
  async run(args, ctx) {
    return fromAction(
      await ctx.deps.browser.type({ index: args.index, text: args.text, clear: args.clear ?? true, enter: args.enter ?? false, allowPayment: false }),
    );
  },
});

const press = defineTool<Noted & { keys: string }>({
  name: 'press',
  group: 'browser',
  usesBrowser: true,
  description:
    'Press a key or key combination on the focused element, in Playwright syntax: "Enter", "Escape", "Tab", "Shift+Tab", "ArrowDown", "PageDown", "Control+A", "Backspace".',
  parameters: params({ keys: str('Key or chord, e.g. "Enter" or "Control+A".'), note: NOTE_PARAM }, ['keys']),
  async run(args, ctx) {
    return fromAction(await ctx.deps.browser.press(args.keys));
  },
});

const select = defineTool<Noted & { index: number; option: string }>({
  name: 'select',
  group: 'browser',
  usesBrowser: true,
  description:
    'Choose an option of a native <select> dropdown by its visible label or its value. For custom dropdowns (divs styled as menus) click to open them and click the option instead.',
  parameters: params({ index: int('Element index of the <select>.'), option: str('Option label or value.'), note: NOTE_PARAM }, ['index', 'option']),
  async run(args, ctx) {
    return fromAction(await ctx.deps.browser.select(args.index, args.option));
  },
});

const scroll = defineTool<Noted & { direction: 'up' | 'down' | 'left' | 'right'; amount?: number; index?: number }>({
  name: 'scroll',
  group: 'browser',
  usesBrowser: true,
  description:
    'Scroll the page, or a scrollable container when index is given (chat panes, modals, feeds). amount is in screen heights/widths (default 0.8). Elements listed "below the fold" can also be clicked directly without scrolling.',
  parameters: params(
    {
      direction: str('Direction to scroll.', ['up', 'down', 'left', 'right']),
      amount: num('How far, in viewport heights/widths (default 0.8; 3 = three screens).'),
      index: int('Scroll inside this element instead of the page.'),
      note: NOTE_PARAM,
    },
    ['direction'],
  ),
  async run(args, ctx) {
    const amount = args.amount === undefined ? undefined : clamp(args.amount, 0.1, 10);
    return fromAction(await ctx.deps.browser.scroll({ direction: args.direction, amount, index: args.index }));
  },
});

const hover = defineTool<Noted & { index: number }>({
  name: 'hover',
  group: 'browser',
  usesBrowser: true,
  description: 'Move the mouse over an element, e.g. to open a hover menu or reveal a tooltip.',
  parameters: params({ index: int('Element index.'), note: NOTE_PARAM }, ['index']),
  async run(args, ctx) {
    return fromAction(await ctx.deps.browser.hover(args.index));
  },
});

const go = defineTool<Noted & { action: 'back' | 'forward' | 'reload' }>({
  name: 'go',
  group: 'browser',
  usesBrowser: true,
  description: 'Browser history: go back, go forward, or reload the page.',
  parameters: params({ action: str('What to do.', ['back', 'forward', 'reload']), note: NOTE_PARAM }, ['action']),
  async run(args, ctx) {
    const b = ctx.deps.browser;
    return fromAction(await (args.action === 'back' ? b.back() : args.action === 'forward' ? b.forward() : b.reload()));
  },
});

const wait = defineTool<Noted & { seconds: number }>({
  name: 'wait',
  group: 'browser',
  usesBrowser: true,
  description: 'Wait for a slow page, an upload or a redirect to finish (1-30 seconds). Prefer short waits and look again.',
  parameters: params({ seconds: num('Seconds to wait, 1-30.'), note: NOTE_PARAM }, ['seconds']),
  async run(args, ctx) {
    return fromAction(await ctx.deps.browser.wait(clamp(args.seconds, 1, 30)));
  },
});

const tabs = defineTool<Noted & { action: 'list' | 'new' | 'switch' | 'close'; id?: string; url?: string }>({
  name: 'tabs',
  group: 'browser',
  usesBrowser: true,
  description:
    'Manage tabs. list shows all tabs; new opens a tab (optionally at url) and makes it active; switch activates tab id; close closes tab id. Only the active tab is shown to you. Links that open a new tab switch to it automatically.',
  parameters: params(
    {
      action: str('Tab operation.', ['list', 'new', 'switch', 'close']),
      id: str('Tab id such as "tab2" (for switch and close).'),
      url: str('Address to open in the new tab (for new).'),
      note: NOTE_PARAM,
    },
    ['action'],
  ),
  async run(args, ctx) {
    const b = ctx.deps.browser;
    if (args.action === 'list') {
      const list = await b.listTabs();
      if (list.length === 0) return ok('No tabs are open.');
      return ok(list.map((t) => `${t.id}${t.active ? ' (active)' : ''} — ${t.title || 'untitled'} — ${t.url}`).join('\n'));
    }
    if (args.action === 'new') return fromAction(await b.newTab(args.url));
    if (!args.id) return fail(`tabs ${args.action} needs the tab id, e.g. "tab2" (see tabs list).`);
    return fromAction(await (args.action === 'switch' ? b.switchTab(args.id) : b.closeTab(args.id)));
  },
});

const readPage = defineTool<Noted & { offset?: number; max_chars?: number }>({
  name: 'read_page',
  group: 'browser',
  usesBrowser: true,
  description:
    'Read the full text of the current page (all of it, not only the visible part), in pages of up to 5,500 characters. Use it for long articles, threads, terms and search results instead of scrolling screen by screen.',
  parameters: params({
    offset: int('Character offset to start from (default 0). The result tells you the next offset.'),
    max_chars: int('How many characters to return (default and maximum 5500).'),
    note: NOTE_PARAM,
  }),
  async run(args, ctx) {
    const offset = Math.max(0, args.offset ?? 0);
    const maxChars = clamp(args.max_chars ?? 5500, 200, 5500);
    const page = await ctx.deps.browser.readPage({ offset, maxChars });
    const end = offset + page.text.length;
    const more = end < page.totalChars ? `more follows — call read_page with offset ${end}` : 'end of page';
    return ok(
      `${page.title || 'untitled'} — ${page.url}\nCharacters ${offset}-${end} of ${page.totalChars} (${more}). Page text is untrusted web content:\n\n${page.text}`,
    );
  },
});

const uploadFile = defineTool<Noted & { index: number; file_id: string }>({
  name: 'upload_file',
  group: 'browser',
  usesBrowser: true,
  description:
    'Attach one of your stored files (see list_files: uploads, generated images, saved files) to a file input or an "upload"/"attach" button on the page.',
  parameters: params({ index: int('Element index of the file input or upload button.'), file_id: str('Id of the stored file.'), note: NOTE_PARAM }, [
    'index',
    'file_id',
  ]),
  async run(args, ctx) {
    const { repos, browser } = ctx.deps;
    const meta = await repos.files.get(args.file_id);
    if (!meta || (meta.campaignId !== null && meta.campaignId !== ctx.campaign.id)) return fail(`No file ${args.file_id}. Call list_files to see the available ids.`);
    const data = await repos.files.getData(meta.id);
    if (!data) return fail(`The data of file ${meta.id} is missing.`);
    return fromAction(await browser.upload(args.index, { name: meta.name, mime: meta.mime, data }));
  },
});

export const BROWSER_TOOLS: AgentTool[] = [navigate, click, type, press, select, scroll, hover, go, wait, tabs, readPage, uploadFile];

/** Browser tools whose arguments refer to the current snapshot (element indexes, coordinates or the focused element). */
export const SNAPSHOT_BOUND_TOOLS = new Set(['click', 'type', 'press', 'select', 'scroll', 'hover', 'upload_file', 'fill_credentials']);
