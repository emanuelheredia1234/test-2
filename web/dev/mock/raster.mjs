// Minimal RGB raster used to draw the mock browser's pages.

export function hex(color) {
  const n = Number.parseInt(color.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function mix(a, b, t) {
  return [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t));
}

/** HSL (h in degrees, s/l 0-1) to an [r, g, b] triple. */
export function hsl(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

export class Raster {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 3);
    /** Vertical offset applied to everything drawn (page scroll), and an optional clip band. */
    this.offsetY = 0;
    this.clipTop = 0;
    this.clipBottom = height;
  }

  fill(color) {
    this.rect(0, -this.offsetY, this.width, this.height, color);
  }

  rect(x, y, w, h, color, alpha = 1) {
    const top = Math.max(this.clipTop, Math.round(y + this.offsetY));
    const bottom = Math.min(this.clipBottom, Math.round(y + this.offsetY + h));
    const left = Math.max(0, Math.round(x));
    const right = Math.min(this.width, Math.round(x + w));
    if (top >= bottom || left >= right) return;
    const [r, g, b] = color;
    for (let yy = top; yy < bottom; yy++) {
      let p = (yy * this.width + left) * 3;
      for (let xx = left; xx < right; xx++, p += 3) {
        if (alpha >= 1) {
          this.data[p] = r;
          this.data[p + 1] = g;
          this.data[p + 2] = b;
        } else {
          this.data[p] += (r - this.data[p]) * alpha;
          this.data[p + 1] += (g - this.data[p + 1]) * alpha;
          this.data[p + 2] += (b - this.data[p + 2]) * alpha;
        }
      }
    }
  }

  /** Rounded rectangle; corners are cut with a circle test per row. */
  roundRect(x, y, w, h, radius, color) {
    const r = Math.min(radius, w / 2, h / 2);
    for (let row = 0; row < h; row++) {
      let inset = 0;
      const dy = row < r ? r - row - 0.5 : row >= h - r ? row - (h - r) + 0.5 : 0;
      if (dy > 0) inset = r - Math.sqrt(Math.max(0, r * r - dy * dy));
      this.rect(x + inset, y + row, w - inset * 2, 1, color);
    }
  }

  /** Outlined rectangle with a given border width. */
  frame(x, y, w, h, border, color) {
    this.rect(x, y, w, border, color);
    this.rect(x, y + h - border, w, border, color);
    this.rect(x, y, border, h, color);
    this.rect(x + w - border, y, border, h, color);
  }

  /** Ring (or disc when thickness >= radius) centred at cx, cy, blended with alpha. */
  ring(cx, cy, radius, thickness, color, alpha = 1) {
    const r2 = radius * radius;
    const inner = Math.max(0, radius - thickness);
    const i2 = inner * inner;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const d = dx * dx + dy * dy;
        if (d <= r2 && d >= i2) this.rect(cx + dx, cy + dy, 1, 1, color, alpha);
      }
    }
  }

  /** Nearest-neighbour downscale by an integer factor (cheap thumbnails). */
  downscale(factor) {
    const out = new Raster(Math.floor(this.width / factor), Math.floor(this.height / factor));
    for (let y = 0; y < out.height; y++) {
      for (let x = 0; x < out.width; x++) {
        const s = (y * factor * this.width + x * factor) * 3;
        const d = (y * out.width + x) * 3;
        out.data[d] = this.data[s];
        out.data[d + 1] = this.data[s + 1];
        out.data[d + 2] = this.data[s + 2];
      }
    }
    return out;
  }
}
