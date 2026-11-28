// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// One program, one run over a set of 8 instances: it reads /input/<id>/image.png
// and writes /output/<id>/image.png for each. Every pixel's RGBA decodes back
// exactly, transparent pixels' colours included.
//
// How it wins bytes:
//   * The image is re-expressed in its cheapest exact form: a palette (type 3)
//     when it holds at most 256 colours, grey (type 0) or grey+alpha (type 4)
//     when every pixel is grey, RGB (type 2) when it is opaque, RGBA (type 6)
//     otherwise; a single transparent value can ride in a tRNS chunk instead
//     of an alpha channel.
//   * Each row gets its own filter, chosen by brute force: all five filters
//     are weighed by actually deflating the row (level 4, with the previous
//     32 KiB of filtered data as dictionary) and the smallest is kept. Cheaper
//     heuristics (minimum signed sum, fewest distinct byte pairs, fixed
//     filters) are tried too, and every candidate is weighed by a real
//     level-9 deflate of the whole image, so the winner is the smallest
//     measured, not the smallest guessed.
//   * The final stream is zlib level 9, memLevel 9; the filtered strategy is
//     tried as well and kept when smaller.
//
// Everything is a pure function of the input bytes: no clock, no randomness,
// no environment reads, so two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (PNG polynomial) and chunk writing.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcIn = new Uint8Array(4 + data.length);
  crcIn.set(out.subarray(4, 8), 0);
  crcIn.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcIn));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // not interlaced
  return data;
}

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [PNG_SIGNATURE, chunk('IHDR', ihdr(width, height, colourType))];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, colour types 0/2/3/4/6, not interlaced).
// ---------------------------------------------------------------------------

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface Decoded {
  ok: boolean;
  why?: string;
  width?: number;
  height?: number;
  rgba?: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8) return { ok: false, why: 'short file' };
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return { ok: false, why: 'bad signature' };
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let sawIhdr = false;
  let sawIend = false;
  while (off + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + off, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (off + 12 + len > bytes.length) return { ok: false, why: 'truncated chunk ' + type };
    const data = bytes.subarray(off + 8, off + 8 + len);
    const crc = new DataView(bytes.buffer, bytes.byteOffset + off + 8 + len, 4).getUint32(0);
    const crcIn = new Uint8Array(4 + len);
    crcIn.set(bytes.subarray(off + 4, off + 8), 0);
    crcIn.set(data, 4);
    if (crc32(crcIn) !== crc) return { ok: false, why: 'bad CRC on ' + type };
    if (type === 'IHDR') {
      if (sawIhdr) return { ok: false, why: 'two IHDR' };
      sawIhdr = true;
      const dv = new DataView(data.buffer, data.byteOffset, data.length);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    } else {
      return { ok: false, why: 'unexpected chunk ' + type };
    }
    off += 12 + len;
  }
  if (!sawIhdr || !sawIend) return { ok: false, why: 'missing IHDR or IEND' };
  if (bitDepth !== 8) return { ok: false, why: 'bit depth ' + bitDepth };
  if (interlace !== 0) return { ok: false, why: 'interlaced' };
  if (![0, 2, 3, 4, 6].includes(colourType)) return { ok: false, why: 'colour type ' + colourType };
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  if (colourType === 3 && plte === null) return { ok: false, why: 'palette image without PLTE' };
  let raw: Uint8Array;
  try {
    const joined = new Uint8Array(idat.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (const p of idat) {
      joined.set(p, at);
      at += p.length;
    }
    raw = inflateSync(joined);
  } catch {
    return { ok: false, why: 'zlib stream does not inflate' };
  }
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) return { ok: false, why: 'inflated size mismatch' };
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const bpp = colourType === 3 || colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) return { ok: false, why: 'bad filter ' + filter };
      out[i] = v;
    }
    prev.set(out);
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0; i < samples.length; i += 3, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i + 1];
      rgba[d + 2] = samples[i + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      const g = samples[i];
      const a = trns !== null && trns.length >= 2 && g === trns[1] ? 0 : 255;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = a;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0; i < samples.length; i += 2, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[i + 1];
    }
  } else {
    // Palette.
    const entries = plte!.length / 3;
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) return { ok: false, why: 'palette index out of range' };
      rgba[d] = plte![idx * 3];
      rgba[d + 1] = plte![idx * 3 + 1];
      rgba[d + 2] = plte![idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG row filters and the heuristics that rank them.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
    let pred: number;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[i] = (cur[i] - pred) & 0xff;
  }
}

/** The PNG spec's minimum-sum heuristic: sum of the filtered bytes as signed values. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : v - 256;
  }
  return s < 0 ? -s : s;
}

/** Fewest-distinct-pairs heuristic: how many different neighbouring byte pairs a row holds. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// What the image holds.
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct RGBA colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    colours.push({
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      word,
      count,
    });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the image may key by tRNS instead of an
 * alpha channel: every non-opaque pixel is that exact value at alpha 0, and
 * no opaque pixel shares the value. -1 when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ---------------------------------------------------------------------------
// The exact forms an image can be written in.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

const luminance = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

/** Palette entries in order: transparent entries first (rarest alpha first), then by `order`. */
function paletteOrder(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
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
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word)!;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

function formsOf(rgba: Uint8Array, a: Analysis): Form[] {
  const forms: Form[] = [];
  if (a.colours !== null) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    if (!a.grey) return forms;
  }
  const key = a.opaque ? -1 : transparentKey(rgba, a.grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (a.grey) {
    ct = a.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = a.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering a form's samples under one choice, and weighing the result.
// ---------------------------------------------------------------------------

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** How many bytes of filtered data a brute-force row weighs itself against. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        const opts =
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/** The bytes a form's PLTE and tRNS chunks add to its file. */
function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

const DEFLATE_BEST = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
const DEFLATE_FILTERED = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };
const DEFLATE_MEM8 = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const DEFLATE_FILTERED_MEM8 = { level: 9, memLevel: 8, strategy: constants.Z_FILTERED };

interface Candidate {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  zlib: Uint8Array;
  bytes: number; // zlib bytes + PLTE/tRNS chunk overhead
}

/** Weigh one filtered candidate by a real level-9 deflate; null when it cannot win. */
function weigh(form: Form, choice: FilterChoice, data: Uint8Array, bestSoFar: number): Candidate | null {
  const zlib = deflateSync(data, DEFLATE_BEST);
  const bytes = zlib.length + chunkOverhead(form);
  if (bytes >= bestSoFar) return null;
  return { form, choice, data, zlib, bytes };
}

/**
 * The smallest PNG of one image: screen every form under its filter choices,
 * then try the winner's deflate variants. Returns the finished PNG bytes.
 */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const a = analyse(rgba);
  const forms = formsOf(rgba, a);
  let best: Candidate | null = null;
  for (const form of forms) {
    const choices: FilterChoice[] =
      form.colourType === 3 ? [0, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const cand = weigh(form, choice, data, best === null ? Infinity : best.bytes);
      if (cand !== null) best = cand;
    }
  }
  if (best === null) throw new Error('no candidate');
  // Polish the winner's stream: the filtered strategy and memLevel 8 sometimes win.
  for (const opts of [DEFLATE_FILTERED, DEFLATE_MEM8, DEFLATE_FILTERED_MEM8]) {
    const zlib = deflateSync(best.data, opts);
    if (zlib.length + chunkOverhead(best.form) < best.bytes) {
      best = { ...best, zlib, bytes: zlib.length + chunkOverhead(best.form) };
    }
  }
  return pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, best.zlib);
}

// ---------------------------------------------------------------------------
// One run over the set.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (!image.ok || image.rgba === undefined || image.width === undefined || image.height === undefined) {
    throw new Error(`${id}/image.png: ${image.why ?? 'unreadable'}`);
  }
  const png = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
