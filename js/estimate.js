// Durée et poids d'un export, avant de le lancer. On exporte pour de vrai quelques images prises dans le clip,
// puis on compte. Les exports terminés corrigent les estimations suivantes.

const STORE = 'sansfond-mesures-1';
const KEY_EVERY = 2; // secondes entre deux images complètes d'un WebM
let rates = {};
try { rates = JSON.parse(localStorage.getItem(STORE)) ?? {}; } catch { /* navigation privée, ou données abîmées */ }

/** Retient une mesure, adoucie par les précédentes. */
function learn(key, value, weight = 0.5) {
  if (!(value > 0) || !Number.isFinite(value)) return;
  rates[key] = rates[key] ? rates[key] * (1 - weight) + value * weight : value;
  try { localStorage.setItem(STORE, JSON.stringify(rates)); } catch { /* tant pis : on remesurera */ }
}

/** Secondes par image d'un modèle d'IA, notées à chaque calcul. */
export const learnPace = (model, seconds) => learn(`ia:${model}`, seconds, 0.2);
export const paceOf = (name, usual) => rates[`ia:${name}`] ?? usual;

/** Passages d'essai : trois petits bouts répartis dans ce qui sera exporté. */
export function sampleRanges(ranges, fps, frames = 8) {
  const total = ranges.reduce((sum, [a, b]) => sum + b - a, 0), length = frames / fps;
  if (total <= length * 4) return ranges;
  return [1 / 6, 1 / 2, 5 / 6].map((part) => {
    let at = total * part;
    for (const [a, b] of ranges) {
      if (at < b - a) { const start = Math.max(a, Math.min(a + at, b - length)); return [start, Math.min(b, start + length)]; }
      at -= b - a;
    }
    return ranges.at(-1);
  });
}

/** Chronomètre d'un essai. Aller d'un bout à l'autre du clip prend du temps que l'export n'aura pas à passer. */
export class Stopwatch {
  #first = 0; #last = 0; #gaps = []; #jump = false; #jumps = [];
  #time = -1;
  tick(time, step) {
    const now = performance.now();
    if (!this.#first) this.#first = now;
    else (Math.abs(time - this.#time) > step * 2.5 ? this.#jumps : this.#gaps).push(now - this.#last);
    this.#last = now;
    this.#time = time;
  }
  /** Secondes par image. */
  stop() {
    const gaps = this.#gaps.sort((a, b) => a - b), usual = gaps[gaps.length >> 1] ?? 0;
    const lost = this.#jumps.reduce((sum, gap) => sum + Math.max(0, gap - usual), 0);
    return (performance.now() - this.#first - lost) / 1000 / (this.#gaps.length + this.#jumps.length + 1);
  }
}

/**
 * Poids d'une image. En WebM, on compte à part les images complètes, bien plus lourdes, et on écarte celles
 * qui suivent un saut d'un bout à l'autre, que le vrai export n'aura pas.
 * Renvoie { bytes, key } : poids d'une image ordinaire et d'une image complète.
 */
export async function weigh(blob, type, frames, ranges) {
  if (type !== 'webm') return { bytes: blob.size / frames, key: 0 };
  const { packetSizes } = await import('./video.js');
  const sizes = await packetSizes(blob), starts = [];
  let t = 0;
  for (const [a, b] of ranges) { starts.push(t); t += b - a; }
  const usual = sizes.filter((p) => !p.key && !starts.some((s) => Math.abs(p.time - s) < 0.02)), mean = (list) => list.reduce((sum, p) => sum + p.bytes, 0) / (list.length || 1);
  return { bytes: mean(usual.length ? usual : sizes), key: mean(sizes.filter((p) => p.key)) };
}

/** Note un essai : il servira aussi aux autres fichiers du lot. what : { type, mode, pixels } */
export function learnTrial({ type, mode, pixels }, { seconds, bytes, key }) {
  learn(`temps:${type}:${mode}`, seconds / pixels);
  learn(`poids:${type}`, bytes / pixels);
  if (key) learn(`pleine:${type}`, key / pixels);
}

/** Compare la durée d'un export terminé à celle annoncée. Le poids dépend trop du contenu pour en tirer une règle. */
export function learnResult(type, guess, seconds) {
  if (guess?.tried && guess.frames >= 60) learn(`juste:${type}`, seconds / (guess.seconds / guess.fix), 0.4);
}

/**
 * Estime un export. what : { type, mode, model, pixels, frames, length, ready, sound } ; trial : mesures de ce fichier, sinon
 * celles des précédents. ready : images déjà détourées. Renvoie null tant qu'on n'a aucune mesure.
 */
export function estimate({ type, mode, model, pixels, frames, length, ready = 0, sound = 0 }, trial = null) {
  const one = (key) => (rates[key] ? rates[key] * pixels : null);
  // Méthode jamais mesurée dans ce format : l'encodage, de loin le plus long, reste le même.
  const near = [mode, 'chroma', 'mix', 'ai'].map((m) => `temps:${type}:${m}`).find((key) => rates[key]);
  const seconds = trial?.seconds ?? one(near), bytes = trial?.bytes ?? one(`poids:${type}`);
  const pace = mode === 'chroma' ? 0 : rates[`ia:${model}`];
  if (seconds === null || bytes === null || pace === undefined) return null;
  const fix = Math.min(2, Math.max(0.5, rates[`juste:${type}`] ?? 1));
  const full = type === 'webm' ? Math.min(frames, Math.ceil(length / KEY_EVERY)) : 0;
  return {
    frames, fix, tried: !!trial,
    seconds: (seconds * frames + pace * Math.max(0, frames - ready)) * fix,
    bytes: (bytes * (frames - full) + (trial?.key ?? one(`pleine:${type}`) ?? bytes) * full) + sound * length,
  };
}

/** Arrondi à l'œil : annoncer « 47 s » laisserait croire à une précision qu'on n'a pas. */
export function about(seconds) {
  const s = Math.max(1, seconds), near = (v, by) => Math.max(by, Math.round(v / by) * by);
  if (s < 10) return `${Math.round(s)} s`;
  if (s < 55) return `${near(s, 5)} s`;
  if (s < 600) return `${String(near(s / 60, 0.5)).replace('.', ',')} min`;
  if (s < 3300) return `${near(s / 60, 5)} min`;
  return `${String(near(s / 3600, 0.5)).replace('.', ',')} h`;
}
export function weight(n) {
  if (n < 1e6) return `${Math.max(1, Math.round(n / 1e3))} ko`;
  if (n < 9.95e6) return `${(n / 1e6).toFixed(1).replace('.', ',')} Mo`;
  const two = (v) => { const by = 10 ** Math.max(0, Math.floor(Math.log10(v)) - 1); return Math.round(v / by) * by; };
  return n < 995e6 ? `${two(n / 1e6)} Mo` : `${(n / 1e9).toFixed(1).replace('.', ',')} Go`;
}
