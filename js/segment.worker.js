// Détourage IA dans un worker, pour que l'interface reste fluide.
import { AutoModel, Tensor, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;

const IMAGENET = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], sigmoid: true };

// Les révisions sont figées : le site ne change pas si un dépôt de modèle est modifié.
const MODELS = {
  // MODNet : portraits et personnes. Licence Apache 2.0.
  fast: (gpu) => ({
    id: 'Xenova/modnet',
    options: { revision: 'fa2fa546052fba4c08921230a26cc69a333fca12', dtype: gpu ? 'fp32' : 'uint8' },
    mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5], sigmoid: false,
    size(w, h) {
      const k = 512 / Math.min(w, h), snap = (v) => Math.min(1280, Math.max(32, Math.round((v * k) / 32) * 32));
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
    ...(gpu && { session_options: { executionProviders: [{ name: 'webgpu', preferredLayout: 'NCHW' }] } }),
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

async function run(name, bitmap) {
  const { model, spec: { mean, std, sigmoid, size } } = await load(name);
  const [w, h] = size(bitmap.width, bitmap.height);
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, w, h);
  const n = w * h, input = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const k = 1 / (255 * std[c]), b = mean[c] / std[c];
    for (let i = 0; i < n; i++) input[c * n + i] = data[i * 4 + c] * k - b;
  }
  const inputName = Object.values(model.sessions)[0].inputNames[0];
  const output = Object.values(await model({ [inputName]: new Tensor('float32', input, [1, 3, h, w]) }))[0];
  const values = output.data, [oh, ow] = output.dims.slice(-2);
  const matte = new Uint8Array(ow * oh);
  for (let i = 0; i < matte.length; i++) {
    const v = sigmoid ? 1 / (1 + Math.exp(-values[i])) : values[i];
    matte[i] = Math.max(0, Math.min(255, v * 255 + 0.5));
  }
  output.dispose?.();
  return { data: matte, width: ow, height: oh };
}

// Une seule tâche à la fois, dans l'ordre d'arrivée.
let queue = Promise.resolve();
onmessage = ({ data: { id, model, bitmap } }) => {
  queue = queue.then(async () => {
    try {
      const matte = await run(model, bitmap);
      postMessage({ type: 'result', id, matte }, [matte.data.buffer]);
    } catch (e) {
      console.error(e);
      postMessage({ type: 'error', id, message: String(e?.message ?? e) });
    }
  });
};
