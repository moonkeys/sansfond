// Sélection au clic dans un worker : EdgeTAM (Meta), licence Apache 2.0.
import { AutoModel, Tensor, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;

const N = 1024; // côté de l'image analysée, étirée en carré comme le modèle l'attend
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

let loading = null, seen = null;

async function load() {
  const adapter = await self.navigator.gpu?.requestAdapter().catch(() => null);
  const files = new Map();
  return AutoModel.from_pretrained('onnx-community/EdgeTAM-ONNX', {
    revision: '9c77c7bff7fd0f3079585fa17af7f730ddc531ed',
    device: adapter ? 'webgpu' : 'wasm',
    // En demi-précision, l'encodeur déborde sur certaines images et ne renvoie plus rien.
    dtype: { vision_encoder: 'fp32', prompt_encoder_mask_decoder: adapter?.features.has('shader-f16') ? 'fp16' : 'fp32' },
    progress_callback(p) {
      if (p.status !== 'progress' || !p.total) return;
      files.set(p.file, p);
      let got = 0, total = 0;
      for (const f of files.values()) { got += f.loaded; total += f.total; }
      postMessage({ type: 'progress', loaded: got, total });
    },
  });
}

async function encode(model, bitmap) {
  const ctx = new OffscreenCanvas(N, N).getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, N, N);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, N, N), n = N * N, input = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const k = 1 / (255 * STD[c]), b = MEAN[c] / STD[c];
    for (let i = 0; i < n; i++) input[c * n + i] = data[i * 4 + c] * k - b;
  }
  return model.get_image_embeddings({ pixel_values: new Tensor('float32', input, [1, 3, N, N]) });
}

/** points : [x, y, 1 dedans ou 0 dehors], de 0 à 1 . */
async function run({ bitmap, points }) {
  loading ??= load().catch((e) => { loading = null; throw e; });
  const model = await loading;
  if (bitmap) seen = await encode(model, bitmap);
  const output = await model({
    ...seen,
    input_points: new Tensor('float32', points.flatMap(([x, y]) => [x * N, y * N]), [1, 1, points.length, 2]),
    input_labels: new Tensor('int64', BigInt64Array.from(points, (p) => BigInt(p[2] ?? 1)), [1, 1, points.length]),
  });
  const [count, h, w] = output.pred_masks.dims.slice(-3), n = w * h, values = output.pred_masks.data;
  const masks = Array.from({ length: count }, (_, m) => {
    // Un octet suffit par point : le signe dit dedans ou dehors, la valeur à quel point.
    const data = new Int8Array(n);
    // Moyenne de 3 × 3 : le modèle sème parfois des pointillés dans les zones où il hésite.
    for (let y = 0, i = 0; y < h; y++) {
      const up = y ? -w : 0, down = y < h - 1 ? w : 0;
      for (let x = 0; x < w; x++, i++) {
        const at = m * n + i, left = x ? -1 : 0, right = x < w - 1 ? 1 : 0;
        const sum = values[at + up + left] + values[at + up] + values[at + up + right] + values[at + left] + values[at] + values[at + right]
          + values[at + down + left] + values[at + down] + values[at + down + right];
        data[i] = Math.max(-127, Math.min(127, Math.round(sum * (8 / 9))));
      }
    }
    return { data, score: Number(output.iou_scores.data[m]) };
  });
  return { masks, width: w, height: h, present: Number(output.object_score_logits?.data[0] ?? 1) > 0 };
}

let queue = Promise.resolve();
onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      const result = await run(data);
      postMessage({ type: 'result', id: data.id, result }, result.masks.map((m) => m.data.buffer));
    } catch (e) {
      console.error(e);
      postMessage({ type: 'error', id: data.id, message: String(e?.message ?? e) });
    }
  });
};
