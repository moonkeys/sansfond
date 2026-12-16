// Lecture image par image et export vidéo avec transparence.
import {
  ALL_FORMATS, AudioBufferSink, AudioBufferSource, BlobSource, BufferTarget, CanvasSink, EncodedPacket,
  EncodedPacketSink, EncodedVideoPacketSource, Input, MovOutputFormat, Output, Quality, StreamTarget, VideoSample, VideoSampleSink, VideoSampleSource,
  WebMOutputFormat, canEncodeAudio, canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
import { ZipBuilder } from './zip.js';

const USUAL_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];

/** Erreur déjà expliquée en clair : inutile de réessayer. */
export class UserError extends Error { name = 'UserError'; }

/**
 * Exécute un export en le gardant interruptible : certains encodeurs se bloquent sans rien signaler.
 * run reçoit un signal et des onProgress et renderFrame surveillés.
 */
async function watched({ signal, onProgress, renderFrame, ...options }, run) {
  const stop = new AbortController();
  let last = performance.now(), rendering = 0, timer = 0;
  const beat = () => { last = performance.now(); };
  const trouble = new Promise((_, reject) => {
    const fail = (e) => { reject(e); stop.abort(); };
    if (signal.aborted) fail(abortError());
    signal.addEventListener('abort', () => fail(abortError()), { once: true, signal: stop.signal });
    // Le rendu peut attendre longtemps le chargement d'un modèle : ce temps-là ne compte pas.
    timer = setInterval(() => { if (!rendering && performance.now() - last > 60_000) fail(new Error('L’encodage est resté bloqué pendant une minute')); }, 1000);
  });
  trouble.catch(() => {});
  try {
    return await Promise.race([trouble, run({
      ...options, signal: stop.signal,
      onProgress: (p) => { beat(); onProgress(p); },
      renderFrame: async (...args) => {
        rendering++;
        try { return await renderFrame(...args); } finally { rendering--; beat(); }
      },
    })]);
  } finally {
    clearInterval(timer);
    stop.abort();
  }
}

const abortError = () => new DOMException('Export annulé', 'AbortError');

async function open(file, { scale = 1, crop = null, even: wantEven = false } = {}) {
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
    const area = { ...(crop ?? full) };
    // Les encodeurs WebM n'acceptent que des dimensions paires : on laisse une colonne ou une ligne.
    if (wantEven) { area.w -= area.w % 2; area.h -= area.h % 2; }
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

/** Images réduites d'une partie de la vidéo, dans l'ordre, pour les analyses. long : grand côté voulu ; every : écart minimal en secondes. */
export async function* smallFrames({ file, crop, start, end, long, every = 0, signal }) {
  const { input, track, area } = await open(file, { crop });
  try {
    const k = Math.min(1, long / Math.max(area.w, area.h));
    const paint = framePainter(area, Math.max(2, Math.round(area.w * k)), Math.max(2, Math.round(area.h * k)));
    let next = -Infinity;
    for await (const sample of new VideoSampleSink(track).samples(start, end)) {
      if (signal.aborted) { sample.close(); return; }
      if (sample.timestamp < next) { sample.close(); continue; }
      next = sample.timestamp + every - 0.002;
      const canvas = paint(sample), time = sample.timestamp;
      sample.close();
      yield { canvas, time };
    }
  } finally {
    input.dispose();
  }
}

/** Passages à exporter, ramenés à ce que contient vraiment la vidéo, et leur durée totale. */
async function clampRanges(ranges, track) {
  const first = await track.getFirstTimestamp(), last = await track.computeDuration();
  const list = ranges.map(([a, b]) => [Math.max(a, first), Math.min(b, last)]).filter(([a, b]) => b - a > 0.001);
  if (!list.length) throw new UserError('Le passage choisi ne contient aucune image. Élargissez-le dans la timeline.');
  return { list, total: list.reduce((sum, [a, b]) => sum + b - a, 0) };
}

/** Instants des images d'un export à cadence constante, passages mis bout à bout. */
const steadyTimes = (list, fps) => list.flatMap(([a, b]) => Array.from({ length: Math.max(1, Math.round((b - a) * fps)) }, (_, i) => a + (i + 0.01) / fps));

async function frameRate(track) {
  const { averagePacketRate: rate } = await track.computePacketStats(200);
  const near = USUAL_RATES.reduce((a, b) => (Math.abs(b - rate) < Math.abs(a - rate) ? b : a));
  return Math.abs(near - rate) / near < 0.03 ? near : Math.max(1, Math.round(rate) || 25);
}

/** Poids de chaque image d'une vidéo, transparence comprise : [{ time, bytes, key }]. */
export async function packetSizes(blob) {
  const { input, track } = await open(blob);
  try {
    const list = [];
    for await (const p of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
      list.push({ time: p.timestamp, bytes: p.byteLength + (p.sideData.alphaByteLength ?? 0), key: p.type === 'key' });
    }
    return list;
  } finally {
    input.dispose();
  }
}

/** Une image représentative et de quoi estimer l'export, pour la liste des fichiers. */
export async function readPoster(file, height) {
  const { input, track, area } = await open(file);
  try {
    const first = await track.getFirstTimestamp(), duration = await input.computeDuration();
    const shot = await new CanvasSink(track, { height }).getCanvas(Math.max(first, Math.min(1, duration / 3)));
    return { canvas: shot?.canvas, duration, width: area.w, height: area.h, fps: await frameRate(track), sound: !!(await input.getPrimaryAudioTrack()) };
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
 * ranges : passages gardés [[début, fin], ...] en secondes, mis bout à bout ; crop : { x, y, w, h } ou null ; scale : réduction (1 = taille d'origine).
 * @param {(frame: OffscreenCanvas, time: number) => Promise<HTMLCanvasElement>} renderFrame
 */
export const exportWebM = (options) => watched(options, webm);
async function webm({ file, ranges, scale, crop, safe, renderFrame, onProgress, signal }) {
  const { input, track, area, width, height } = await open(file, { scale, crop, even: true });
  const disk = await scratchFile('webm').catch(() => null);
  let kept = false;
  const output = new Output({ format: new WebMOutputFormat(), target: disk ? new StreamTarget(disk.writable, { chunked: true }) : new BufferTarget() });
  try {
    // L'encodeur de la carte graphique se bloque sur certaines vidéos sans être plus rapide, sauf en 4K.
    const software = width * height < 3e6;
    const options = { quality: new Quality('very-high'), alpha: 'keep', hardwareAcceleration: software !== !!safe ? 'prefer-software' : 'no-preference' };
    let codec = null;
    for (const c of ['vp9', 'vp8']) {
      for (const hardwareAcceleration of [options.hardwareAcceleration, 'no-preference']) {
        if (!codec && await canEncodeVideo(c, { width, height, ...options, hardwareAcceleration })) { codec = c; options.hardwareAcceleration = hardwareAcceleration; }
      }
    }
    if (!codec) throw new UserError('Ce navigateur ne sait pas encoder de WebM transparent. Choisissez un autre format, ou utilisez Chrome ou Edge.');

    const { list, total } = await clampRanges(ranges, track);
    const video = new VideoSampleSource({ codec, ...options });
    output.addVideoTrack(video);
    const sound = await soundOf(input, list, signal, 'opus');
    if (sound.source) output.addAudioTrack(sound.source);
    await output.start();

    const sendImages = async () => {
      const paint = framePainter(area, width, height);
      let base = 0; // durée déjà écrite
      for (const [start, end] of list) {
        for await (const sample of new VideoSampleSink(track).samples(start, end)) {
          if (signal.aborted) { sample.close(); throw abortError(); }
          const frame = paint(sample), { timestamp: time, duration } = sample;
          sample.close();
          const from = base + Math.max(0, time - start), to = base + Math.min(end - start, time + duration - start);
          const shot = new VideoSample(await renderFrame(frame, time), { timestamp: from, duration: Math.max(0.001, to - from) });
          try { await video.add(shot); } finally { shot.close(); }
          onProgress(Math.min(1, to / total));
        }
        base += end - start;
      }
      video.close();
    };
    await Promise.all([sendImages(), sound.send()]);
    if (signal.aborted) throw abortError();
    await output.finalize();
    kept = true;
    return { blob: disk ? await disk.file() : new Blob([output.target.buffer], { type: 'video/webm' }), release: disk?.remove, lostAudio: sound.lost };
  } catch (e) {
    if (signal.aborted) throw abortError();
    throw e;
  } finally {
    if (!kept) output.cancel().catch(() => {}).then(() => disk?.remove());
    input.dispose();
  }
}

/** Son du passage. Un son illisible n'empêche pas l'export : il est signalé par « lost ». */
async function soundOf(input, ranges, signal, codec) {
  const track = await input.getPrimaryAudioTrack();
  const result = { source: null, lost: false, send: async () => {} };
  if (!track) return result;
  const transform = { sampleRate: 48000, numberOfChannels: Math.min(2, await track.getNumberOfChannels()) };
  if (!(await track.canDecode()) || (codec === 'opus' && !(await canEncodeAudio(codec, transform)))) return { ...result, lost: true };
  const source = result.source = new AudioBufferSource(codec === 'opus' ? { codec, quality: new Quality('high'), transform } : { codec });
  result.send = async () => {
    const silence = (seconds, { sampleRate, numberOfChannels }) => source.add(new AudioBuffer({ length: Math.round(seconds * sampleRate), numberOfChannels, sampleRate }));
    try {
      let format = null;
      for (const [i, [start, end]] of ranges.entries()) {
        let at = start; // instant jusqu'où le son est écrit
        for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(start, end)) {
          if (signal.aborted) return;
          const { sampleRate: rate, numberOfChannels: channels, length } = format = buffer;
          const from = Math.max(0, Math.round((at - timestamp) * rate)), to = Math.min(length, Math.round((end - timestamp) * rate));
          if (to <= from) continue;
          if (timestamp - at > 0.02) { await silence(timestamp - at, buffer); at = timestamp; }
          const part = new AudioBuffer({ length: to - from, numberOfChannels: channels, sampleRate: rate });
          for (let c = 0; c < channels; c++) part.copyToChannel(buffer.getChannelData(c).subarray(from, to), c);
          await source.add(part);
          at += part.length / rate;
        }
        // Un passage au son trop court décalerait tous les suivants.
        if (i < ranges.length - 1 && end - at > 0.001) await silence(end - at, format ?? { sampleRate: 48000, numberOfChannels: transform.numberOfChannels });
      }
    } catch (e) {
      if (signal.aborted) return;
      console.warn('Son interrompu', e);
      result.lost = true;
    }
    source.close();
  };
  return result;
}

/** Séquence PNG à cadence constante, dans un ZIP : importable dans tous les logiciels de montage. */
export const exportPngSequence = (options) => watched(options, pngSequence);
async function pngSequence({ file, name, ranges, scale, crop, renderFrame, onProgress, signal }) {
  const { input, track, area, width, height } = await open(file, { scale, crop });
  try {
    const fps = await frameRate(track);
    const times = steadyTimes((await clampRanges(ranges, track)).list, fps), count = times.length;

    const zip = new ZipBuilder();
    const paint = framePainter(area, width, height);
    const folder = `${name}_${fps}ips`;
    let i = 0;
    for await (const sample of new VideoSampleSink(track).samplesAtTimestamps(times)) {
      if (signal.aborted) { sample?.close(); throw abortError(); }
      i++;
      if (!sample) continue;
      const frame = paint(sample), time = sample.timestamp;
      sample.close();
      const canvas = await renderFrame(frame, time);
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

/* ---------- ProRes 4444 ---------- */

/** Encode sur plusieurs cœurs. push() attend qu'une place se libère ; les images ressortent dans l'ordre. */
class ProResPool {
  #workers; #idle; #jobs = new Map(); #waiting = []; #id = 0; #error = null;
  buffers = []; // tampons à réutiliser

  constructor(size) {
    this.#workers = Array.from({ length: size }, () => new Worker(new URL('./prores.worker.js', import.meta.url), { type: 'module' }));
    for (const w of this.#workers) {
      w.onmessage = ({ data }) => {
        const job = this.#jobs.get(data.id);
        this.#jobs.delete(data.id);
        if (data.error) job.reject(new Error(data.error)); else { this.buffers.push(data.px); job.resolve(data.bytes); }
        this.#release(w);
      };
      w.onerror = (e) => {
        this.#error = new Error(e.message || 'L’encodeur ProRes n’a pas pu démarrer');
        for (const job of this.#jobs.values()) job.reject(this.#error);
        for (const next of this.#waiting) next(w);
      };
    }
    this.#idle = [...this.#workers];
  }

  #release(w) { const next = this.#waiting.shift(); if (next) next(w); else this.#idle.push(w); }

  /** Renvoie { done } : la promesse de l'image encodée, une fois le travail confié à un cœur. */
  async push(px, w, h) {
    const worker = this.#idle.pop() ?? await new Promise((resolve) => this.#waiting.push(resolve));
    if (this.#error) throw this.#error;
    const id = ++this.#id;
    const done = new Promise((resolve, reject) => this.#jobs.set(id, { resolve, reject }));
    done.catch(() => {}); // l'erreur est relevée à la lecture du résultat
    worker.postMessage({ id, px, w, h }, [px.buffer]);
    return { done };
  }

  close() { for (const w of this.#workers) w.terminate(); }
}

/** Fichier temporaire sur disque : une longue vidéo peut dépasser la mémoire disponible. */
async function scratchFile(ext) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('exports', { create: true });
  const name = `${crypto.randomUUID()}.${ext}`;
  const handle = await dir.getFileHandle(name, { create: true });
  return { writable: await handle.createWritable(), file: () => handle.getFile(), remove: () => dir.removeEntry(name).catch(() => {}) };
}

/**
 * MOV ProRes 4444 à cadence constante, transparence sur 16 bits, son non compressé.
 * @param {(buffer?: Uint8Array) => Uint8Array} readPixels lit l'image rendue, première ligne en bas
 */
export const exportProRes = (options) => watched(options, prores);
async function prores({ file, ranges, scale, crop, renderFrame, readPixels, onProgress, signal }) {
  const { input, track, area, width, height } = await open(file, { scale, crop });
  const pool = new ProResPool(Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 3)));
  // Sans accès au disque (navigation privée, Safari ancien), on garde tout en mémoire.
  const disk = await scratchFile('mov').catch(() => null);
  let kept = false;
  const output = new Output({ format: new MovOutputFormat({ fastStart: false }), target: disk ? new StreamTarget(disk.writable, { chunked: true }) : new BufferTarget() });
  try {
    const fps = await frameRate(track);
    const { list } = await clampRanges(ranges, track), times = steadyTimes(list, fps), count = times.length;
    const video = new EncodedVideoPacketSource('prores');
    output.addVideoTrack(video, { frameRate: fps });

    const sound = await soundOf(input, list, signal, 'pcm-s16');
    if (sound.source) output.addAudioTrack(sound.source);
    await output.start();

    const queue = [];
    let written = 0;
    const meta = { decoderConfig: { codec: 'ap4h', codedWidth: width, codedHeight: height, colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false } } };
    const write = async () => {
      const bytes = await queue.shift().done;
      await video.add(new EncodedPacket(bytes, 'key', written / fps, 1 / fps), meta);
      onProgress(++written / count);
    };
    const sendImages = async () => {
      const paint = framePainter(area, width, height);
      let last = null; // une image manquante répète la précédente, pour garder la durée
      for await (const sample of new VideoSampleSink(track).samplesAtTimestamps(times)) {
        if (signal.aborted) { sample?.close(); throw abortError(); }
        if (!sample && !last) continue;
        if (sample) {
          const frame = paint(sample), time = sample.timestamp;
          sample.close();
          await renderFrame(frame, time);
          last = await pool.push(readPixels(pool.buffers.pop()), width, height);
        }
        queue.push(last);
        while (queue.length > 16) await write();
      }
      while (queue.length) { if (signal.aborted) throw abortError(); await write(); }
      video.close();
    };
    await Promise.all([sendImages(), sound.send()]);
    if (signal.aborted) throw abortError();
    await output.finalize();
    kept = true;
    return {
      blob: disk ? await disk.file() : new Blob([output.target.buffer], { type: 'video/quicktime' }),
      release: disk?.remove, lostAudio: sound.lost,
    };
  } catch (e) {
    if (signal.aborted) throw abortError();
    throw e;
  } finally {
    pool.close();
    if (!kept) output.cancel().catch(() => {}).then(() => disk?.remove());
    input.dispose();
  }
}
