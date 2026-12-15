// Baseline JPEG encoder (YCbCr 4:2:0, standard Annex K tables) so the mock live view can send real frames
// without an image library. Input is packed RGB (3 bytes per pixel).

const ZIGZAG = [
  0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42, 3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60, 21, 34, 37, 47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58,
  62, 63,
];

const STD_LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87,
  80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92,
  95, 98, 112, 100, 103, 99,
];
const STD_CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99,
  99, 99, ...new Array(32).fill(99),
];

const DC_LUMA_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_CHROMA_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_LUMA_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_CHROMA_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];

const AC_LUMA_HEAD = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32,
  0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a,
];
const AC_CHROMA_HEAD = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81,
  0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1,
];

/**
 * The 162 AC symbols: the hand-ordered most frequent ones first, then every remaining (run, size) pair in
 * ascending order. Any permutation is a valid table; frequency order just keeps frames small.
 */
function acValues(head) {
  const all = [0x00, 0xf0];
  for (let run = 0; run < 16; run++) for (let size = 1; size <= 10; size++) all.push((run << 4) | size);
  const rest = all.filter((s) => !head.includes(s)).sort((a, b) => a - b);
  return [...head, ...rest];
}

const AC_LUMA_VALUES = acValues(AC_LUMA_HEAD);
const AC_CHROMA_VALUES = acValues(AC_CHROMA_HEAD);

function buildCodes(bits, values) {
  const codes = new Map();
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) codes.set(values[k++], [code++, len]);
    code <<= 1;
  }
  return codes;
}

const TABLES = {
  dcY: buildCodes(DC_LUMA_BITS, DC_VALUES),
  acY: buildCodes(AC_LUMA_BITS, AC_LUMA_VALUES),
  dcC: buildCodes(DC_CHROMA_BITS, DC_VALUES),
  acC: buildCodes(AC_CHROMA_BITS, AC_CHROMA_VALUES),
};

function scaledTable(base, quality) {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const scale = q < 50 ? 5000 / q : 200 - q * 2;
  return base.map((v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
}

// cos((2x+1)uπ/16) · C(u)/2, so a 2-D DCT is two passes of 8×8 multiplies.
const COS = new Float64Array(64);
for (let u = 0; u < 8; u++) {
  for (let x = 0; x < 8; x++) COS[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.n = 0;
  }
  write(code, len) {
    this.acc = (this.acc << len) | (code & ((1 << len) - 1));
    this.n += len;
    while (this.n >= 8) {
      const byte = (this.acc >> (this.n - 8)) & 0xff;
      this.bytes.push(byte);
      if (byte === 0xff) this.bytes.push(0);
      this.n -= 8;
    }
    this.acc &= (1 << this.n) - 1;
  }
  flush() {
    if (this.n > 0) this.write((1 << (8 - this.n)) - 1, 8 - this.n);
  }
}

function category(v) {
  let a = Math.abs(v);
  let n = 0;
  while (a > 0) {
    n++;
    a >>= 1;
  }
  return n;
}

const tmp = new Float64Array(64);
const coef = new Float64Array(64);
const zz = new Int32Array(64);

function encodeBlock(block, qtable, prevDc, dc, ac, out) {
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += block[y * 8 + x] * COS[u * 8 + x];
      tmp[y * 8 + u] = s;
    }
  }
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS[v * 8 + y];
      coef[v * 8 + u] = s;
    }
  }
  for (let i = 0; i < 64; i++) zz[ZIGZAG[i]] = Math.round(coef[i] / qtable[i]);

  const diff = zz[0] - prevDc;
  const dcCat = category(diff);
  const [dcCode, dcLen] = dc.get(dcCat);
  out.write(dcCode, dcLen);
  if (dcCat) out.write(diff < 0 ? diff + (1 << dcCat) - 1 : diff, dcCat);

  let end = 63;
  while (end > 0 && zz[end] === 0) end--;
  let run = 0;
  for (let i = 1; i <= end; i++) {
    const v = zz[i];
    if (v === 0) {
      run++;
      continue;
    }
    while (run > 15) {
      const [c, l] = ac.get(0xf0);
      out.write(c, l);
      run -= 16;
    }
    const cat = category(v);
    const [c, l] = ac.get((run << 4) | cat);
    out.write(c, l);
    out.write(v < 0 ? v + (1 << cat) - 1 : v, cat);
    run = 0;
  }
  if (end < 63) {
    const [c, l] = ac.get(0x00);
    out.write(c, l);
  }
  return zz[0];
}

function segment(marker, payload) {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...payload];
}

function headers(width, height, qY, qC) {
  const inZigzag = (q) => Array.from({ length: 64 }, (_, z) => q[ZIGZAG.indexOf(z)]);
  const dqt = [0x00, ...inZigzag(qY), 0x01, ...inZigzag(qC)];
  const sof = [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const dht = [
    0x00, ...DC_LUMA_BITS, ...DC_VALUES,
    0x10, ...AC_LUMA_BITS, ...AC_LUMA_VALUES,
    0x01, ...DC_CHROMA_BITS, ...DC_VALUES,
    0x11, ...AC_CHROMA_BITS, ...AC_CHROMA_VALUES,
  ];
  const sos = [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0];
  const jfif = [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  return [0xff, 0xd8, ...segment(0xe0, jfif), ...segment(0xdb, dqt), ...segment(0xc0, sof), ...segment(0xc4, dht), ...segment(0xda, sos)];
}

/** Encodes packed RGB pixels as a baseline JPEG. `quality` is 1-100 (IJG scale). */
export function encodeJpeg(rgb, width, height, quality = 70) {
  const qY = scaledTable(STD_LUMA_Q, quality);
  const qC = scaledTable(STD_CHROMA_Q, quality);
  const n = width * height;
  const Y = new Float32Array(n);
  const Cb = new Float32Array(n);
  const Cr = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const r = rgb[p];
    const g = rgb[p + 1];
    const b = rgb[p + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
    Cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
    Cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
  }
  const out = new BitWriter();
  const block = new Float64Array(64);
  let dcY = 0;
  let dcCb = 0;
  let dcCr = 0;
  const at = (x, y) => Math.min(height - 1, y) * width + Math.min(width - 1, x);

  for (let my = 0; my < height; my += 16) {
    for (let mx = 0; mx < width; mx += 16) {
      for (const [ox, oy] of [[0, 0], [8, 0], [0, 8], [8, 8]]) {
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) block[y * 8 + x] = Y[at(mx + ox + x, my + oy + y)];
        dcY = encodeBlock(block, qY, dcY, TABLES.dcY, TABLES.acY, out);
      }
      for (const [plane, which] of [[Cb, 0], [Cr, 1]]) {
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            const sx = mx + x * 2;
            const sy = my + y * 2;
            block[y * 8 + x] = (plane[at(sx, sy)] + plane[at(sx + 1, sy)] + plane[at(sx, sy + 1)] + plane[at(sx + 1, sy + 1)]) / 4;
          }
        }
        if (which === 0) dcCb = encodeBlock(block, qC, dcCb, TABLES.dcC, TABLES.acC, out);
        else dcCr = encodeBlock(block, qC, dcCr, TABLES.dcC, TABLES.acC, out);
      }
    }
  }
  out.flush();
  return Buffer.from([...headers(width, height, qY, qC), ...out.bytes, 0xff, 0xd9]);
}
