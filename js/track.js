// Suit une zone peinte d'une image à l'autre, pour que la retouche accompagne le mouvement.
// - Reste de fond vert : on cherche la tache verte la plus proche ; elle peut changer de forme, se fermer et revenir.
// - Autre chose : on suit le déplacement du motif, puis on recale sur ses couleurs si elles se distinguent.

import { isGreen } from './screen.js';

/** Dilatation carrée de rayon r d'un masque 0/1. */
function dilate(mask, w, h, r) {
  const mid = new Uint8Array(mask.length), out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0, reach = -1; x < w + r; x++) {
      if (x < w && mask[y * w + x]) reach = x + r;
      const at = x - r;
      if (x < w && x <= reach) mid[y * w + x] = 1;
      if (at >= 0 && x < w && mask[y * w + x]) for (let u = at; u < x; u++) mid[y * w + u] = 1;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0, reach = -1; y < h; y++) {
      if (mid[y * w + x]) { reach = y + r; for (let v = Math.max(0, y - r); v < y; v++) out[v * w + x] = 1; }
      if (y <= reach) out[y * w + x] = 1;
    }
  }
  return out;
}

const count = (m) => { let n = 0; for (let i = 0; i < m.length; i++) n += m[i]; return n; };

function pack(mask) {
  const out = new Uint8Array((mask.length + 7) >> 3);
  for (let i = 0; i < mask.length; i++) if (mask[i]) out[i >> 3] |= 1 << (i & 7);
  return out;
}

// Histogramme de couleurs : 16 niveaux de lumière, 32 × 32 teintes.
const bin = (px, i) => {
  const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const u = (b - y) * 0.5389 + 128, v = (r - y) * 0.635 + 128;
  return ((y >> 4) << 10) | (Math.min(31, Math.max(0, u >> 3)) << 5) | Math.min(31, Math.max(0, v >> 3));
};

/** Probabilité qu'une couleur appartienne à la zone plutôt qu'à ce qui l'entoure. */
function colourModel(px, seed, ring) {
  const spread = (mask) => {
    const hist = new Float32Array(16384);
    let n = 0;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const b = bin(px, i);
      n++;
      // Un peu de flou entre teintes voisines, pour supporter le bruit et les variations de lumière.
      for (const [d, k] of [[0, 1], [1, 0.4], [-1, 0.4], [32, 0.4], [-32, 0.4], [1024, 0.3], [-1024, 0.3]]) if (b + d >= 0 && b + d < 16384) hist[b + d] += k;
    }
    return hist.map((v) => v / Math.max(1, n));
  };
  const a = spread(seed), b = spread(ring);
  return a.map((v, i) => (v > 0.002 ? v / (v + b[i]) : 0));
}

export class Tracker {
  /**
   * @param {Uint8ClampedArray} px image RGBA où la zone a été peinte
   * @param {Uint8Array} seed zone peinte, 0 ou 1
   * @param {number[] | null} key couleur du fond vert, s'il y en a un
   * @param {boolean} hole zone à enlever : un trou peut se refermer, alors qu'un objet à garder reste là
   */
  constructor(px, w, h, seed, key, hole) {
    Object.assign(this, { w, h, key, seed, hole });
    const total = count(seed);
    const green = key ? this.#green(px) : null;
    let hits = 0;
    if (green) for (let i = 0; i < seed.length; i++) hits += seed[i] & green[i];
    this.mode = hits > total * 0.2 ? 'green' : 'motion';
    const size = Math.sqrt(total);
    this.margin = Math.round(Math.min(10, Math.max(3, size * 0.15)));
    // Points servant à mesurer le déplacement : la zone et un peu de son contour.
    const patch = dilate(seed, w, h, 3), points = [];
    for (let i = 0; i < patch.length; i++) if (patch[i]) points.push(i);
    const step = Math.max(1, Math.floor(points.length / 500));
    this.points = points.filter((_, i) => i % step === 0);
    if (this.mode === 'motion') {
      const near = dilate(seed, w, h, Math.round(Math.min(40, Math.max(6, size * 0.6))));
      const ring = near.map((v, i) => (v && !seed[i] ? 1 : 0));
      this.model = colourModel(px, seed, ring);
      const own = this.#similar(px);
      let inside = 0;
      for (let i = 0; i < seed.length; i++) inside += seed[i] & own[i];
      this.distinct = inside > total * 0.45;
    }
  }

  #green(px) {
    const test = isGreen(this.key), out = new Uint8Array(this.w * this.h);
    for (let i = 0; i < out.length; i++) out[i] = test(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) ? 1 : 0;
    return out;
  }

  #similar(px) {
    const out = new Uint8Array(this.w * this.h);
    for (let i = 0; i < out.length; i++) out[i] = this.model[bin(px, i)] > 0.4 ? 1 : 0;
    return out;
  }

  /** Remet le suivi à l'image de départ et renvoie sa zone. */
  start(px) {
    this.dx = this.dy = 0;
    this.before = px;
    this.region = this.seed;
    this.lost = 0;
    return this.mode === 'green' ? this.next(px) : pack(this.#fit(px));
  }

  /** Image suivante (ou précédente) : renvoie la zone, un bit par pixel. */
  next(px) {
    if (this.mode === 'green') {
      const green = this.#green(px);
      // Trou refermé : on suit ce qui l'a refermé, pour le guetter au bon endroit.
      if (this.lost) { this.#move(px); this.region = this.#shifted(); }
      this.before = px;
      const near = dilate(this.region, this.w, this.h, this.margin), found = near.map((v, i) => v & green[i]);
      if (count(found) < 4) { this.lost++; return pack(new Uint8Array(found.length)); }
      this.region = this.#limit(found);
      this.lost = 0;
      const a = this.#centre(this.region), b = this.#centre(this.seed);
      this.dx = Math.round(a[0] - b[0]);
      this.dy = Math.round(a[1] - b[1]);
      return pack(dilate(this.region, this.w, this.h, 1));
    }
    this.#move(px);
    this.before = px;
    return pack(this.#fit(px));
  }

  /** Si la tache rejoint le grand fond vert, inutile de l'étendre à toute l'image. */
  #limit(found) {
    this.cap ??= Math.max(400, count(this.seed) * 4);
    return count(found) > this.cap ? found.map((v, i) => v & this.region[i]) : found;
  }

  /** Cherche le déplacement qui superpose le mieux le motif à la nouvelle image. */
  #move(px) {
    const { w, h, points, before } = this;
    const cost = (mx, my) => {
      let sum = 0, n = 0;
      for (const p of points) {
        const x = (p % w) + this.dx, y = ((p / w) | 0) + this.dy, u = x + mx, v = y + my;
        if (x < 0 || y < 0 || x >= w || y >= h || u < 0 || v < 0 || u >= w || v >= h) continue;
        const a = (y * w + x) * 4, b = (v * w + u) * 4;
        sum += Math.min(60, Math.abs(before[a] - px[b])) + Math.min(60, Math.abs(before[a + 1] - px[b + 1])) + Math.min(60, Math.abs(before[a + 2] - px[b + 2]));
        n++;
      }
      // À égalité, on préfère ne pas bouger.
      return n > points.length * 0.2 ? sum / n + (Math.abs(mx) + Math.abs(my)) * 0.05 : Infinity;
    };
    let best = [0, 0], low = cost(0, 0);
    for (const [reach, step] of [[12, 3], [2, 1]]) {
      const [cx, cy] = best;
      for (let my = -reach; my <= reach; my += step) {
        for (let mx = -reach; mx <= reach; mx += step) {
          const c = cost(cx + mx, cy + my);
          if (c < low) { low = c; best = [cx + mx, cy + my]; }
        }
      }
    }
    this.dx += best[0];
    this.dy += best[1];
  }

  #shifted() {
    const { w, h, seed, dx, dy } = this, out = new Uint8Array(w * h);
    for (let y = Math.max(0, -dy); y < Math.min(h, h - dy); y++) {
      for (let x = Math.max(0, -dx); x < Math.min(w, w - dx); x++) if (seed[y * w + x]) out[(y + dy) * w + x + dx] = 1;
    }
    return out;
  }

  #centre(mask) {
    let sx = 0, sy = 0, n = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i]) { sx += i % this.w; sy += (i / this.w) | 0; n++; }
    return [sx / n, sy / n];
  }

  /** Zone de départ déplacée, recalée sur les pixels de même couleur quand c'est possible. */
  #fit(px) {
    const { w, h } = this, moved = this.#shifted();
    if (!this.distinct) return moved;
    const like = this.#similar(px), near = dilate(moved, w, h, this.margin);
    const fit = near.map((v, i) => v & like[i]);
    if (count(fit) < count(moved) * 0.1) return this.hole ? fit : moved;
    // Petite correction de dérive vers le centre des pixels reconnus.
    const a = this.#centre(fit), b = this.#centre(moved);
    this.dx += Math.round((a[0] - b[0]) * 0.3);
    this.dy += Math.round((a[1] - b[1]) * 0.3);
    return dilate(fit, w, h, 1);
  }
}
