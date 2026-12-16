// Retouches au pinceau : dessin des traits et suivi du mouvement sur le passage.
import { Tracker } from './track.js';

const ANALYSIS = 384; // grand côté des images analysées
const CHUNK = 1.5;    // secondes relues d'un coup pour remonter le temps

/** Trace un trait ; ses points vont de 0 à 1 dans l'image entière. */
function drawStroke(ctx, { points, size }, colour) {
  const { width: w, height: h } = ctx.canvas;
  ctx.strokeStyle = colour;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.lineWidth = size * Math.max(w, h);
  ctx.beginPath();
  points.forEach(([x, y], i) => ctx[i ? 'lineTo' : 'moveTo'](x * w, y * h));
  // Un simple clic pose un point.
  if (points.length === 1) ctx.lineTo(points[0][0] * w + 0.01, points[0][1] * h);
  ctx.stroke();
}

/** Le trait a-t-il besoin d'être suivi, ou suivi plus loin, pour couvrir ce passage ? */
export const needsTrack = (s, cut) => s.follow && !s.failed && (!s.track || s.track.start > cut.start + 0.01 || s.track.end < cut.end - 0.01);

/** Cherche la zone peinte sur chaque image du passage, vers l'avant puis vers l'arrière. */
export async function trackStroke({ file, stroke, key, cut, signal, onProgress }) {
  const { smallFrames } = await import('./video.js');
  const start = Math.min(cut.start, stroke.time), end = Math.max(cut.end, stroke.time + 0.001);
  const read = (from, to) => smallFrames({ file, crop: null, start: from, end: to, long: ANALYSIS, signal });
  const pixels = (canvas) => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  const after = [], before = [];
  let tracker = null, first = null, w = 0, h = 0;

  for await (const { canvas, time } of read(stroke.time, end)) {
    const px = pixels(canvas);
    if (!tracker) {
      ({ width: w, height: h } = canvas);
      const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
      drawStroke(ctx, stroke, '#fff');
      const ink = ctx.getImageData(0, 0, w, h).data, seed = new Uint8Array(w * h);
      for (let i = 0; i < seed.length; i++) seed[i] = ink[i * 4 + 3] > 127 ? 1 : 0;
      tracker = new Tracker(px, w, h, seed, key, stroke.type === 'erase');
      first = { px, time };
      after.push({ time, mask: tracker.start(px) });
    } else after.push({ time, mask: tracker.next(px) });
    onProgress((time - stroke.time) / (end - start));
  }
  signal.throwIfAborted();
  if (!tracker) return null;

  tracker.start(first.px);
  let last = first.time;
  while (last > start + 0.001) {
    const from = Math.max(start, last - CHUNK), frames = [];
    for await (const { canvas, time } of read(from, last)) if (time < last - 0.001) frames.push({ time, px: pixels(canvas) });
    signal.throwIfAborted();
    if (!frames.length) { last = from; continue; }
    for (const { time, px } of frames.reverse()) before.push({ time, mask: tracker.next(px) });
    last = Math.min(from, before.at(-1).time);
    onProgress((end - last) / (end - start));
  }
  const all = [...before.reverse(), ...after];
  return { start, end, w, h, times: all.map((f) => f.time), masks: all.map((f) => f.mask) };
}

/** Compose les retouches d'un instant : rouge = enlever, vert = garder. */
export class TouchLayer {
  #ctx = document.createElement('canvas').getContext('2d');
  #mask = new OffscreenCanvas(1, 1).getContext('2d');

  draw(strokes, w, h, time) {
    const { canvas } = this.#ctx, k = 768 / Math.max(w, h);
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    this.#ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const s of strokes) {
      if (s.follow && s.track) this.#drawMask(s, time);
      else drawStroke(this.#ctx, s, s.type === 'erase' ? '#f00' : '#0f0');
    }
    return canvas;
  }

  #drawMask({ type, track }, time) {
    const { times, masks, w, h } = track;
    let lo = 0, hi = times.length - 1; // dernière image commencée avant cet instant
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (times[mid] <= time + 0.003) lo = mid; else hi = mid - 1; }
    const mask = masks[lo], image = new ImageData(w, h), px = new Uint32Array(image.data.buffer);
    const colour = type === 'erase' ? 0xff0000ff : 0xff00ff00;
    for (let i = 0; i < px.length; i++) if (mask[i >> 3] >> (i & 7) & 1) px[i] = colour;
    if (this.#mask.canvas.width !== w || this.#mask.canvas.height !== h) Object.assign(this.#mask.canvas, { width: w, height: h });
    this.#mask.putImageData(image, 0, 0);
    const { width, height } = this.#ctx.canvas;
    this.#ctx.imageSmoothingQuality = 'high';
    this.#ctx.drawImage(this.#mask.canvas, 0, 0, width, height);
  }
}
