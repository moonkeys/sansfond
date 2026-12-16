// Lecture image par image et export vidéo avec transparence.
import {
  ALL_FORMATS, AudioBufferSink, BlobSource, BufferTarget, CanvasSink, Conversion, Input, Output, Quality,
  VideoSampleSink, WebMOutputFormat, canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
import { ZipBuilder } from './zip.js';

const USUAL_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];

export class UserError extends Error {}

const abortError = () => new DOMException('Export annulé', 'AbortError');

async function open(file, { scale = 1, crop = null } = {}) {
  if (!('VideoDecoder' in self)) {
    throw new UserError('Ce navigateur ne permet pas l’export vidéo. Utilisez une version récente de Chrome ou Edge.');
  }
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    if (!(await input.canRead())) throw new UserError('Ce conteneur vidéo n’est pas pris en charge. Essayez un MP4, un MOV ou un WebM.');
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new UserError('Ce fichier ne contient pas de piste vidéo.');
    if (!(await track.canDecode())) {
      throw new UserError(`Ce navigateur ne sait pas décoder cette vidéo (codec ${await track.getCodec() ?? 'inconnu'}). Convertissez-la en MP4 H.264.`);
    }
    const full = { x: 0, y: 0, w: await track.getDisplayWidth(), h: await track.getDisplayHeight() };
    const area = crop ?? full;
    const even = (v) => (scale < 1 ? Math.max(2, Math.round((v * scale) / 2) * 2) : v);
    return { input, track, area, width: even(area.w), height: even(area.h) };
  } catch (e) {
    input.dispose();
    throw e;
  }
}

/** Dessine la zone gardée de l'image décodée (rotation comprise) dans un canvas réutilisé. */
function framePainter(area, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  return (sample) => {
    ctx.clearRect(0, 0, width, height);
    sample.draw(ctx, area.x, area.y, area.w, area.h, 0, 0, width, height);
    return canvas;
  };
}

async function frameRate(track) {
  const { averagePacketRate: rate } = await track.computePacketStats(200);
  const near = USUAL_RATES.reduce((a, b) => (Math.abs(b - rate) < Math.abs(a - rate) ? b : a));
  return Math.abs(near - rate) / near < 0.03 ? near : Math.max(1, Math.round(rate) || 25);
}

/** Une image représentative et la durée, pour la liste des fichiers. */
export async function readPoster(file, height) {
  const { input, track } = await open(file);
  try {
    const first = await track.getFirstTimestamp(), duration = await input.computeDuration();
    const shot = await new CanvasSink(track, { height }).getCanvas(Math.max(first, Math.min(1, duration / 3)));
    return { canvas: shot?.canvas, duration };
  } finally {
    input.dispose();
  }
}

/** Alimente la timeline : cadence, puis vignettes, puis forme d'onde, au fil de la lecture. */
export async function readTimeline({ file, duration, count, height, signal, onRate, onThumb, onPeaks }) {
  const { input, track } = await open(file);
  try {
    onRate(await frameRate(track));
    const first = await track.getFirstTimestamp();
    const times = Array.from({ length: count }, (_, i) => Math.max(first, ((i + 0.5) / count) * duration));
    let i = 0;
    for await (const shot of new CanvasSink(track, { height }).canvasesAtTimestamps(times)) {
      if (signal.aborted) return;
      if (shot) onThumb(times[i], shot.canvas);
      i++;
    }
    const audio = await input.getPrimaryAudioTrack();
    if (!audio || !(await audio.canDecode())) { onPeaks(null); return; }
    const peaks = new Float32Array(1600);
    let drawn = performance.now();
    onPeaks(peaks);
    for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers()) {
      if (signal.aborted) return;
      const data = buffer.getChannelData(0), stride = Math.max(1, data.length >> 7);
      for (let s = 0; s < data.length; s += stride) {
        const slot = Math.floor(((timestamp + s / buffer.sampleRate) / duration) * peaks.length);
        if (slot >= 0 && slot < peaks.length) peaks[slot] = Math.max(peaks[slot], Math.abs(data[s]));
      }
      if (performance.now() - drawn > 250) { onPeaks(peaks); drawn = performance.now(); }
    }
    onPeaks(peaks);
  } finally {
    input.dispose();
  }
}

/**
 * WebM VP9 avec couche alpha, son conservé.
 * range : { start, end } en secondes ; crop : { x, y, w, h } ou null ; scale : réduction (1 = taille d'origine).
 * @param {(frame: OffscreenCanvas) => Promise<HTMLCanvasElement>} renderFrame
 */
export async function exportWebM({ file, range, scale, crop, renderFrame, onProgress, signal }) {
  const { input, track, area, width, height } = await open(file, { scale, crop });
  try {
    const quality = new Quality('very-high');
    let codec = null;
    for (const c of ['vp9', 'vp8']) {
      if (await canEncodeVideo(c, { width, height, quality, alpha: 'keep' })) { codec = c; break; }
    }
    if (!codec) throw new UserError('Ce navigateur ne sait pas encoder de WebM transparent. Choisissez la séquence PNG, ou utilisez Chrome ou Edge.');

    const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
    const paint = framePainter(area, width, height);
    const conversion = await Conversion.init({
      input, output, showWarnings: false, trim: range,
      video: (t) => (t.id === track.id
        ? {
          codec, quality, alpha: 'keep', forceTranscode: true, allowRotationMetadata: false,
          processedWidth: width, processedHeight: height,
          process: (sample) => renderFrame(paint(sample)),
        }
        : { discard: true }),
    });
    if (!conversion.isValid) throw new UserError('Cette vidéo ne peut pas être convertie en WebM transparent. Essayez la séquence PNG.');
    const lostAudio = conversion.discardedTracks.some((d) => d.track.type === 'audio' && d.reason !== 'discarded_by_user');
    conversion.onProgress = (p) => onProgress(p);

    const cancel = () => conversion.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) throw abortError();
      await conversion.execute();
    } catch (e) {
      if (signal.aborted) throw abortError();
      throw e;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    return { blob: new Blob([output.target.buffer], { type: 'video/webm' }), lostAudio };
  } finally {
    input.dispose();
  }
}

/** Séquence PNG à cadence constante, dans un ZIP : importable dans tous les logiciels de montage. */
export async function exportPngSequence({ file, name, range, scale, crop, renderFrame, onProgress, signal }) {
  const { input, track, area, width, height } = await open(file, { scale, crop });
  try {
    const fps = await frameRate(track);
    const start = Math.max(range.start, await track.getFirstTimestamp());
    const end = Math.min(range.end, await track.computeDuration());
    const count = Math.max(1, Math.round((end - start) * fps));

    const zip = new ZipBuilder();
    const paint = framePainter(area, width, height);
    const folder = `${name}_${fps}ips`;
    const times = Array.from({ length: count }, (_, i) => start + (i + 0.01) / fps);
    let i = 0;
    for await (const sample of new VideoSampleSink(track).samplesAtTimestamps(times)) {
      if (signal.aborted) { sample?.close(); throw abortError(); }
      i++;
      if (!sample) continue;
      const frame = paint(sample);
      sample.close();
      const canvas = await renderFrame(frame);
      const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('Encodage PNG impossible');
      if (!(await zip.add(`${folder}/${name}_${String(i).padStart(5, '0')}.png`, png))) {
        throw new UserError('La séquence dépasse 4 Go, la limite du format ZIP. Exportez en WebM ou découpez la vidéo.');
      }
      onProgress(i / count);
    }
    return { blob: zip.finish(), fps };
  } finally {
    input.dispose();
  }
}
