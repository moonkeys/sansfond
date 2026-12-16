// Côté page : dialogue avec le worker IA.

export class Segmenter {
  #worker = null;
  #pending = new Map();
  #id = 0;
  onProgress = () => {};
  onReady = () => {};

  #start() {
    const w = new Worker(new URL('./segment.worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      if (data.type === 'progress') return this.onProgress(data.loaded, data.total);
      if (data.type === 'ready') return this.onReady(data);
      const job = this.#pending.get(data.id);
      this.#pending.delete(data.id);
      if (data.type === 'result') job?.resolve(data.matte);
      else job?.reject(new Error(data.message));
    };
    w.onerror = (e) => {
      // Bibliothèque injoignable ou worker planté : on repartira d'un worker neuf.
      for (const job of this.#pending.values()) job.reject(new Error(e.message || 'Le module IA n’a pas pu démarrer'));
      this.#pending.clear();
      w.terminate();
      this.#worker = null;
    };
    this.#worker = w;
  }

  /** Abandonne le calcul ou le téléchargement en cours (changement de modèle ou de méthode). */
  cancel() {
    this.#worker?.terminate();
    this.#worker = null;
    for (const job of this.#pending.values()) job.reject(new DOMException('Détourage interrompu', 'AbortError'));
    this.#pending.clear();
  }

  /** @returns {Promise<{data: Uint8Array, width: number, height: number}>} */
  async run(source, w, h, model) {
    if (!this.#worker) this.#start();
    const k = Math.min(1, 1280 / Math.max(w, h));
    const bitmap = await createImageBitmap(source, {
      resizeWidth: Math.max(1, Math.round(w * k)), resizeHeight: Math.max(1, Math.round(h * k)), resizeQuality: 'high',
    });
    if (!this.#worker) this.#start();
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ id, model, bitmap }, [bitmap]);
    });
  }
}

/** Atténue le scintillement entre deux images sans créer de traînée sur les mouvements. */
export function steady(current, previous) {
  if (!previous || previous.data.length !== current.data.length || previous.width !== current.width) return current;
  const a = current.data, b = previous.data;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    if (d > -50 && d < 50) a[i] = b[i] + d * 0.6;
  }
  return current;
}
