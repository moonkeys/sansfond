// Analyse du fond vert sur une petite copie de l'image : le reconnaître, puis savoir où il se trouve.

const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];

function pixels(ctx, source, cw, ch) {
  ctx.canvas.width = cw;
  ctx.canvas.height = ch;
  ctx.drawImage(source, 0, 0, cw, ch);
  return ctx.getImageData(0, 0, cw, ch).data;
}
const context = () => new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });

/** Couleur médiane d'un fond, ou null si ses teintes varient trop (feuillage, ciel...). */
function uniform(px, limit) {
  const key = [0, 1, 2].map((c) => median(px.map((p) => p[c])));
  const hue = (p) => { const s = p[0] + p[1] + p[2] || 1; return [p[0] / s, p[1] / s]; };
  const hk = hue(key);
  const spread = px.reduce((t, p) => { const q = hue(p); return t + Math.hypot(q[0] - hk[0], q[1] - hk[1]); }, 0) / px.length;
  return spread < limit ? key : null;
}

/**
 * Cherche un fond vert ou bleu uni.
 * partial : le fond ne remplit pas l'image, la pièce est visible autour.
 * @returns {{ key: number[], name: string, partial: boolean } | null}
 */
export function detectScreen(source, w, h) {
  const scale = 160 / Math.max(w, h);
  const cw = Math.max(8, Math.round(w * scale)), ch = Math.max(8, Math.round(h * scale));
  const data = pixels(context(), source, cw, ch);
  const band = Math.max(2, Math.round(Math.min(cw, ch) * 0.08));
  const border = { vert: [], bleu: [] }, inside = [];
  let total = 0;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      // Le bas est ignoré : le sujet y touche presque toujours le cadre.
      const edge = y < band || x < band || x >= cw - band;
      total += edge;
      const i = (y * cw + x) * 4, r = data[i], g = data[i + 1], b = data[i + 2];
      if (data[i + 3] < 200) continue;
      const max = Math.max(r, g, b), sat = max ? (max - Math.min(r, g, b)) / max : 0;
      if (max < 45 || sat < 0.35) continue;
      if (edge && g === max && g - b > 0.18 * g && g - r > 0.22 * g) border.vert.push([r, g, b]);
      else if (edge && b === max && sat > 0.6 && b - g > 0.3 * b) border.bleu.push([r, g, b]);
      // Au milieu de l'image, on est plus exigeant : une pelouse n'est pas un fond vert.
      if (g === max && g - b > 0.25 * g && g - r > 0.33 * g) inside.push([r, g, b]);
    }
  }
  for (const [name, px] of Object.entries(border)) {
    const part = px.length / total;
    if (part < (name === 'vert' ? 0.4 : 0.6)) continue;
    const key = uniform(px, part > 0.7 ? 0.065 : 0.05); // un grand fond mal éclairé varie davantage
    if (key) return { key, name, partial: part < 0.8 };
  }
  if (inside.length > cw * ch * 0.08) {
    const key = uniform(inside, 0.04);
    if (key) return { key, name: 'vert', partial: true };
  }
  return null;
}

/* ---------- Où se fier à la couleur ---------- */

const LONG = 240;
let ctx = null;

const chroma = (r, g, b) => [-0.1146 * r - 0.3854 * g + 0.5 * b, 0.5 * r - 0.4542 * g - 0.0458 * b];
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Renvoie un test : cette couleur est-elle celle du fond, éclairé ou à l'ombre ? */
export function isGreen(key) {
  const [ku, kv] = chroma(...key), len = Math.hypot(ku, kv) || 1, lk = luma(...key);
  return (r, g, b) => {
    const [u, v] = chroma(r, g, b);
    const s = ((u * ku + v * kv) / len - Math.abs(u * kv - v * ku) / len * 0.8) / len;
    // À l'ombre, le même tissu est moins coloré.
    return s > 0.12 && s * Math.min(2.5, Math.max(1, lk / Math.max(1, luma(r, g, b)))) > 0.35;
  };
}

/** Enveloppe convexe de points triés par y puis x. */
function hull(points) {
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length > 1 && cross(out.at(-2), out.at(-1), p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(points), ...half([...points].reverse())];
}

/**
 * Carte des zones où la couleur suffit à décider : dans l'écran vert, tout ce qui n'est pas vert
 * et qui touche le sujet (bras, guitare, micro). Ailleurs, le masque de l'IA garde la main.
 * @returns {{ data: Uint8Array, width: number, height: number }}
 */
export function trustMap(source, w, h, key, matte) {
  ctx ??= context();
  const k = LONG / Math.max(w, h), cw = Math.max(2, Math.round(w * k)), ch = Math.max(2, Math.round(h * k)), n = cw * ch;
  const px = pixels(ctx, source, cw, ch);
  const out = { data: new Uint8Array(n), width: cw, height: ch };

  const test = isGreen(key), green = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (test(px[i * 4], px[i * 4 + 1], px[i * 4 + 2])) green[i] = 1;

  // Grandes taches vertes seulement : une plante dans la pièce ne doit pas étirer la zone.
  const label = new Int32Array(n), stack = new Int32Array(n), sizes = [0];
  const flood = (start, can, mark) => {
    let top = 0, count = 0;
    stack[top++] = start;
    mark(start);
    while (top) {
      const i = stack[--top], x = i % cw;
      count++;
      for (const j of [x ? i - 1 : -1, x < cw - 1 ? i + 1 : -1, i - cw, i + cw]) if (j >= 0 && j < n && can(j)) { mark(j); stack[top++] = j; }
    }
    return count;
  };
  for (let i = 0; i < n; i++) {
    if (!green[i] || label[i]) continue;
    const id = sizes.length;
    sizes.push(flood(i, (j) => green[j] && !label[j], (j) => { label[j] = id; }));
  }
  const largest = Math.max(...sizes);
  if (largest < n * 0.02) return out;
  const big = sizes.map((s) => s >= Math.max(n * 0.006, largest * 0.08));
  const points = [];
  for (let y = 0; y < ch; y++) {
    let a = -1, b = -1;
    for (let x = 0; x < cw; x++) if (big[label[y * cw + x]] && label[y * cw + x]) { if (a < 0) a = x; b = x; }
    if (a >= 0) { points.push([a, y]); if (b > a) points.push([b, y]); }
  }
  const shape = hull(points);
  if (shape.length < 3) return out;
  // Côtés de l'écran vert, en retrait de 1,5 px ; ceux qui suivent le bord de l'image ne comptent pas.
  const sides = [];
  shape.forEach(([x0, y0], i) => {
    const [x1, y1] = shape[(i + 1) % shape.length];
    const flat = (v0, v1, max) => (v0 <= 1 && v1 <= 1) || (v0 >= max - 2 && v1 >= max - 2);
    if (flat(x0, x1, cw) || flat(y0, y1, ch)) return;
    const l = Math.hypot(x1 - x0, y1 - y0);
    sides.push([-(y1 - y0) / l, (x1 - x0) / l, ((y1 - y0) * x0 - (x1 - x0) * y0) / l - 1.5]);
  });
  const inside = new Uint8Array(n);
  for (let y = 0, i = 0; y < ch; y++) for (let x = 0; x < cw; x++, i++) inside[i] = sides.every(([a, b, c]) => a * x + b * y + c >= 0) ? 1 : 0;

  // On part de ce que l'IA reconnaît, et on suit ce qui y est attaché sans être vert.
  const reached = new Uint8Array(n);
  const free = (i) => inside[i] && !green[i] && !reached[i];
  for (let y = 0, i = 0; y < ch; y++) {
    const my = Math.min(matte.height - 1, Math.floor(((y + 0.5) / ch) * matte.height)) * matte.width;
    for (let x = 0; x < cw; x++, i++) {
      if (free(i) && matte.data[my + Math.min(matte.width - 1, Math.floor(((x + 0.5) / cw) * matte.width))] > 150) flood(i, free, (j) => { reached[j] = 1; });
    }
  }
  // Deux pixels de marge, pour que le contour lui-même soit décidé par la couleur.
  for (let y = 0, i = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++, i++) {
      if (!reached[i]) continue;
      for (let v = Math.max(0, y - 2); v <= Math.min(ch - 1, y + 2); v++) {
        for (let u = Math.max(0, x - 2); u <= Math.min(cw - 1, x + 2); u++) if (inside[v * cw + u]) out.data[v * cw + u] = 255;
      }
    }
  }
  return out;
}

/* ---------- Couleur du fond en chaque endroit ---------- */

const PLATE = 96;
let plateCtx = null;

/**
 * Couleur du fond vert en chaque endroit de l'image, devinée derrière le sujet à partir de ses voisins.
 * Compense un éclairage inégal. Renvoie null si presque rien n'est vert.
 * @returns {{ data: Uint8Array, width: number, height: number } | null}
 */
export function plateMap(source, w, h, key) {
  plateCtx ??= context();
  const k = PLATE / Math.max(w, h), cw = Math.max(2, Math.round(w * k)), ch = Math.max(2, Math.round(h * k)), n = cw * ch;
  const px = pixels(plateCtx, source, cw, ch);
  const [ku, kv] = chroma(...key), len = Math.hypot(ku, kv) || 1, lk = luma(...key);
  // Une case compte si elle est du fond pur : teinte du fond, et pas seulement un bord mélangé au sujet.
  const sure = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], [u, v] = chroma(r, g, b), y = luma(r, g, b);
    const along = (u * ku + v * kv) / len, across = Math.abs(u * kv - v * ku) / len;
    const full = along / len, lit = Math.min(3, Math.max(1, lk / Math.max(1, y)));
    if (full > 0.22 && across < along * 0.35 && full * lit > 0.7) { sure[i] = 1; count++; }
  }
  if (count < n * 0.03) return null;
  // Les cases au contact du sujet sont mélangées : on les écarte.
  let level = { w: cw, h: ch, v: new Float32Array(n * 4) };
  for (let y = 0, i = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++, i++) {
      if (!sure[i] || (x && !sure[i - 1]) || (x < cw - 1 && !sure[i + 1]) || (y && !sure[i - cw]) || (y < ch - 1 && !sure[i + cw])) continue;
      level.v.set([px[i * 4], px[i * 4 + 1], px[i * 4 + 2], 1], i * 4);
    }
  }
  // Moyennes de plus en plus larges, puis on remplit les vides en redescendant.
  const levels = [level];
  while (level.w > 1 || level.h > 1) {
    const { w: lw, h: lh, v } = level, nw = Math.max(1, lw >> 1), nh = Math.max(1, lh >> 1), up = new Float32Array(nw * nh * 4);
    for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
      const a = (y * lw + x) * 4, b = (Math.min(nh - 1, y >> 1) * nw + Math.min(nw - 1, x >> 1)) * 4;
      for (let c = 0; c < 4; c++) up[b + c] += v[a + c];
    }
    for (let i = 0; i < up.length; i += 4) if (up[i + 3] > 1) { const t = 1 / up[i + 3]; for (let c = 0; c < 4; c++) up[i + c] *= t; }
    levels.push(level = { w: nw, h: nh, v: up });
  }
  if (!level.v[3]) return null;
  for (let l = levels.length - 1; l >= 0; l--) {
    const { w: lw, h: lh, v } = levels[l], over = levels[l + 1];
    for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
      const a = (y * lw + x) * 4, t = v[a + 3];
      if (t >= 1) continue;
      if (!over) { for (let c = 0; c < 3; c++) v[a + c] /= t; continue; }
      const u = Math.max(0, Math.min(over.w - 1, (x + 0.5) * over.w / lw - 0.5)), q = Math.max(0, Math.min(over.h - 1, (y + 0.5) * over.h / lh - 0.5));
      const u0 = u | 0, q0 = q | 0, u1 = Math.min(over.w - 1, u0 + 1), q1 = Math.min(over.h - 1, q0 + 1), fu = u - u0, fq = q - q0;
      for (let c = 0; c < 3; c++) {
        const top = over.v[(q0 * over.w + u0) * 4 + c] * (1 - fu) + over.v[(q0 * over.w + u1) * 4 + c] * fu;
        const low = over.v[(q1 * over.w + u0) * 4 + c] * (1 - fu) + over.v[(q1 * over.w + u1) * 4 + c] * fu;
        v[a + c] += (top * (1 - fq) + low * fq) * (1 - t);
      }
      v[a + 3] = 1;
    }
  }
  const data = new Uint8Array(n * 4);
  for (let i = 0; i < n * 4; i++) data[i] = i % 4 === 3 ? 255 : Math.min(255, levels[0].v[i] + 0.5);
  return { data, width: cw, height: ch };
}
