// Détourage par distance. Une carte de distance est un masque comme un autre : 255 = tout près, 0 = ciel.
// Le réglage « distance » dit jusqu'où garder.

/* ---------- Côté page : trouver une bonne limite ---------- */

const STEP = 3;    // écart entre les points comparés : le bord d'un objet s'étale sur quelques points
const JUMP = 14;   // au-delà, deux points voisins sont sur deux plans différents

/**
 * Pour chaque limite possible, part du contour qui tombe entre deux plans bien séparés. Une limite qui
 * traverse un sol continu a un mauvais score ; une limite qui suit une silhouette, un bon.
 */
function scores({ data, width: w, height: h }) {
  const all = new Float64Array(257), clean = new Float64Array(257);
  for (let y = 0; y < h - STEP; y++) {
    for (let x = 0; x < w - STEP; x++) {
      const i = y * w + x, v = data[i];
      for (const u of [data[i + STEP], data[i + STEP * w]]) {
        if (u === v) continue;
        const a = Math.min(u, v), b = Math.max(u, v);
        all[a + 1]++; all[b + 1]--;
        if (b - a >= JUMP) { clean[a + 1]++; clean[b + 1]--; }
      }
    }
  }
  const raw = new Float64Array(256);
  let n = 0, c = 0;
  for (let t = 0; t < 256; t++) { n += all[t]; c += clean[t]; raw[t] = c / (n + (w + h) / 20); }
  // Moyenne glissante : on vise le milieu d'un écart plutôt que son bord.
  return raw.map((_, t) => { let sum = 0; for (let d = -5; d <= 5; d++) sum += raw[Math.min(255, Math.max(0, t + d))]; return sum / 11; });
}

const SKY = 36;    // en dessous, il n'y a plus que le ciel et l'horizon

const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
const toDistance = (t) => Math.round((1 - t / 255) * 200) / 2;

/**
 * Limite proposée à l'ouverture : la plus nette, parmi celles qui enlèvent une part visible de l'image sans en
 * garder trop peu, car mieux vaut un arbre de trop qu'une personne en moins. Le ciel est toujours très net :
 * on lui préfère une limite plus proche si elle l'est presque autant.
 */
export function bestDistance(map) {
  const score = scores(map), count = new Float64Array(256);
  for (const v of map.data) count[v]++;
  let best = 128, top = -1;
  for (let t = 255, kept = 0; t > 0; t--) {
    kept += count[t] / map.data.length;
    const s = score[t] * smooth(0.05, 0.5, kept) * (1 - smooth(0.8, 0.97, kept)) * (t < SKY ? 0.85 : 1);
    if (s > top) { top = s; best = t; }
  }
  return toDistance(best);
}

const REACH = 0.68; // marge derrière le point visé : viser une personne garde aussi le sol autour d'elle

/** Limite derrière le point visé (x et y de 0 à 1), placée si possible dans le vide qui suit. */
export function distanceBehind(map, x, y) {
  const { data, width: w, height: h } = map, cx = Math.round(x * (w - 1)), cy = Math.round(y * (h - 1)), near = [];
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) near.push(data[Math.min(h - 1, Math.max(0, cy + j)) * w + Math.min(w - 1, Math.max(0, cx + i))]);
  const at = near.sort((a, b) => a - b)[12], score = scores(map);
  let best = Math.max(1, at - 8), top = -1;
  for (let t = Math.max(1, at - 4); t >= Math.max(1, at * REACH); t--) {
    const s = score[t] + (at - t) * 0.0003; // à netteté égale, mieux vaut garder un peu trop que rogner
    if (s > top) { top = s; best = t; }
  }
  return toDistance(best);
}

/* ---------- Côté worker : même échelle pour toutes les images d'une vidéo ---------- */

const SIDE = 48, KEPT = 300;

/** Petite copie de la carte, sur l'image entière ; -1 hors de la zone recadrée [x, y, l, h]. */
function shrink(values, w, h, [rx, ry, rw, rh]) {
  const out = new Float32Array(SIDE * SIDE).fill(-1);
  for (let j = 0, i = 0; j < SIDE; j++) {
    for (let k = 0; k < SIDE; k++, i++) {
      const u = ((k + 0.5) / SIDE - rx) / rw, v = ((j + 0.5) / SIDE - ry) / rh;
      if (u >= 0 && u < 1 && v >= 0 && v < 1) out[i] = values[Math.floor(v * h) * w + Math.floor(u * w)];
    }
  }
  return out;
}

/** Facteur qui ramène une carte sur une autre, ou null si elles ne montrent pas la même chose. */
function ratio(small, base, floor) {
  const list = [];
  for (let i = 0; i < small.length; i++) if (small[i] > floor && base[i] > floor) list.push(base[i] / small[i]);
  if (list.length < 40) return null;
  const middle = list.sort((a, b) => a - b)[list.length >> 1];
  return list.filter((r) => Math.abs(r / middle - 1) < 0.12).length > list.length * 0.45 ? middle : null;
}

/**
 * Le modèle ne donne que des distances relatives, dont l'échelle flotte d'une image à l'autre : la limite
 * choisie se déplacerait sans cesse. On recale donc chaque image sur la plus proche déjà vue.
 */
export class Scale {
  #series = null; #seen = new Map();
  /** what : { series, time, rect, base } ; base : repère d'une visite précédente. Renvoie le masque, et son repère s'il est nouveau. */
  apply(values, width, height, { series, time, rect, base }) {
    if (series !== this.#series) { this.#series = series; this.#seen.clear(); this.base = base ?? null; }
    const small = shrink(values, width, height, rect);
    let created = null;
    if (!this.base) {
      const sorted = Float32Array.from(values).sort();
      this.base = created = { top: sorted[Math.floor(sorted.length * 0.995)] || 1, small };
    }
    const { top } = this.base;
    let near = null, gap = Infinity;
    for (const t of this.#seen.keys()) if (Math.abs(t - time) < gap) { gap = Math.abs(t - time); near = t; }
    const k = created ? 1 : ratio(small, near === null ? this.base.small : this.#seen.get(near), top * 0.02) ?? 1;
    for (let i = 0; i < small.length; i++) if (small[i] >= 0) small[i] *= k;
    this.#seen.set(time, small);
    if (this.#seen.size > KEPT) this.#seen.delete(this.#seen.keys().next().value);
    const data = new Uint8Array(values.length);
    // La racine donne plus de finesse au lointain, sinon tassé dans quelques niveaux.
    for (let i = 0; i < data.length; i++) data[i] = Math.sqrt(Math.min(1, Math.max(0, (values[i] * k) / top))) * 255 + 0.5;
    return { data, width, height, ...(created && { base: created }) };
  }
}
