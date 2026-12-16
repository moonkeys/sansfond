// Lecture image par image et export vidéo avec transparence.
import {
  ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Output, Quality,
  VideoSampleSink, WebMOutputFormat, canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
import { ZipBuilder } from './zip.js';

const USUAL_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];

export class UserError extends Error {}

const abortError = () => new DOMException('Export annulé', 'AbortError');

async function open(file, scale) {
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
    const even = (v) => Math.max(2, Math.round((v * scale) / 2) * 2);
    const w = await track.getDisplayWidth(), h = await track.getDisplayHeight();
    return { input, track, width: scale < 1 ? even(w) : w, height: scale < 1 ? even(h) : h };
  } catch (e) {
    input.dispose();
    throw e;
  }
}

/** Dessine l'échantillon décodé (rotation comprise) dans un canvas réutilisé. */
function framePainter(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  return (sample) => {
    ctx.clearRect(0, 0, width, height);
    sample.draw(ctx, 0, 0, width, height);
    return canvas;
  };
}

/**
 * WebM VP9 avec couche alpha, son conservé.
 * range : { start, end } en secondes ; scale : facteur de réduction de l'image (1 = taille d'origine).
 * @param {(frame: OffscreenCanvas) => Promise<HTMLCanvasElement>} renderFrame
 */
export async function exportWebM({ file, range, scale, renderFrame, onProgress, signal }) {
  const { input, track, width, height } = await open(file, scale);
  try {
    const quality = new Quality('very-high');
    let codec = null;
    for (const c of ['vp9', 'vp8']) {
      if (await canEncodeVideo(c, { width, height, quality, alpha: 'keep' })) { codec = c; break; }
    }
    if (!codec) throw new UserError('Ce navigateur ne sait pas encoder de WebM transparent. Choisissez la séquence PNG, ou utilisez Chrome ou Edge.');

    const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
    const paint = framePainter(width, height);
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
export async function exportPngSequence({ file, name, range, scale, renderFrame, onProgress, signal }) {
  const { input, track, width, height } = await open(file, scale);
  try {
    const { averagePacketRate } = await track.computePacketStats(200);
    const near = USUAL_RATES.reduce((a, b) => (Math.abs(b - averagePacketRate) < Math.abs(a - averagePacketRate) ? b : a));
    const fps = Math.abs(near - averagePacketRate) / near < 0.03 ? near : Math.max(1, Math.round(averagePacketRate));
    const start = Math.max(range.start, await track.getFirstTimestamp());
    const end = Math.min(range.end, await track.computeDuration());
    const count = Math.max(1, Math.round((end - start) * fps));

    const zip = new ZipBuilder();
    const paint = framePainter(width, height);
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
