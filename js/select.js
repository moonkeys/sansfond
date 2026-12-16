// Objets choisis au clic : contour trouvé par l'IA, puis suivi dans la vidéo.
// Un objet : { kind: 'object', type: 'keep' | 'erase', points, level, mask, aspect, time, follow, track }
// Ses masques font 256 × 256 pour toute l'image ; positif = dedans, et la valeur dit à quel point.

export const SIDE = 256;
const STEP = 0.12;  // secondes entre deux analyses ; entre les deux, le contour est interpolé
const CHUNK = 1.5;  // secondes relues d'un coup pour remonter le temps

/** Dialogue avec le worker. */
export class Selector {
  #worker = null;
  #jobs = new Map();
  #id = 0;
  #seen = null;
  onProgress = () => {};

  #start() {
    const w = this.#worker = new Worker(new URL('./select.worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      if (data.type === 'progress') { this.onProgress(data.loaded, data.total); return; }
      const job = this.#jobs.get(data.id);
      this.#jobs.delete(data.id);
      if (data.type === 'result') job?.resolve(data.result); else job?.reject(new Error(data.message));
    };
    w.onerror = (e) => this.#stop(new Error(e.message || 'Le module de sélection n’a pas pu démarrer'));
  }

  #stop(error) {
    this.#worker?.terminate();
    this.#worker = this.#seen = null;
    for (const job of this.#jobs.values()) job.reject(error);
    this.#jobs.clear();
  }

  cancel() { this.#stop(new DOMException('Sélection interrompue', 'AbortError')); }

  /**
   * source : nouvelle image à analyser, ou null pour reprendre la précédente.
   * points : [x, y, 1 dedans ou 0 dehors], de 0 à 1.
   * name : nom de l'image, pour ne pas la réanalyser si elle vient de l'être.
   */
  async ask(source, points, name = null) {
    const bitmap = source && (!name || name !== this.#seen) && await createImageBitmap(source, { resizeWidth: 1024, resizeHeight: 1024, resizeQuality: 'medium' });
    if (!this.#worker) this.#start();
    if (bitmap) this.#seen = name;
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      this.#jobs.set(id, { resolve, reject });
      this.#worker.postMessage({ id, bitmap, points }, bitmap ? [bitmap] : []);
    });
  }
}

/** Les trois propositions du modèle, de la plus petite à la plus grande, et la plus sûre. */
export function proposals({ masks }) {
  const list = masks.map((m) => {
    let area = 0, strict = 0, loose = 0;
    for (const v of m.data) { area += v > 0 ? 1 : 0; strict += v > 8 ? 1 : 0; loose += v > -8 ? 1 : 0; }
    // Un contour franc vaut mieux qu'une bonne note : le modèle surestime les petits détails.
    return { data: m.data, area, value: m.score + strict / (loose || 1) };
  }).filter((m) => m.area > 8).sort((a, b) => a.area - b.area);
  return { list, best: list.reduce((b, m, i) => (m.value > list[b].value ? i : b), 0) };
}

/** Centre, surface et points bien à l'intérieur d'un masque. */
function describe(mask) {
  let sx = 0, sy = 0, n = 0;
  const depth = new Uint16Array(SIDE * SIDE);
  for (let y = 0, i = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++, i++) {
      if (mask[i] <= 0) continue;
      sx += x; sy += y; n++;
      depth[i] = 1 + Math.min(x ? depth[i - 1] : 0, y ? depth[i - SIDE] : 0);
    }
  }
  if (!n) return null;
  for (let y = SIDE - 1; y >= 0; y--) {
    for (let x = SIDE - 1; x >= 0; x--) {
      const i = y * SIDE + x;
      if (depth[i]) depth[i] = Math.min(depth[i], 1 + (x < SIDE - 1 ? depth[i + 1] : 0), 1 + (y < SIDE - 1 ? depth[i + SIDE] : 0));
    }
  }
  // Points les plus profonds, espacés : un objet long en a besoin de plusieurs.
  const inside = [];
  for (let k = 0; k < 4; k++) {
    let best = -1, top = 0;
    for (let i = 0; i < depth.length; i++) {
      if (!depth[i]) continue;
      let gap = 48;
      for (const p of inside) gap = Math.min(gap, Math.hypot((i % SIDE) - p[0], ((i / SIDE) | 0) - p[1]));
      const value = Math.min(depth[i], 12) * (inside.length ? gap : 48);
      if (value > top) { top = value; best = i; }
    }
    if (best < 0) break;
    inside.push([best % SIDE, (best / SIDE) | 0]);
  }
  return { centre: [sx / n, sy / n], area: n, inside };
}

/** Copie d'un masque décalée de (dx, dy). */
function shifted(mask, dx, dy) {
  const out = new Int8Array(mask.length).fill(-127);
  for (let y = Math.max(0, dy); y < Math.min(SIDE, SIDE + dy); y++) {
    for (let x = Math.max(0, dx); x < Math.min(SIDE, SIDE + dx); x++) out[y * SIDE + x] = mask[(y - dy) * SIDE + x - dx];
  }
  return out;
}

/** Recouvrement de deux masques : 1 = identiques. */
function overlap(a, b) {
  let both = 0, any = 0;
  for (let i = 0; i < a.length; i++) { const p = a[i] > 0, q = b[i] > 0; both += p && q ? 1 : 0; any += p || q ? 1 : 0; }
  return any ? both / any : 0;
}

const unit = (v) => Math.min(0.999, Math.max(0.001, (v + 0.5) / SIDE));
const eyes = () => new OffscreenCanvas(SIDE, SIDE).getContext('2d', { willReadFrequently: true });

/** Retrouve un objet d'une image à la suivante à partir de son dernier masque. */
class Follower {
  #ctx = eyes();
  #before = null;

  constructor(selector, mask) {
    this.selector = selector;
    this.last = mask;
    this.look = describe(mask);
    this.size = this.look.area; // taille habituelle : une partie oubliée doit pouvoir revenir
    this.speed = [0, 0];
  }

  /** Renvoie le masque de l'objet dans cette image, ou null s'il n'y est plus. */
  async next(canvas) {
    const [vx, vy] = this.speed.map(Math.round), expected = shifted(this.last, vx, vy);
    this.#ctx.drawImage(canvas, 0, 0, SIDE, SIDE);
    const { data: now } = this.#ctx.getImageData(0, 0, SIDE, SIDE);
    const points = this.look.inside.map(([x, y]) => [unit(x + vx), unit(y + vy), 1]);
    let answer = await this.selector.ask(canvas, points), best = this.#closest(answer, expected);
    // Perdu : on retente avec le point le plus sûr, à la place prévue puis à l'ancienne.
    for (const [dx, dy] of [[vx, vy], [0, 0]]) {
      if (best && answer.present) break;
      const [x, y] = this.look.inside[0];
      points.splice(0, points.length, [unit(x + dx), unit(y + dy), 1]);
      answer = await this.selector.ask(null, points);
      best = this.#closest(answer, dx || dy ? expected : this.last);
    }
    // Une partie manque : on la montre du doigt, si c'est bien toujours elle qu'on voit à cet endroit.
    for (let i = 0; i < 2 && best && this.#before; i++) {
      const gone = describe(expected.map((v, j) => (v > 0 && best.data[j] <= 0 ? 1 : -1)));
      if (!gone || gone.area < this.look.area * 0.08) break;
      const spot = gone.inside.find(([x, y]) => this.#sameColour(now, x, y, vx, vy));
      if (!spot) break;
      points.push([unit(spot[0]), unit(spot[1]), 1]);
      answer = await this.selector.ask(null, points);
      const better = this.#closest(answer, expected);
      if (!better || better.value <= best.value) break;
      best = better;
    }
    const found = answer.present && best ? describe(best.data) : null;
    if (!found || found.area < this.look.area * 0.3 || found.area > this.look.area * 3) { this.speed = [0, 0]; return null; }
    this.speed = [0, 1].map((i) => Math.max(-20, Math.min(20, (found.centre[i] - this.look.centre[i] + this.speed[i]) / 2)));
    this.look = found;
    this.size += (found.area - this.size) * 0.1;
    this.last = best.data;
    this.#before = now;
    return best.data;
  }

  /** Proposition la plus proche de ce qu'on attend, si elle lui ressemble un peu. */
  #closest({ masks }, expected) {
    let best = null;
    for (const { data, score } of masks) {
      const same = overlap(expected, data);
      if (same <= 0.25) continue;
      let area = 0;
      for (const v of data) area += v > 0 ? 1 : 0;
      const value = same + Math.min(area / this.size, this.size / area) * 0.8 + score * 0.1;
      if (value > (best?.value ?? 0)) best = { data, same, value };
    }
    return best;
  }

  #sameColour(now, x, y, vx, vy) {
    let sum = 0, n = 0;
    for (let v = -1; v <= 1; v++) {
      for (let u = -1; u <= 1; u++) {
        const a = ((y + v) * SIDE + x + u) * 4, b = ((y + v - vy) * SIDE + x + u - vx) * 4;
        if (now[a + 3] === undefined || this.#before[b + 3] === undefined) continue;
        for (let c = 0; c < 3; c++) sum += Math.abs(now[a + c] - this.#before[b + c]);
        n += 3;
      }
    }
    return n > 0 && sum / n < 28;
  }
}

/** Suit l'objet sur tout le passage, en reprenant là où un suivi précédent s'était arrêté. */
export async function followObject({ selector, file, object, cut, signal, onProgress, onUpdate }) {
  const { smallFrames } = await import('./video.js');
  const start = Math.min(cut.start, object.time), end = Math.max(cut.end, object.time + 0.001);
  const old = object.track;
  let keys = old ? [...old.keys] : [{ time: object.time, mask: object.mask }];
  const from = { start: old?.start ?? object.time, end: old?.end ?? object.time };
  const total = Math.max(0.001, (end - from.end > 0.01 ? end - from.end : 0) + (from.start - start > 0.01 ? from.start - start : 0));
  let done = 0;
  const state = () => ({ start: Math.min(from.start, keys[0].time), end: Math.max(from.end, keys.at(-1).time), keys });
  const read = (a, b, every) => smallFrames({ file, crop: null, start: a, end: b, long: 1024, every, signal });
  const follower = (list) => new Follower(selector, (list.find((k) => k.mask) ?? object).mask);

  if (end - from.end > 0.01) {
    const ahead = follower([...keys].reverse()), base = done;
    for await (const { canvas, time } of read(from.end, end, STEP)) {
      if (time < keys.at(-1).time + 0.005) continue;
      const mask = await ahead.next(canvas);
      signal.throwIfAborted();
      keys = [...keys, { time, mask }];
      done = base + time - from.end;
      onProgress(Math.min(1, done / total));
      onUpdate(state());
    }
    signal.throwIfAborted();
    done = base + end - from.end;
  }
  if (from.start - start > 0.01) {
    const back = follower(keys), base = done;
    let last = from.start;
    while (last > start + 0.001) {
      const a = Math.max(start, last - CHUNK), frames = [];
      for await (const { canvas, time } of read(a, last, STEP)) if (time < last - 0.005) frames.push({ time, image: await createImageBitmap(canvas) });
      for (const { time, image } of frames.reverse()) {
        if (!signal.aborted) {
          const mask = await back.next(image);
          keys = [{ time, mask }, ...keys];
          done = base + from.start - time;
          onProgress(Math.min(1, done / total));
          onUpdate(state());
        }
        image.close();
      }
      signal.throwIfAborted();
      last = Math.min(a, keys[0].time);
    }
  }
  return { start, end, keys };
}

/** Masque de l'objet à un instant : entre deux analyses, le contour glisse de l'une à l'autre. */
function maskAt(object, time) {
  const track = object.track ?? object.partial;
  if (!object.follow || !track) return { mask: object.mask };
  const { keys } = track;
  let lo = 0, hi = keys.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (keys[mid].time <= time + 0.003) lo = mid; else hi = mid - 1; }
  const a = keys[lo], b = keys[lo + 1];
  if (!b || time <= a.time) return { mask: a.mask };
  const u = Math.min(1, (time - a.time) / (b.time - a.time));
  if (!a.mask || !b.mask) return { mask: u < 0.5 ? a.mask : b.mask };
  a.pose ??= pose(a.mask, object.aspect);
  b.pose ??= pose(b.mask, object.aspect);
  // Un objet allongé tourne ; sur un objet rond, l'angle ne veut rien dire.
  let turn = a.pose.long && b.pose.long ? b.pose.angle - a.pose.angle : 0;
  if (turn > Math.PI / 2) turn -= Math.PI; else if (turn < -Math.PI / 2) turn += Math.PI;
  if (Math.abs(turn) > 0.6) turn = 0;
  return { mask: a.mask, next: b.mask, u, from: a.pose.centre, to: b.pose.centre, turn };
}

/** Centre et orientation d'un masque ; aspect : largeur de l'image divisée par sa hauteur. */
function pose(mask, aspect = 1) {
  let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
  for (let y = 0, i = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++, i++) {
    if (mask[i] <= 0) continue;
    n++; sx += x; sy += y; xx += x * x; yy += y * y; xy += x * y;
  }
  const cx = sx / n, cy = sy / n, a = (xx / n - cx * cx) * aspect * aspect, b = yy / n - cy * cy, c = (xy / n - cx * cy) * aspect;
  const gap = Math.hypot(a - b, 2 * c);
  return { centre: [cx, cy], angle: Math.atan2(2 * c, a - b) / 2, long: a + b + gap > 2 * (a + b - gap) };
}

// Passe d'un masque signé à une couverture de 0 à 255, adoucie au bord.
const COVER = Uint8Array.from({ length: 256 }, (_, i) => 255 / (1 + Math.exp(-((i << 24) >> 24) * 0.2)));

const solids = new WeakMap();
/** Le modèle hésite parfois en plein milieu d'un objet : loin du contour, on tranche, pour ne pas laisser de voile. */
function solid(mask) {
  let out = solids.get(mask);
  if (out) return out;
  const R = 3, inside = new Uint8Array(mask.length), row = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) inside[i] = mask[i] > 0 ? 1 : 0;
  // Part de points dedans dans le carré voisin, en deux passes.
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      let n = 0;
      for (let d = -R; d <= R; d++) n += inside[y * SIDE + Math.min(SIDE - 1, Math.max(0, x + d))];
      row[y * SIDE + x] = n;
    }
  }
  out = new Int8Array(mask);
  const all = (2 * R + 1) ** 2;
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      let n = 0;
      for (let d = -R; d <= R; d++) n += row[Math.min(SIDE - 1, Math.max(0, y + d)) * SIDE + x];
      const i = y * SIDE + x;
      if (n === all) out[i] = Math.max(out[i], 60); else if (!n) out[i] = Math.min(out[i], -60);
    }
  }
  solids.set(mask, out);
  return out;
}

/** Compose les objets d'un instant : rouge = enlever, vert = garder. Renvoie null s'il n'y en a pas. */
export function drawObjects(objects, time) {
  if (!objects.length) return null;
  const data = new Uint8Array(SIDE * SIDE * 4);
  const clamp = (v) => (v < 0 ? 0 : v > SIDE - 1 ? SIDE - 1 : (v + 0.5) | 0);
  for (const object of objects) {
    const { mask: raw, next: after, u, from, to, turn } = maskAt(object, time), mask = raw && solid(raw), next = after && solid(after), channel = object.type === 'erase' ? 0 : 1;
    if (!mask) continue;
    if (!next) {
      for (let i = 0; i < mask.length; i++) data[i * 4 + channel] = Math.max(data[i * 4 + channel], COVER[mask[i] & 255]);
      continue;
    }
    // Chaque point est cherché dans les deux masques, ramenés à la position et à l'angle de cet instant.
    const k = object.aspect ?? 1, mx = from[0] + (to[0] - from[0]) * u, my = from[1] + (to[1] - from[1]) * u;
    const ca = Math.cos(-turn * u), sa = Math.sin(-turn * u), cb = Math.cos(turn * (1 - u)), sb = Math.sin(turn * (1 - u));
    for (let y = 0, i = channel; y < SIDE; y++) {
      const py = y - my;
      for (let x = 0; x < SIDE; x++, i += 4) {
        const px = (x - mx) * k;
        const a = mask[clamp(from[1] + px * sa + py * ca) * SIDE + clamp(from[0] + (px * ca - py * sa) / k)];
        const b = next[clamp(to[1] + px * sb + py * cb) * SIDE + clamp(to[0] + (px * cb - py * sb) / k)];
        const c = COVER[(a * (1 - u) + b * u) & 255];
        if (c > data[i]) data[i] = c;
      }
    }
  }
  return { data, width: SIDE, height: SIDE, erased: objects.some((o) => o.type === 'erase') };
}
