// Encodeur ProRes 4444 avec alpha 16 bits (format décrit par SMPTE RDD 36).
// L'image est découpée en tranches de 8 macroblocs (128 × 16 px), codées séparément.

const SCAN = [
  0, 1, 8, 9, 2, 3, 10, 11, 16, 17, 24, 25, 18, 19, 26, 27, 4, 5, 12, 20, 13, 6, 7, 14, 21, 28, 29, 22, 15, 23, 30, 31,
  32, 33, 40, 48, 41, 34, 35, 42, 49, 56, 57, 50, 43, 36, 37, 44, 51, 58, 59, 52, 45, 38, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
// Dictionnaires adaptatifs : (ordre de Rice << 5) | (ordre exponentiel << 2) | seuil de bascule.
const FIRST_DC = 0xb8;
const DC_BOOK = [0x04, 0x28, 0x28, 0x4d, 0x4d, 0x70, 0x70];
const RUN_BOOK = [0x06, 0x06, 0x05, 0x05, 0x04, 0x29, 0x29, 0x29, 0x29, 0x28, 0x28, 0x28, 0x28, 0x28, 0x28, 0x4c];
const LEVEL_BOOK = [0x04, 0x0a, 0x05, 0x06, 0x04, 0x28, 0x28, 0x28, 0x28, 0x4c];

class Bits {
  constructor(size) { this.bytes = new Uint8Array(size); this.pos = 0; this.acc = 0; this.free = 32; }
  put(n, value) { // n de 1 à 31
    if (n < this.free) {
      this.acc |= value << (this.free - n);
      this.free -= n;
      return;
    }
    const rest = n - this.free, b = this.bytes, w = this.acc | (value >>> rest);
    b[this.pos++] = w >>> 24; b[this.pos++] = w >>> 16; b[this.pos++] = w >>> 8; b[this.pos++] = w;
    this.free = 32 - rest;
    this.acc = rest ? value << this.free : 0;
  }
  zeros(n) { while (n > 24) { this.put(24, 0); n -= 24; } if (n) this.put(n, 0); }
  align() { // complète l'octet en cours
    const used = 32 - this.free;
    for (let i = 0; i < used; i += 8) this.bytes[this.pos++] = this.acc >>> (24 - i);
    this.acc = 0;
    this.free = 32;
  }
}

function code(bits, book, v) {
  const rice = book >> 5, exp = (book >> 2) & 7, limit = book & 3, switchAt = (limit + 1) << rice;
  if (v >= switchAt) {
    v += (1 << exp) - switchAt;
    const e = 31 - Math.clz32(v);
    bits.zeros(e - exp + limit + 1);
    bits.put(e + 1, v);
  } else {
    bits.zeros(v >> rice);
    bits.put(1, 1);
    if (rice) bits.put(rice, v & ((1 << rice) - 1));
  }
}

const COS = Array.from({ length: 8 }, (_, u) => Array.from({ length: 4 }, (_, x) => (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)));
const [[C0], C1, C2, C3, , C5, C6, C7] = COS;
const tmp = new Float32Array(64);

/** Transformée en cosinus 8 × 8 orthonormée. */
function dct(src, offset, stride, out, at) {
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 8; i++) {
      const s = pass ? tmp : src, p = pass ? i : offset + i * stride, d = pass ? 8 : 1;
      const x0 = s[p], x1 = s[p + d], x2 = s[p + 2 * d], x3 = s[p + 3 * d], x4 = s[p + 4 * d], x5 = s[p + 5 * d], x6 = s[p + 6 * d], x7 = s[p + 7 * d];
      const a0 = x0 + x7, a1 = x1 + x6, a2 = x2 + x5, a3 = x3 + x4, b0 = x0 - x7, b1 = x1 - x6, b2 = x2 - x5, b3 = x3 - x4;
      const e0 = a0 + a3, e1 = a1 + a2, e2 = a0 - a3, e3 = a1 - a2;
      const o = pass ? out : tmp, q = pass ? at + i : i * 8;
      o[q] = (e0 + e1) * C0;
      o[q + 4 * d] = (e0 - e1) * C0;
      o[q + 2 * d] = e2 * C2[0] + e3 * C2[1];
      o[q + 6 * d] = e2 * C6[0] + e3 * C6[1];
      o[q + d] = b0 * C1[0] + b1 * C1[1] + b2 * C1[2] + b3 * C1[3];
      o[q + 3 * d] = b0 * C3[0] + b1 * C3[1] + b2 * C3[2] + b3 * C3[3];
      o[q + 5 * d] = b0 * C5[0] + b1 * C5[1] + b2 * C5[2] + b3 * C5[3];
      o[q + 7 * d] = b0 * C7[0] + b1 * C7[1] + b2 * C7[2] + b3 * C7[3];
    }
  }
}

const planes = [0, 1, 2].map(() => new Float32Array(128 * 16));
const coefs = [0, 1, 2].map(() => new Float32Array(32 * 64));
const alpha = new Uint8Array(128 * 16);

function putCoefs(bits, c, blocks, q) {
  const k = 1 / q;
  let prev = 0, sign = 0, book = FIRST_DC;
  for (let b = 0; b < blocks; b++) {
    const dc = Math.round(c[b * 64] * k);
    if (!b) code(bits, book, dc < 0 ? -2 * dc - 1 : 2 * dc);
    else {
      const d = dc - prev;
      let v = 0;
      if (d) {
        const s = d < 0 ? 1 : 0;
        v = 2 * Math.abs(d) - (s !== sign ? 1 : 0);
        sign = s;
      } else sign = 0;
      code(bits, book, v);
      book = DC_BOOK[Math.min(v, 6)];
    }
    if (!b) book = DC_BOOK[5];
    prev = dc;
  }
  let run = 0, prevRun = 4, prevLevel = 2;
  for (let i = 1; i < 64; i++) {
    for (let p = SCAN[i], n = blocks * 64; p < n; p += 64) {
      const v = c[p] * k, level = Math.floor(Math.abs(v) + 0.42);
      if (!level) { run++; continue; }
      code(bits, RUN_BOOK[prevRun], run);
      code(bits, LEVEL_BOOK[prevLevel], level - 1);
      bits.put(1, v < 0 ? 1 : 0);
      prevRun = Math.min(run, 15);
      prevLevel = Math.min(level, 9);
      run = 0;
    }
  }
  bits.align();
}

function putAlpha(bits, count) {
  let prev = 0xffff, run = 0;
  const diff = (cur) => {
    let d = (cur - prev) & 0xffff;
    if (d >= 0x10000 - 64) d -= 0x10000;
    if (!d || d < -64 || d > 64) { bits.put(1, 1); bits.put(16, d & 0xffff); }
    else { bits.put(1, 0); bits.put(6, Math.abs(d) - 1); bits.put(1, d < 0 ? 1 : 0); }
    prev = cur;
  };
  const flush = () => {
    if (!run) { bits.put(1, 1); return; }
    bits.put(1, 0);
    bits.put(run < 16 ? 4 : 15, run);
    run = 0;
  };
  diff(alpha[0] * 257);
  for (let i = 1; i < count; i++) {
    const cur = alpha[i] * 257;
    if (cur === prev) { run++; continue; }
    flush();
    diff(cur);
  }
  flush();
  bits.align();
}

const work = new Bits(1 << 19);
const empty = new Map(); // tranches entièrement transparentes, par largeur

/** Code une tranche et renvoie ses octets. */
function slice(px, w, h, flip, mbx, mby, mbs) {
  const sw = mbs * 16, [Y, U, V] = planes, x0 = mbx * 16, y0 = mby * 16;
  let any = 0;
  for (let y = 0, i = 0; y < 16; y++) {
    const sy = Math.min(h - 1, y0 + y), row = (flip ? h - 1 - sy : sy) * w;
    for (let x = 0; x < sw; x++, i++) {
      const p = (row + Math.min(w - 1, x0 + x)) * 4, r = px[p], g = px[p + 1], b = px[p + 2];
      alpha[i] = px[p + 3];
      any |= px[p + 3];
      // BT.709, 10 bits, gamme réduite, centré sur 512.
      Y[i] = 0.7303529 * r + 2.4569412 * g + 0.2480235 * b - 448;
      U[i] = -0.4025811 * r - 1.3542895 * g + 1.7568627 * b;
      V[i] = 1.7568627 * r - 1.5957951 * g - 0.1610676 * b;
    }
  }
  if (!any && empty.has(mbs)) return empty.get(mbs);
  if (!any) { Y.fill(-448); U.fill(0); V.fill(0); }
  for (let m = 0; m < mbs; m++) {
    for (let b = 0; b < 4; b++) {
      const right = b & 1, down = b >> 1;
      dct(Y, m * 16 + right * 8 + down * 8 * sw, sw, coefs[0], (m * 4 + b) * 64);
      // La chrominance est rangée par colonnes.
      for (let c = 1; c < 3; c++) dct(planes[c], m * 16 + down * 8 + right * 8 * sw, sw, coefs[c], (m * 4 + b) * 64);
    }
  }
  const limit = mbs * 420; // octets : environ 2,5 fois le débit nominal du ProRes 4444
  let q = 3, sizes;
  for (; ; q = Math.ceil(q * 1.5)) {
    work.pos = 8;
    sizes = coefs.map((c) => { const at = work.pos; putCoefs(work, c, mbs * 4, q); return work.pos - at; });
    if (work.pos <= limit || q >= 100) break;
  }
  putAlpha(work, sw * 16);
  const out = work.bytes.slice(0, work.pos);
  out[0] = 8 << 3;
  out[1] = q;
  sizes.forEach((s, i) => { out[2 + i * 2] = s >> 8; out[3 + i * 2] = s; });
  if (!any) empty.set(mbs, out);
  return out;
}

/**
 * @param {Uint8Array} px RGBA 8 bits, alpha non prémultiplié
 * @param {boolean} flip vrai si la première ligne est celle du bas (WebGL)
 * @returns {Uint8Array} une image ProRes 4444
 */
export function encodeProRes(px, w, h, flip = false) {
  const mw = (w + 15) >> 4, mh = (h + 15) >> 4, slices = [];
  for (let y = 0; y < mh; y++) {
    for (let x = 0, n = 8; x < mw; x += n) {
      while (mw - x < n) n >>= 1;
      slices.push(slice(px, w, h, flip, x, y, n));
    }
  }
  const data = slices.reduce((t, s) => t + s.length, 0);
  const head = 8 + 20, picture = 8 + slices.length * 2 + data;
  const out = new Uint8Array(head + picture), v = new DataView(out.buffer);
  v.setUint32(0, out.length);
  out.set([0x69, 0x63, 0x70, 0x66], 4); // icpf
  v.setUint16(8, 20);      // taille de l'en-tête
  v.setUint16(10, 1);      // version du flux : 4:4:4 ou alpha
  out.set([0x73, 0x66, 0x6e, 0x64], 12); // encodeur : sfnd
  v.setUint16(16, w);
  v.setUint16(18, h);
  out[20] = 3 << 6;        // 4:4:4, progressif
  out[22] = out[23] = out[24] = 1; // BT.709
  out[25] = 2;             // alpha 16 bits
  out[head] = 8 << 3;
  v.setUint32(head + 1, picture);
  v.setUint16(head + 5, slices.length);
  out[head + 7] = 3 << 4;  // tranches de 8 macroblocs
  let table = head + 8, at = table + slices.length * 2;
  for (const s of slices) {
    v.setUint16(table, s.length);
    table += 2;
    out.set(s, at);
    at += s.length;
  }
  return out;
}
