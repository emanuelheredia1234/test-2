// A fake cloud browser: tabs with history, scroll, focus and typed text, driven by LiveClientMessage input,
// rendered to JPEG frames for /ws/live.
import { encodeJpeg } from './jpeg.mjs';
import { layoutFor, paintPage, titleFor } from './pages.mjs';
import { hex, Raster } from './raster.mjs';

const RIPPLE_MS = 700;
let tabSeq = 0;

function newTab(url) {
  return { id: `tab_${++tabSeq}`, history: [url], index: 0, scrollY: 0, values: {}, focus: null, flash: 0 };
}

const inside = (p, b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

export class FakeBrowser {
  /** @param {{ width: number, height: number, url: string, running: boolean, onStatus: () => void }} opts */
  constructor(opts) {
    this.width = opts.width;
    this.height = opts.height;
    this.running = opts.running;
    this.onStatus = opts.onStatus;
    this.tabs = [newTab(opts.url)];
    this.active = this.tabs[0].id;
    this.ripples = [];
    this.version = 1;
    this.cache = new Map();
    this.lastError = null;
  }

  get tab() {
    return this.tabs.find((t) => t.id === this.active) ?? this.tabs[0];
  }

  url(tab = this.tab) {
    return tab.history[tab.index];
  }

  layout(tab = this.tab) {
    return layoutFor(this.url(tab), this.width, this.height);
  }

  touch(statusChanged = false) {
    this.version++;
    if (statusChanged) this.onStatus();
  }

  tabsInfo() {
    return this.tabs.map((t) => ({ id: t.id, title: titleFor(this.url(t)), url: this.url(t), active: t.id === this.active }));
  }

  /** Scroll by dy, clamped to the page. */
  scrollBy(dy) {
    const tab = this.tab;
    const max = Math.max(0, this.layout().height - this.height);
    const next = Math.max(0, Math.min(max, tab.scrollY + dy));
    if (next !== tab.scrollY) {
      tab.scrollY = next;
      this.touch();
    }
  }

  ripple(x, y, color = '#0c6b66') {
    this.ripples.push({ x, y, at: Date.now(), color: hex(color) });
    this.touch();
  }

  goto(url, tab = this.tab) {
    tab.history = [...tab.history.slice(0, tab.index + 1), url];
    tab.index = tab.history.length - 1;
    tab.scrollY = 0;
    tab.values = {};
    tab.focus = null;
    this.touch(true);
  }

  click(x, y) {
    const tab = this.tab;
    const layout = this.layout();
    const sticky = layout.kind === 'site' ? y < 64 : layout.kind === 'search' ? y < 84 : false;
    const p = { x, y: sticky ? y : y + tab.scrollY };
    const input = layout.inputs.find((i) => inside(p, i));
    tab.focus = input ? input.name : null;
    const button = layout.buttons.find((b) => inside(p, b));
    if (button) this.press(button.action);
    this.touch();
  }

  press(action) {
    const tab = this.tab;
    const host = new URL(this.url().startsWith('http') ? this.url() : 'https://example.com').origin;
    if (action === 'subscribe' && tab.values.email) {
      tab.values.email = '';
      tab.flash = Date.now();
    } else if (action === 'pricing') {
      tab.scrollY = Math.max(0, this.layout().height - this.height - 200);
    } else if (action === 'login' && tab.values.email && tab.values.password) {
      this.goto(`${host}/feed`);
    }
  }

  submit() {
    const tab = this.tab;
    const kind = this.layout().kind;
    if (kind === 'search' && tab.values.q) this.goto(`https://duckduckgo.com/?q=${encodeURIComponent(tab.values.q)}`);
    else if (kind === 'login') this.press('login');
    else if (tab.focus === 'email') this.press('subscribe');
    this.touch();
  }

  typeText(text) {
    const tab = this.tab;
    if (!tab.focus) return;
    tab.values[tab.focus] = (tab.values[tab.focus] ?? '') + text;
    this.touch();
  }

  key(key) {
    const tab = this.tab;
    if (key === 'Enter') return this.submit();
    if (key === 'Tab') {
      const inputs = this.layout().inputs;
      const i = inputs.findIndex((x) => x.name === tab.focus);
      tab.focus = inputs.length ? inputs[(i + 1) % inputs.length].name : null;
    } else if (key === 'Escape') tab.focus = null;
    else if (key === 'Backspace' && tab.focus) tab.values[tab.focus] = [...(tab.values[tab.focus] ?? '')].slice(0, -1).join('');
    else if (key === 'ArrowDown') this.scrollBy(60);
    else if (key === 'ArrowUp') this.scrollBy(-60);
    else if (key.length === 1) return this.typeText(key);
    this.touch();
  }

  /** Applies one LiveClientMessage that is input (the caller checks control === 'human'). */
  input(msg) {
    switch (msg.type) {
      case 'mouse':
        if (msg.action === 'click' || msg.action === 'dblclick') {
          this.ripple(msg.x, msg.y);
          this.click(msg.x, msg.y);
        } else if (msg.action === 'down') this.ripple(msg.x, msg.y);
        return;
      case 'wheel':
        return this.scrollBy(msg.deltaY);
      case 'key':
        if (msg.action !== 'up') this.key(msg.key);
        return;
      case 'text':
        return this.typeText(msg.text);
      case 'nav':
        return this.navigate(msg);
      case 'tab':
        return this.tabAction(msg);
      default:
    }
  }

  navigate(msg) {
    const tab = this.tab;
    if (msg.action === 'goto' && msg.url) this.goto(msg.url);
    else if (msg.action === 'back' && tab.index > 0) tab.index--;
    else if (msg.action === 'forward' && tab.index < tab.history.length - 1) tab.index++;
    tab.scrollY = msg.action === 'reload' ? tab.scrollY : 0;
    this.touch(true);
  }

  tabAction(msg) {
    if (msg.action === 'new') {
      const tab = newTab(msg.url ?? 'about:blank');
      this.tabs.push(tab);
      this.active = tab.id;
    } else if (msg.action === 'switch' && this.tabs.some((t) => t.id === msg.id)) {
      this.active = msg.id;
    } else if (msg.action === 'close' && this.tabs.length > 1) {
      this.tabs = this.tabs.filter((t) => t.id !== msg.id);
      if (!this.tabs.some((t) => t.id === this.active)) this.active = this.tabs[this.tabs.length - 1].id;
    }
    this.touch(true);
  }

  /** True while something on screen is still moving (ripples, the success flash). */
  animating(now = Date.now()) {
    this.ripples = this.ripples.filter((r) => now - r.at < RIPPLE_MS);
    return this.ripples.length > 0 || now - this.tab.flash < 3000;
  }

  render(now = Date.now()) {
    const r = new Raster(this.width, this.height);
    const tab = this.tab;
    paintPage(r, {
      width: this.width,
      height: this.height,
      host: new URL(this.url().startsWith('http') ? this.url() : 'https://blank.example').host,
      state: { ...tab, flash: now - tab.flash < 3000 },
      layout: this.layout(),
    });
    for (const rp of this.ripples) {
      const t = (now - rp.at) / RIPPLE_MS;
      if (t >= 1) continue;
      r.ring(Math.round(rp.x), Math.round(rp.y), Math.round(12 + t * 22), 4, rp.color, 0.85 * (1 - t));
    }
    return r;
  }

  /** The current frame as JPEG; low qualities are also halved in size (thumbnails). Cached per version. */
  frame(quality) {
    const low = quality <= 40;
    const key = `${this.version}:${low ? 'low' : Math.round(quality / 10) * 10}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const full = this.render();
    const img = low ? full.downscale(2) : full;
    const jpeg = encodeJpeg(img.data, img.width, img.height, low ? 45 : Math.max(30, Math.min(90, quality)));
    if (this.cache.size > 8) this.cache.clear();
    this.cache.set(key, jpeg);
    return jpeg;
  }
}
