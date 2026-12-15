// Wireframe "web pages" for the mock browser: a layout (hit targets) plus a painter per page kind.
import { hex, hsl, mix } from './raster.mjs';

const INK = hex('#1f2328');
const MUTED = hex('#8c959f');
const LINE = hex('#d8dee4');
const WHITE = [255, 255, 255];
const GOOD = hex('#1a7f37');

const HUES = { 'sproutplanner.example': 140, 'reddit.com': 16, 'instagram.com': 330, 'pinterest.com': 352 };

function hueOf(host) {
  if (HUES[host] !== undefined) return HUES[host];
  let h = 0;
  for (const ch of host) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

export function pageKind(url) {
  if (!url || url === 'about:blank') return 'blank';
  if (/duckduckgo\.com|[?&]q=/.test(url)) return 'search';
  if (/login|signin|sign-in|auth/.test(url)) return 'login';
  return 'site';
}

export function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url || '';
  }
}

export function titleFor(url) {
  const kind = pageKind(url);
  const host = hostOf(url);
  if (kind === 'blank') return 'New tab';
  if (kind === 'search') {
    const q = (() => {
      try {
        return new URL(url).searchParams.get('q') ?? '';
      } catch {
        return '';
      }
    })();
    return `${q || 'Search'} at DuckDuckGo`;
  }
  if (kind === 'login') return `Sign in · ${host}`;
  const name = host.split('.')[0] ?? host;
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}: plan, grow and sell`;
}

/** Hit targets in page coordinates, and the scrollable height, for a page of the given width. */
export function layoutFor(url, width, height) {
  const kind = pageKind(url);
  if (kind === 'login') {
    const x0 = Math.round(width / 2 - 200);
    return {
      kind,
      height,
      inputs: [
        { name: 'email', x: x0 + 32, y: 262, w: 336, h: 48, secret: false },
        { name: 'password', x: x0 + 32, y: 342, w: 336, h: 48, secret: true },
      ],
      buttons: [{ action: 'login', x: x0 + 32, y: 422, w: 336, h: 48 }],
    };
  }
  if (kind === 'search') {
    return { kind, height: 1700, inputs: [{ name: 'q', x: 160, y: 20, w: 620, h: 44, secret: false }], buttons: [] };
  }
  if (kind === 'blank') return { kind, height, inputs: [], buttons: [] };
  return {
    kind,
    height: 2060,
    inputs: [{ name: 'email', x: 64, y: 372, w: 340, h: 50, secret: false }],
    buttons: [
      { action: 'subscribe', x: 414, y: 372, w: 156, h: 50 },
      { action: 'pricing', x: width - 156, y: 14, w: 124, h: 36 },
    ],
  };
}

function bars(r, x, y, widths, h, gap, color) {
  widths.forEach((w, i) => r.rect(x, y + i * (h + gap), w, h, color));
}

function drawInput(r, input, value, focused, accent) {
  r.roundRect(input.x - 1, input.y - 1, input.w + 2, input.h + 2, 9, focused ? accent : LINE);
  r.roundRect(input.x + 1, input.y + 1, input.w - 2, input.h - 2, 8, WHITE);
  const cy = input.y + input.h / 2;
  let cx = input.x + 16;
  const max = Math.floor((input.w - 40) / 11);
  const shown = [...value].slice(-max);
  if (!shown.length && !focused) r.rect(cx, cy - 4, Math.min(160, input.w - 40), 8, hex('#c9d1d9'));
  for (const ch of shown) {
    if (input.secret) r.ring(cx + 4, cy, 4, 4, INK);
    else if (ch !== ' ') r.roundRect(cx, cy - 7, 8, /[a-z]/.test(ch) ? 12 : 14, 2, INK);
    cx += 11;
  }
  if (focused) r.rect(cx + 1, cy - 11, 2, 22, accent);
}

function paintSite(r, ctx) {
  const { width: W, host, state, layout } = ctx;
  const h = hueOf(host);
  const accent = hsl(h, 0.55, 0.38);
  const tint = hsl(h, 0.5, 0.96);
  r.fill(WHITE);
  r.rect(0, 64, W, 540, tint);
  bars(r, 64, 150, [Math.min(560, W / 2 - 80), Math.min(440, W / 2 - 160)], 36, 14, INK);
  bars(r, 64, 268, [Math.min(500, W / 2 - 100), Math.min(470, W / 2 - 110), Math.min(330, W / 2 - 200)], 10, 14, MUTED);
  drawInput(r, layout.inputs[0], state.values.email ?? '', state.focus === 'email', accent);
  const sub = layout.buttons[0];
  r.roundRect(sub.x, sub.y, sub.w, sub.h, 9, accent);
  r.rect(sub.x + 34, sub.y + 21, sub.w - 68, 8, WHITE);
  if (state.flash) {
    r.roundRect(64, 440, 506, 44, 8, mix(GOOD, WHITE, 0.85));
    r.ring(88, 462, 9, 9, GOOD);
    r.rect(108, 458, 240, 8, GOOD);
  }
  const art = { x: Math.round(W / 2 + 40), y: 118, w: Math.round(W / 2 - 104), h: 400 };
  r.roundRect(art.x, art.y, art.w, art.h, 18, hsl(h, 0.45, 0.82));
  r.ring(art.x + art.w - 90, art.y + 90, 42, 42, hsl((h + 40) % 360, 0.8, 0.7));
  r.roundRect(art.x + 30, art.y + 250, art.w - 60, 120, 14, hsl(h, 0.4, 0.62));
  r.roundRect(art.x + 70, art.y + 200, art.w / 2, 90, 14, hsl(h, 0.45, 0.5));

  r.rect(W / 2 - 170, 680, 340, 22, INK);
  r.rect(W / 2 - 220, 718, 440, 10, MUTED);
  const cardW = Math.round((W - 64 * 2 - 48) / 3);
  for (let i = 0; i < 3; i++) {
    const x = 64 + i * (cardW + 24);
    r.roundRect(x, 770, cardW, 250, 14, LINE);
    r.roundRect(x + 1, 771, cardW - 2, 248, 13, WHITE);
    r.ring(x + 44, 818, 20, 20, hsl((h + i * 25) % 360, 0.5, 0.9));
    r.ring(x + 44, 818, 8, 8, accent);
    bars(r, x + 24, 864, [cardW * 0.55], 14, 0, INK);
    bars(r, x + 24, 900, [cardW * 0.8, cardW * 0.74, cardW * 0.5], 8, 12, MUTED);
  }
  r.rect(0, 1080, W, 300, hsl(h, 0.3, 0.93));
  bars(r, W / 2 - 300, 1160, [600, 560, 420], 14, 16, mix(INK, WHITE, 0.25));
  r.ring(W / 2 - 24, 1290, 22, 22, hsl(h, 0.35, 0.7));
  r.rect(W / 2 + 8, 1284, 120, 10, MUTED);
  const px = Math.round(W / 2 - 220);
  r.roundRect(px, 1440, 440, 380, 18, LINE);
  r.roundRect(px + 1, 1441, 438, 378, 17, WHITE);
  r.rect(px + 40, 1486, 140, 12, MUTED);
  r.rect(px + 40, 1516, 120, 40, INK);
  bars(r, px + 40, 1590, [300, 260, 280, 220], 9, 16, MUTED);
  r.roundRect(px + 40, 1740, 360, 48, 9, accent);
  r.rect(0, 1880, W, 180, hex('#24292f'));
  bars(r, 64, 1920, [140, 110, 120], 8, 16, hex('#6e7781'));

  // Sticky header and scrollbar, drawn last so content scrolls underneath.
  r.offsetY = 0;
  r.rect(0, 0, W, 64, WHITE);
  r.rect(0, 63, W, 1, LINE);
  r.roundRect(32, 18, 28, 28, 7, accent);
  r.rect(70, 27, 110, 11, INK);
  for (let i = 0; i < 3; i++) r.rect(W - 470 + i * 96, 28, 64, 8, MUTED);
  const cta = layout.buttons[1];
  r.roundRect(cta.x, cta.y, cta.w, cta.h, 8, accent);
  r.rect(cta.x + 28, cta.y + 15, cta.w - 56, 6, WHITE);
}

function paintLogin(r, ctx) {
  const { width: W, height: H, host, state, layout } = ctx;
  const accent = hsl(hueOf(host), 0.55, 0.4);
  r.fill(hex('#f3f4f6'));
  const x0 = Math.round(W / 2 - 200);
  r.roundRect(x0 - 1, 119, 402, Math.min(442, H - 140), 16, LINE);
  r.roundRect(x0, 120, 400, Math.min(440, H - 142), 15, WHITE);
  r.ring(W / 2, 166, 22, 22, accent);
  r.rect(W / 2 - 90, 204, 180, 14, INK);
  r.rect(W / 2 - 120, 230, 240, 8, MUTED);
  for (const input of layout.inputs) drawInput(r, input, state.values[input.name] ?? '', state.focus === input.name, accent);
  const b = layout.buttons[0];
  r.roundRect(b.x, b.y, b.w, b.h, 9, accent);
  r.rect(b.x + b.w / 2 - 40, b.y + 20, 80, 8, WHITE);
  r.rect(W / 2 - 80, 500, 160, 8, accent);
}

function paintSearch(r, ctx) {
  const { width: W, state, layout } = ctx;
  const accent = hex('#de5833');
  r.fill(WHITE);
  for (let i = 0; i < 9; i++) {
    const y = 120 + i * 160;
    r.rect(160, y, 200, 8, hex('#1a7f37'));
    r.rect(160, y + 22, Math.min(560, W - 260), 16, hex('#0969da'));
    bars(r, 160, y + 54, [Math.min(620, W - 220), Math.min(540, W - 300)], 8, 12, MUTED);
  }
  r.offsetY = 0;
  r.rect(0, 0, W, 84, WHITE);
  r.rect(0, 83, W, 1, LINE);
  r.ring(100, 42, 22, 22, accent);
  drawInput(r, layout.inputs[0], state.values.q ?? '', state.focus === 'q', accent);
}

/** Paints the page for a tab at its scroll position, then the click ripples and a scrollbar. */
export function paintPage(r, ctx) {
  r.offsetY = -ctx.state.scrollY;
  if (ctx.layout.kind === 'login') paintLogin(r, ctx);
  else if (ctx.layout.kind === 'search') paintSearch(r, ctx);
  else if (ctx.layout.kind === 'site') paintSite(r, ctx);
  else {
    r.fill(WHITE);
    r.offsetY = 0;
    r.rect(ctx.width / 2 - 60, ctx.height / 2 - 4, 120, 8, LINE);
  }
  r.offsetY = 0;
  const { height: H, layout, state } = ctx;
  if (layout.height > H) {
    const thumb = Math.max(40, (H / layout.height) * H);
    const top = (state.scrollY / (layout.height - H)) * (H - thumb);
    r.roundRect(ctx.width - 9, top + 2, 6, thumb - 4, 3, hex('#afb8c1'));
  }
}
