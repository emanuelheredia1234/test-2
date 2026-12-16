import type { LiveClientMessage } from '../../shared/api';
import type { BrowserControl, BrowserStatus, TabInfo } from '../../shared/types';

/**
 * The agent's "cloud computer": one Chromium (local, or remote over CDP) with a persistent login state,
 * observed through compact page snapshots, driven through the action methods below, streamed live to the
 * dashboard and shareable with the human owner ("take control").
 */

export interface PageElement {
  /** Stable for the lifetime of one snapshot; pass it to click/type/select/hover/upload. */
  index: number;
  tag: string;
  /** ARIA role or '' */
  role: string;
  /** Accessible name / visible text, trimmed. */
  name: string;
  /** Extra attributes rendered in the listing: type, placeholder, value, href, checked... */
  attrs: Record<string, string>;
  /** Centre in viewport CSS pixels. */
  x: number;
  y: number;
  inViewport: boolean;
  /** Set for inputs the agent must treat specially. */
  sensitive?: 'password' | 'payment';
  /** Visible part of the element in viewport CSS pixels (elements in the viewport only): matches a coordinate click to its element. */
  box?: { x: number; y: number; width: number; height: number };
}

export interface PageSnapshot {
  tabId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number; pageHeight: number; atBottom: boolean };
  elements: PageElement[];
  /**
   * Compact rendering of `elements` for the model, one per line, e.g.
   *   [12] <button> "Sign in"
   *   [13] <input type=email placeholder="Email" value="">
   * Elements outside the viewport are listed after a "--- below the fold ---" divider.
   */
  elementsText: string;
  /** How many interactive elements were left out of `elements` by the cap. */
  omittedElements: number;
  /** De-duplicated visible text of the main content, capped. */
  textExcerpt: string;
  /** Heuristic flags: 'captcha' | 'cookie-banner' | 'login-form' | 'dialog-open' | 'payment-form' | 'error-page'. */
  flags: string[];
  /** Things that happened since the previous snapshot: JS dialogs handled, downloads, tabs opened, crashes. */
  notices: string[];
  tabs: TabInfo[];
  /** JPEG of the viewport (exactly viewport.width x viewport.height), or null when not requested/unavailable. */
  screenshot: { mime: 'image/jpeg'; data: string; width: number; height: number } | null;
}

export interface ActionResult {
  ok: boolean;
  /** One or two sentences for the model: what happened, or why it failed and what to try instead. */
  message: string;
  /** Viewport point the action targeted, for the cursor overlay on the live view. */
  point?: { x: number; y: number };
}

export interface ClickTarget {
  /** Element index from the latest snapshot; preferred. */
  index?: number;
  /** Viewport pixel coordinates; fallback for canvases/maps and elements the snapshot missed. */
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right';
  double?: boolean;
}

export interface TypeOptions {
  /** Element index to focus first. Omit to type into whatever has focus. */
  index?: number;
  text: string;
  /** Replace the current value (default true). */
  clear?: boolean;
  /** Press Enter afterwards. */
  enter?: boolean;
  /**
   * Allow typing into payment-card fields. The loop sets this only after the owner approved a payment;
   * otherwise type() refuses with ok=false.
   */
  allowPayment?: boolean;
  /**
   * Type only when both the page and the frame that holds the target element are on one of these hosts (exact
   * match, "www." ignored; an entry "host:port" also needs that port); otherwise refuse with ok=false. Requires
   * `index`. Used for vault credentials.
   */
  onlyHosts?: string[];
  /**
   * The text is a secret (a vault password): the controller remembers it and keeps it out of later snapshots
   * (element values and names, page text) and page reads, and withholds the screenshot while it is shown in clear.
   */
  secret?: boolean;
}

export interface ScrollOptions {
  direction: 'up' | 'down' | 'left' | 'right';
  /** In viewport heights/widths; default 0.8. */
  amount?: number;
  /** Scroll inside this element (a scrollable container) instead of the page. */
  index?: number;
}

export interface UploadFile {
  name: string;
  mime: string;
  data: Buffer;
}

export interface LiveViewer {
  /** One JPEG frame of the active tab. */
  onFrame(jpeg: Buffer): void;
  onStatus(status: BrowserStatus): void;
}

export interface BrowserController {
  // ── lifecycle
  /** Launch (or connect) if not running. Safe to call before every use; concurrent calls share one launch. */
  ensureStarted(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  status(): BrowserStatus;
  /** Back up cookies/localStorage to the database (encrypted). Also done periodically and on stop. */
  saveState(): Promise<void>;
  /** Sign out of everything: wipe the profile and the stored backup, then restart. */
  clearState(): Promise<void>;

  // ── observation
  observe(opts?: { screenshot?: boolean; maxElements?: number }): Promise<PageSnapshot>;
  /** Readable text of the whole current page (not only the viewport), paginated by character offset. */
  readPage(opts?: { offset?: number; maxChars?: number }): Promise<{ url: string; title: string; text: string; totalChars: number }>;
  screenshot(opts?: { fullPage?: boolean }): Promise<{ mime: 'image/jpeg'; data: Buffer }>;

  // ── actions (indexes refer to the most recent observe())
  /** Refuses non-http(s), private-network and owner-blocked URLs. */
  navigate(url: string): Promise<ActionResult>;
  click(target: ClickTarget): Promise<ActionResult>;
  type(opts: TypeOptions): Promise<ActionResult>;
  /** Key or chord in Playwright syntax: "Enter", "Escape", "Control+A", "Shift+Tab", "ArrowDown". */
  press(keys: string): Promise<ActionResult>;
  /** Choose an <option> of a <select> by its label or value. */
  select(index: number, option: string): Promise<ActionResult>;
  scroll(opts: ScrollOptions): Promise<ActionResult>;
  hover(index: number): Promise<ActionResult>;
  back(): Promise<ActionResult>;
  forward(): Promise<ActionResult>;
  reload(): Promise<ActionResult>;
  /** Wait up to `seconds` (max 30) for the page to settle. */
  wait(seconds: number): Promise<ActionResult>;
  listTabs(): Promise<TabInfo[]>;
  newTab(url?: string): Promise<ActionResult>;
  switchTab(id: string): Promise<ActionResult>;
  closeTab(id: string): Promise<ActionResult>;
  /** Attach a file to the <input type=file> at `index` (or the file chooser that element opens). */
  upload(index: number, file: UploadFile): Promise<ActionResult>;

  // ── sharing the browser with the human
  control(): BrowserControl;
  /** 'human' pauses the agent at its next action; 'agent' hands the browser back. Emits status. */
  setControl(control: BrowserControl): void;
  /** Resolves when the agent may act (immediately if control is 'agent'); rejects when `signal` aborts. */
  waitForAgentTurn(signal?: AbortSignal): Promise<void>;
  /** Register a live viewer; frames flow while at least one viewer is attached. Returns detach. */
  addViewer(viewer: LiveViewer): () => void;
  /**
   * A message from a live viewer. 'control', 'refresh' and 'quality' are always honoured;
   * mouse/wheel/key/text/nav/tab only while control is 'human'.
   */
  handleViewerMessage(msg: LiveClientMessage): Promise<void>;
  /** Status change notifications (url/title/tabs/control/running). Returns unsubscribe. */
  onStatus(fn: (status: BrowserStatus) => void): () => void;
}
