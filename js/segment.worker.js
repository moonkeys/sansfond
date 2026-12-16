// Détourage IA dans un worker, pour que l'interface reste fluide.
import { AutoModel, Tensor, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

import { Scale } from './depth.js';

env.allowLocalModels = false;

const IMAGENET = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], sigmoid: true };

// Les révisions sont figées : le site ne change pas si un dépôt de modèle est modifié.
const MODELS = {
  // MediaPipe : personnes filmées d'assez près, en quelques millisecondes par image même sans
  // carte graphique. Masque de 256 px, affiné ensuite sur l'image. Licence Apache 2.0.
  live: () => ({
    id: 'onnx-community/mediapipe_selfie_segmentation',
    options: { revision: 'be49485c8e027524be38591817fc5cd31bd9d00e', dtype: 'fp32', device: 'wasm' },
    mean: [0, 0, 0], std: [1, 1, 1], sigmoid: false, refine: true,
    size: () => [256, 256],
  }),
  // MODNet : portraits et personnes. Licence Apache 2.0.
  fast: (gpu, f16) => ({
    id: 'Xenova/modnet',
    options: { revision: 'fa2fa546052fba4c08921230a26cc69a333fca12', dtype: gpu ? (f16 ? 'fp16' : 'fp32') : 'uint8' },
    mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5], sigmoid: false,
    // En vidéo, 384 px donnent un masque quasi identique à 512 en deux fois moins de temps.
    size(w, h, video) {
      const k = (video ? 384 : 512) / Math.min(w, h), snap = (v) => Math.min(1280, Math.max(32, Math.round((v * k) / 32) * 32));
      return [snap(w), snap(h)];
    },
  }),
  // BiRefNet lite : tout type de sujet. Licence MIT.
  // L'export d'origine ne tient pas dans un navigateur (trop de tampons par shader, puis
  // mémoire saturée) : on prend un graphe réécrit pour WebGPU, ou la version 512 px sinon.
  precise: (gpu, f16) => (gpu && f16
    ? {
      id: 'wonfy/BiRefNet_lite-ONNX-webgpu',
      // Le fichier est déjà en fp16 ; « fp32 » évite que la bibliothèque ajoute un suffixe.
      options: { revision: 'c40eaa22fb1af9edcf75c7b79d25ed8a8e901140', dtype: 'fp32', model_file_name: 'model_fp16' },
      ...IMAGENET, size: () => [1024, 1024],
    }
    : {
      id: 'studioludens/birefnet-lite-512',
      options: { revision: '962e67969ec6acec9c19fab76acee4f5e22e990c', dtype: 'fp32' },
      ...IMAGENET, size: () => [512, 512],
    }),
  // Depth Anything V2 Small : distance de chaque point. Licence Apache 2.0.
  depth: (gpu, f16) => ({
    id: 'onnx-community/depth-anything-v2-small',
    options: { revision: '4472b7362082ad9968fee890ca0f1e5aca36b93d', dtype: gpu ? (f16 ? 'fp16' : 'fp32') : 'uint8' },
    ...IMAGENET, depth: true,
    size(w, h, video) {
      const k = Math.min((!video ? 518 : gpu ? 308 : 252) / Math.min(w, h), 1120 / Math.max(w, h));
      return [w, h].map((v) => Math.max(14, Math.round((v * k) / 14) * 14));
    },
  }),
};

let loaded = null; // { name, model, spec }

async function load(name) {
  if (loaded?.name === name) return loaded;
  if (loaded) { const old = loaded; loaded = null; await old.model.dispose(); }
  const adapter = await self.navigator.gpu?.requestAdapter().catch(() => null);
  const gpu = !!adapter, f16 = !!adapter?.features.has('shader-f16');
  const spec = MODELS[name](gpu, f16);
  const files = new Map();
  const model = await AutoModel.from_pretrained(spec.id, {
    device: gpu ? 'webgpu' : 'wasm',
    ...spec.options,
    // Avec la disposition par défaut (NHWC), cette version d'ONNX Runtime calcule un masque
    // faux pour MODNet sur GPU. En NCHW, le résultat est identique à celui du processeur.
    ...(gpu && !spec.options.device && { session_options: { executionProviders: [{ name: 'webgpu', preferredLayout: 'NCHW' }] } }),
    progress_callback(p) {
      if (p.status !== 'progress' || !p.total) return;
      files.set(p.file, p);
      let got = 0, total = 0;
      for (const f of files.values()) { got += f.loaded; total += f.total; }
      postMessage({ type: 'progress', loaded: got, total });
    },
  });
  loaded = { name, model, spec };
  postMessage({ type: 'ready', name, gpu });
  return loaded;
}

function pixels(source, w, h) {
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

/** Vrai si aucune zone de l'image n'a bougé de façon visible depuis la dernière analyse. */
function unchanged(a, b, w, h) {
  if (!b || a.length !== b.length) return false;
  const B = 16;
  for (let y = 0; y < h; y += B) {
    for (let x = 0; x < w; x += B) {
      let sum = 0, n = 0;
      for (let j = y; j < Math.min(h, y + B); j += 2) {
        for (let i = x; i < Math.min(w, x + B); i += 2) {
          const o = (j * w + i) * 4;
          sum += Math.abs(a[o] - b[o]) + Math.abs(a[o + 1] - b[o + 1]) + Math.abs(a[o + 2] - b[o + 2]);
          n += 3;
        }
      }
      if (sum / n > 2) return false;
    }
  }
  return true;
}

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = 0; x < Math.min(r, w); x++) sum += src[row + x];
    for (let x = 0; x < w; x++) {
      if (x + r < w) sum += src[row + x + r];
      if (x - r - 1 >= 0) sum -= src[row + x - r - 1];
      tmp[row + x] = sum / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
    }
  }
  const sums = new Float32Array(w);
  for (let y = 0; y < Math.min(r, h); y++) for (let x = 0; x < w; x++) sums[x] += tmp[y * w + x];
  for (let y = 0; y < h; y++) {
    const n = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
    const add = y + r < h ? (y + r) * w : -1, del = y - r - 1 >= 0 ? (y - r - 1) * w : -1;
    for (let x = 0; x < w; x++) {
      if (add >= 0) sums[x] += tmp[add + x];
      if (del >= 0) sums[x] -= tmp[del + x];
      out[y * w + x] = sums[x] / n;
    }
  }
  return out;
}

/** Filtre guidé : recale un petit masque flou sur les vrais contours de l'image. */
function refine(matte, mw, mh, bitmap) {
  const k = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(2, Math.round(bitmap.width * k)), h = Math.max(2, Math.round(bitmap.height * k));
  const rgba = pixels(bitmap, w, h), n = w * h;
  const I = new Float32Array(n), P = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const v = Math.min(mh - 1.001, Math.max(0, ((y + 0.5) * mh) / h - 0.5)), v0 = v | 0, fv = v - v0;
    for (let x = 0; x < w; x++) {
      const u = Math.min(mw - 1.001, Math.max(0, ((x + 0.5) * mw) / w - 0.5)), u0 = u | 0, fu = u - u0;
      const i = y * w + x, m = v0 * mw + u0;
      P[i] = (matte[m] * (1 - fu) + matte[m + 1] * fu) * (1 - fv) + (matte[m + mw] * (1 - fu) + matte[m + mw + 1] * fu) * fv;
      I[i] = (rgba[i * 4] * 0.3 + rgba[i * 4 + 1] * 0.59 + rgba[i * 4 + 2] * 0.11) / 255;
    }
  }
  const r = 5, eps = 4e-4;
  const II = I.map((v) => v * v), IP = I.map((v, i) => v * P[i]);
  const mI = boxBlur(I, w, h, r), mP = boxBlur(P, w, h, r), mII = boxBlur(II, w, h, r), mIP = boxBlur(IP, w, h, r);
  const A = new Float32Array(n), B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    A[i] = (mIP[i] - mI[i] * mP[i]) / (mII[i] - mI[i] * mI[i] + eps);
    B[i] = mP[i] - A[i] * mI[i];
  }
  const mA = boxBlur(A, w, h, r), mB = boxBlur(B, w, h, r);
  return { values: I.map((v, i) => mA[i] * v + mB[i]), width: w, height: h };
}

const scale = new Scale();
let last = null; // dernière image analysée et son masque

async function run(name, received, video, place) {
  const current = await load(name);
  // Une seule lecture depuis la carte graphique ; la suite travaille sur cette copie en mémoire.
  const bitmap = new OffscreenCanvas(received.width, received.height);
  bitmap.getContext('2d', { willReadFrequently: true }).drawImage(received, 0, 0);
  received.close();
  const { model, spec } = current;
  const [w, h] = spec.size(bitmap.width, bitmap.height, video);
  const data = pixels(bitmap, w, h);
  if (last?.owner === current && last.width === w && last.ratio === bitmap.width / bitmap.height && last.series === place?.series && unchanged(data, last.data, w, h)) {
    return { ...last.matte, data: last.matte.data.slice() };
  }
  const n = w * h, input = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const k = 1 / (255 * spec.std[c]), b = spec.mean[c] / spec.std[c];
    for (let i = 0; i < n; i++) input[c * n + i] = data[i * 4 + c] * k - b;
  }
  const inputName = Object.values(model.sessions)[0].inputNames[0];
  const output = Object.values(await model({ [inputName]: new Tensor('float32', input, [1, 3, h, w]) }))[0];
  const [oh, ow] = output.dims.slice(-2);
  let result = { values: output.data, width: ow, height: oh };
  if (spec.refine) result = refine(result.values, ow, oh, bitmap);
  const { values, width, height } = result;
  const ratio = bitmap.width / bitmap.height;
  if (spec.depth) {
    const matte = scale.apply(values, width, height, place);
    output.dispose?.();
    last = { owner: current, data, width: w, ratio, series: place.series, matte: { data: matte.data.slice(), width, height } };
    return matte;
  }
  const matte = new Uint8Array(width * height);
  for (let i = 0; i < matte.length; i++) {
    const v = spec.sigmoid ? 1 / (1 + Math.exp(-values[i])) : values[i];
    matte[i] = Math.max(0, Math.min(255, v * 255 + 0.5));
  }
  output.dispose?.();
  last = { owner: current, data, width: w, ratio, matte: { data: matte.slice(), width, height } };
  return { data: matte, width, height };
}

// Une seule tâche à la fois, dans l'ordre d'arrivée.
let queue = Promise.resolve();
onmessage = ({ data: { id, model, bitmap, video, place } }) => {
  queue = queue.then(async () => {
    try {
      const matte = await run(model, bitmap, video, place);
      postMessage({ type: 'result', id, matte }, [matte.data.buffer]);
    } catch (e) {
      console.error(e);
      postMessage({ type: 'error', id, message: String(e?.message ?? e) });
    }
  });
};
