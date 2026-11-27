// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Pipeline per instance:
//   1. Decode the input PNG with our own decoder.
//   2. Analyse the pixels: opacity, greyness, distinct colours (<=256), a
//      single fully-transparent key colour usable through tRNS.
//   3. Build candidate forms (palette by count / by luminance, grey,
//      grey+alpha, RGB, RGBA, with a tRNS key where it holds exactly),
//      screen them with per-row minimum-sum filtering and zlib level 6.
//   4. Re-filter the winning form per row by true deflate cost (brute
//      force: each of the five filters compressed at level 4 after the
//      32 KiB already written), then compress with our own optimal-parse
//      deflate (zopfli-style: hash-chain LZ77, dynamic-programming parse,
//      dynamic Huffman, two cost iterations), falling back to zlib level 9
//      when it is smaller.
//   5. Write the winner as a PNG holding only IHDR/PLTE/tRNS/IDAT/IEND.
//
// Deterministic: every budget is a fixed amount of work, never the clock.
// Node built-ins only. main.ts runs as `node /bot/main.ts` on Node 22.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG out
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any PNG the contest accepts into RGBA (width x height x 4). */
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([c, count]) => ({
      r: (c >>> 24) & 0xff,
      g: (c >>> 16) & 0xff,
      b: (c >>> 8) & 0xff,
      a: c & 0xff,
      word: c,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/** One fully-transparent value usable as a tRNS key, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(c);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Filtered data: each row behind the filter type with the least signed sum. */
function filterMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    raw[y * (stride + 1)] = type;
    raw.set(trial[type], y * (stride + 1) + 1);
  }
  return raw;
}

/** Filtered data with one fixed filter type for every row. */
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

/**
 * Brute-force per-row filter choice: each of the five filters is compressed
 * at level 4 after the 32 KiB already written, and the smallest wins.
 * (The scale compressor's 'brute' choice.)
 */
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => {
    const row = new Uint8Array(stride + 1);
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- deflate
// Optimal-parse deflate in the manner of zopfli, written from the RFC 1951
// tables: hash-chain LZ77, a dynamic-programming parse over literal/match
// costs, and dynamic Huffman blocks (with a fixed-Huffman block when the
// tree would cost more). Two cost iterations: fixed costs first, then the
// costs of the trees the first parse's frequencies build. All budgets are
// fixed amounts of work (block size, chain length, candidate lengths), so
// two runs write identical bytes.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Int16Array(259);
const LEN_EXT = new Int16Array(259);
for (let c = 0; c < 29; c++) {
  const next = c === 28 ? 259 : LEN_BASE[c + 1];
  for (let l = LEN_BASE[c]; l < next; l++) {
    LEN_CODE[l] = c;
    LEN_EXT[l] = LEN_EXTRA[c];
  }
}
const DIST_CODE = new Int16Array(32769);
const DIST_EXT = new Int16Array(32769);
for (let c = 0; c < 30; c++) {
  const next = c === 29 ? 32769 : DIST_BASE[c + 1];
  for (let d = DIST_BASE[c]; d < next; d++) {
    DIST_CODE[d] = c;
    DIST_EXT[d] = DIST_EXTRA[c];
  }
}

const FIXED_LIT_LEN = new Int16Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Int16Array(30).fill(5);

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  putBits(v, n) {
    if (n === 0) return;
    this.bitbuf += v * (2 ** this.bitcnt);
    this.bitcnt += n;
    while (this.bitcnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = Math.floor(this.bitbuf / 256);
      this.bitcnt -= 8;
    }
  }
  finish() {
    if (this.bitcnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

/**
 * Length-limited Huffman code lengths from frequencies, by the boundary
 * package-merge algorithm (Moffat & Katajainen): the lists pair adjacent
 * items and merge with the sorted frequencies, and a symbol's length is
 * how many of the 2n-2 smallest items of the final list contain it. The
 * result is a complete code (Kraft sum exactly 1) with no length over
 * maxLen. Falls back to a complete balanced code if anything is off.
 */
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Int16Array(n);
  const nz = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) nz.push(s);
  const m = nz.length;
  if (m === 0) return lengths;
  if (m === 1) {
    lengths[nz[0]] = 1;
    return lengths;
  }
  const order = nz.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  // Node pool: leaves first (node ids 0..m-1, in ascending-weight order),
  // then packages. Each node: weight, left/right child ids, symbol (-1).
  const w = [];
  const left = [];
  const right = [];
  const sym = [];
  const newNode = (weight, l, r, s) => {
    w.push(weight);
    left.push(l);
    right.push(r);
    sym.push(s);
    return w.length - 1;
  };
  for (const s of order) newNode(freq[s], -1, -1, s);
  let cur = order.map((_, i) => i);
  for (let level = 1; level <= maxLen; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      const a = cur[i];
      const b = cur[i + 1];
      packaged.push(newNode(w[a] + w[b], a, b, -1));
    }
    if (cur.length % 2 === 1) {
      const carry = cur[cur.length - 1];
      let pos = packaged.length;
      while (pos > 0 && w[packaged[pos - 1]] > w[carry]) pos--;
      packaged.splice(pos, 0, carry);
    }
    const merged = [];
    let i = 0;
    let j = 0;
    while (i < packaged.length && j < m) {
      if (w[packaged[i]] <= w[j]) merged.push(packaged[i++]);
      else merged.push(j++);
    }
    while (i < packaged.length) merged.push(packaged[i++]);
    while (j < m) merged.push(j++);
    cur = merged;
  }
  const take = Math.min(2 * m - 2, cur.length);
  for (let t = 0; t < take; t++) {
    const stack = [cur[t]];
    while (stack.length > 0) {
      const id = stack.pop();
      if (sym[id] >= 0) lengths[sym[id]]++;
      else {
        stack.push(left[id]);
        stack.push(right[id]);
      }
    }
  }
  // Verify: a complete code, no length over maxLen; else balanced fallback.
  let kraft = 0;
  let total = 0;
  let mx = 0;
  for (const s of nz) {
    if (lengths[s] === 0) {
      total = -1;
      break;
    }
    kraft += 1 / 2 ** lengths[s];
    total++;
    if (lengths[s] > mx) mx = lengths[s];
  }
  if (total !== m || mx > maxLen || Math.abs(kraft - 1) > 1e-9) {
    const L = Math.ceil(Math.log2(m));
    const short = 2 ** L - m; // symbols at length L-1
    const byFreq = nz.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    for (let k = 0; k < byFreq.length; k++) lengths[byFreq[k]] = k < short ? L - 1 : L;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths, plus their bit-reversed forms. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  const blCount = new Int32Array(16);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) {
      blCount[l]++;
      if (l > maxLen) maxLen = l;
    }
  }
  const codes = new Int32Array(n);
  const rev = new Int32Array(n);
  let code = 0;
  const next = new Int32Array(maxLen + 1);
  for (let len = 1; len <= maxLen; len++) {
    code = (code + blCount[len - 1]) << 1;
    next[len] = code;
  }
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) {
      const c = next[l]++;
      codes[s] = c;
      let r = 0;
      for (let i = 0; i < l; i++) r = (r << 1) | ((c >> i) & 1);
      rev[s] = r;
    }
  }
  return { codes, rev, maxLen };
}

const FIXED_LIT = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST = canonicalCodes(FIXED_DIST_LEN);

/** Cost tables (in 1/16 bit) from literal and distance code lengths. */
function costTables(litLens, distLens) {
  const litCost = new Int32Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLens[s] * 16;
  const lenCost = new Int32Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = litCost[257 + LEN_CODE[L]] + LEN_EXT[L] * 16;
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLens[DIST_CODE[d]] * 16 + DIST_EXT[d] * 16;
  return { litCost, lenCost, distCost };
}

const BLOCK = 262144;
const MAX_CHAIN = 96;
const NICE_LEN = 64;

/** Hash-chain LZ77 over data[start, end): best match length/distance per position.
 * Two matches are kept: the longest, and the nearest one of length >= 3
 * (a short match nearby is often cheaper than a long one far away). */
function lz77(data, start, end, lenArr, distArr, lenArr2, distArr2) {
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(end - start).fill(-1);
  const n = end - start;
  for (let i = 0; i < n; i++) {
    if (i + 3 > n) continue;
    const d0 = data[start + i];
    const d1 = data[start + i + 1];
    const d2 = data[start + i + 2];
    let h = (d0 * 31 + d1) * 31 + d2;
    h = (h ^ (h >>> 11)) & 32767;
    let j = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let nearLen = 0;
    let nearDist = 0;
    let count = 0;
    const maxLen = Math.min(258, n - i);
    while (j >= 0 && count < MAX_CHAIN) {
      const dist = i - j;
      if (dist > 32768) break;
      const js = start + j;
      const is = start + i;
      let len = 0;
      while (len < maxLen && data[js + len] === data[is + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= NICE_LEN) break;
      }
      if (nearDist === 0 && len >= 3) {
        nearLen = len;
        nearDist = dist;
      }
      j = prev[j];
      count++;
    }
    if (bestLen >= 3) {
      lenArr[i] = bestLen;
      distArr[i] = bestDist;
    }
    if (nearLen >= 3 && nearDist !== bestDist) {
      lenArr2[i] = nearLen;
      distArr2[i] = nearDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
}

/**
 * The cheapest parse of data[start, end) under the given costs: at every
 * position the literal, or one of a few match lengths around the best match.
 * Returns the symbol sequence and its frequencies.
 */
function optimalParse(data, start, end, lenArr, distArr, lenArr2, distArr2, litCost, lenCost, distCost) {
  const n = end - start;
  const INF = 1 << 30;
  const dp = new Int32Array(n + 1).fill(INF);
  const prevLen = new Int16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === INF) continue;
    let c = base + litCost[data[start + i]];
    if (c < dp[i + 1]) {
      dp[i + 1] = c;
      prevLen[i + 1] = 0;
    }
    const tryMatch = (bl, dist) => {
      const dc = distCost[dist];
      const tryLen = (L) => {
        const nc = base + lenCost[L] + dc;
        if (nc < dp[i + L]) {
          dp[i + L] = nc;
          prevLen[i + L] = L;
          prevDist[i + L] = dist;
        }
      };
      if (bl <= 40) {
        for (let L = 3; L <= bl; L++) tryLen(L);
      } else {
        for (let L = 3; L <= 8; L++) tryLen(L);
        const h = bl >> 1;
        if (h >= 9 && h !== bl - 2 && h !== bl - 1) tryLen(h);
        tryLen(bl - 2);
        tryLen(bl - 1);
        tryLen(bl);
      }
    };
    if (lenArr[i] >= 3) tryMatch(lenArr[i], distArr[i]);
    if (lenArr2[i] >= 3) tryMatch(lenArr2[i], distArr2[i]);
  }
  const types = [];
  const v1 = [];
  const v2 = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let extraLenBits = 0;
  let extraDistBits = 0;
  let i = n;
  while (i > 0) {
    const L = prevLen[i];
    if (L === 0) {
      const b = data[start + i - 1];
      types.push(0);
      v1.push(b);
      v2.push(0);
      litFreq[b]++;
      i--;
    } else {
      const d = prevDist[i];
      types.push(1);
      v1.push(L);
      v2.push(d);
      litFreq[257 + LEN_CODE[L]]++;
      distFreq[DIST_CODE[d]]++;
      extraLenBits += LEN_EXT[L];
      extraDistBits += DIST_EXT[d];
      i -= L;
    }
  }
  types.reverse();
  v1.reverse();
  v2.reverse();
  litFreq[256]++;
  return { types, v1, v2, litFreq, distFreq, extraLenBits, extraDistBits };
}

/** Bits the parsed symbols cost under literal/distances lengths (excl. header). */
function symbolBits(parsed, litLens, distLens) {
  let bits = parsed.extraLenBits + parsed.extraDistBits;
  for (let s = 0; s < 288; s++) bits += parsed.litFreq[s] * litLens[s];
  for (let d = 0; d < 30; d++) bits += parsed.distFreq[d] * distLens[d];
  return bits;
}

/** The dynamic header's shape: trimmed counts, RLE of the code lengths, its Huffman code. */
function dynamicHeaderInfo(litLens, distLens) {
  let hlit = 257;
  for (let s = 287; s >= 257; s--) {
    if (litLens[s] > 0) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 29; s >= 0; s--) {
    if (distLens[s] > 0) {
      hdist = s + 1;
      break;
    }
  }
  const total = hlit + hdist;
  const getLen = (idx) => (idx < hlit ? litLens[idx] : distLens[idx - hlit]);
  const rle = [];
  let i = 0;
  while (i < total) {
    const v = getLen(i);
    let run = 1;
    while (i + run < total && getLen(i + run) === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rle.push([18, take - 11]);
        r -= take;
      }
      if (r >= 3) {
        rle.push([17, r - 3]);
        r = 0;
      }
      while (r > 0) {
        rle.push([0, 0]);
        r--;
      }
    } else {
      rle.push([v, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rle.push([16, take - 3]);
        r -= take;
      }
      while (r > 0) {
        rle.push([v, 0]);
        r--;
      }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLens[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  let headerBits = 14 + 3 * hclen;
  for (const [sym] of rle) headerBits += clLens[sym];
  return { hlit, hdist, hclen, rle, clLens, clCodes, headerBits };
}

function emitSymbols(bw, parsed, litRev, litLens, distRev, distLens) {
  const { types, v1, v2 } = parsed;
  for (let k = 0; k < types.length; k++) {
    if (types[k] === 0) {
      bw.putBits(litRev[v1[k]], litLens[v1[k]]);
    } else {
      const L = v1[k];
      const d = v2[k];
      const lc = 257 + LEN_CODE[L];
      bw.putBits(litRev[lc], litLens[lc]);
      if (LEN_EXT[L] > 0) bw.putBits(L - LEN_BASE[LEN_CODE[L]], LEN_EXT[L]);
      const dc = DIST_CODE[d];
      bw.putBits(distRev[dc], distLens[dc]);
      if (DIST_EXT[d] > 0) bw.putBits(d - DIST_BASE[dc], DIST_EXT[d]);
    }
  }
  bw.putBits(litRev[256], litLens[256]);
}

function emitFixedBlock(bw, isLast, parsed) {
  bw.putBits(isLast ? 1 : 0, 1);
  bw.putBits(1, 2);
  emitSymbols(bw, parsed, FIXED_LIT.rev, FIXED_LIT_LEN, FIXED_DIST.rev, FIXED_DIST_LEN);
}

function emitDynamicBlock(bw, isLast, parsed, litLens, distLens, info) {
  bw.putBits(isLast ? 1 : 0, 1);
  bw.putBits(2, 2);
  bw.putBits(info.hlit - 257, 5);
  bw.putBits(info.hdist - 1, 5);
  bw.putBits(info.hclen - 4, 4);
  for (let k = 0; k < info.hclen; k++) bw.putBits(info.clLens[CL_ORDER[k]], 3);
  for (const [sym, extra] of info.rle) {
    bw.putBits(info.clCodes.rev[sym], info.clLens[sym]);
    if (sym === 16) bw.putBits(extra, 2);
    else if (sym === 17) bw.putBits(extra, 3);
    else if (sym === 18) bw.putBits(extra, 7);
  }
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  emitSymbols(bw, parsed, litCodes.rev, litLens, distCodes.rev, distLens);
}

/** One block: LZ77, two optimal parses, the cheaper of fixed/dynamic. */
function compressBlock(bw, data, start, end, isLast) {
  const n = end - start;
  const lenArr = new Int16Array(n);
  const distArr = new Int32Array(n);
  const lenArr2 = new Int16Array(n);
  const distArr2 = new Int32Array(n);
  lz77(data, start, end, lenArr, distArr, lenArr2, distArr2);
  const fixed = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
  const p1 = optimalParse(data, start, end, lenArr, distArr, lenArr2, distArr2, fixed.litCost, fixed.lenCost, fixed.distCost);
  const litLens1 = huffmanLengths(p1.litFreq, 15);
  const distLens1 = huffmanLengths(p1.distFreq, 15);
  if (p1.distFreq.every((x) => x === 0)) distLens1[0] = 1;
  const dyn = costTables(litLens1, distLens1);
  const p2 = optimalParse(data, start, end, lenArr, distArr, lenArr2, distArr2, dyn.litCost, dyn.lenCost, dyn.distCost);
  const litLens2 = huffmanLengths(p2.litFreq, 15);
  const distLens2 = huffmanLengths(p2.distFreq, 15);
  if (p2.distFreq.every((x) => x === 0)) distLens2[0] = 1;
  const fixedBits = 3 + symbolBits(p2, FIXED_LIT_LEN, FIXED_DIST_LEN);
  const info = dynamicHeaderInfo(litLens2, distLens2);
  const dynBits = 3 + info.headerBits + symbolBits(p2, litLens2, distLens2);
  if (fixedBits <= dynBits) emitFixedBlock(bw, isLast, p2);
  else emitDynamicBlock(bw, isLast, p2, litLens2, distLens2, info);
}

/** The raw deflate stream of `raw` under the optimal-parse compressor. */
function deflateStream(raw) {
  const bw = new BitWriter(raw.length + (raw.length >> 3) + 65536);
  let at = 0;
  while (at < raw.length) {
    const end = Math.min(raw.length, at + BLOCK);
    compressBlock(bw, raw, at, end, end === raw.length);
    at = end;
  }
  return bw.finish();
}

/** The zlib stream of `raw` under the optimal-parse compressor. */
function deflateOptimalZlib(raw) {
  const stream = deflateStream(raw);
  const out = new Uint8Array(stream.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(stream, 2);
  new DataView(out.buffer).setUint32(2 + stream.length, adler32(raw));
  return out;
}

// ---------------------------------------------------------------- encode
/** The zlib level 9 stream of `raw`. */
function bestZlib(raw) {
  return deflateSync(raw, { level: 9, memLevel: 9 });
}

/** One level-6 zlib run, for screening forms. */
function screenZlib(raw) {
  return deflateSync(raw, { level: 6, memLevel: 8 });
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Candidate forms for an image, in a fixed order (first wins ties). */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

function encode(rgba, width, height) {
  // Screen every form with the minsum filter and the fixed filters at
  // zlib level 6; the smallest screened form wins.
  let winner = null;
  let winnerRaw = null;
  for (const form of formsOf(rgba)) {
    const candidates = [filterMinsum(form.samples, width, height, form.bpp)];
    const fixed = form.colourType === 3 ? [0] : [0, 1, 2, 4];
    for (const t of fixed) candidates.push(filterFixed(form.samples, width, height, form.bpp, t));
    for (const raw of candidates) {
      const z = screenZlib(raw);
      const bytes = z.length + chunkBytes(form) + 37;
      if (winner === null || bytes < winner.bytes) {
        winner = { form, bytes };
        winnerRaw = raw;
      }
    }
  }
  // Re-filter the winner per row by true deflate cost. Compress both the
  // minsum and the brute raw data with zlib level 9, run the optimal-parse
  // deflate on the better of the two, and keep the smallest file. When the
  // minsum raw wins under zlib but the brute raw is close, the optimal
  // parse is also tried on the brute raw: the two compressors often
  // disagree about which filtered form parses best.
  const rawBrute = filterBrute(winner.form.samples, width, height, winner.form.bpp);
  const extras = chunkBytes(winner.form) + 37;
  const z9min = bestZlib(winnerRaw);
  const z9brute = bestZlib(rawBrute);
  const betterRaw = z9brute.length <= z9min.length ? rawBrute : winnerRaw;
  let best = null;
  const consider = (z) => {
    const bytes = z.length + extras;
    if (best === null || bytes < best.bytes) {
      best = { bytes, png: pngOfForm(width, height, winner.form, new Uint8Array(z.buffer, z.byteOffset, z.length)) };
    }
  };
  consider(z9min);
  consider(z9brute);
  consider(deflateOptimalZlib(betterRaw));
  if (betterRaw === winnerRaw && z9brute.length <= z9min.length * 1.06) {
    consider(deflateOptimalZlib(rawBrute));
  }
  return best.png;
}

// ---------------------------------------------------------------- main
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}: ${width}x${height}, expected ${WIDTH}x${HEIGHT}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
