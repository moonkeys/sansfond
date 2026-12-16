// Côté page : dialogue avec le worker IA.

/** Grand côté utile d'une image de vidéo, selon le modèle. */
export const longOf = (model) => ({ live: 512, depth: 768 })[model] ?? 1024;

export class Segmenter {
  #worker = null;
  #pending = new Map();
  #id = 0;
  onProgress = () => {};
  onReady = () => {};
  /** onPace(modèle, secondes) : durée d'un calcul, hors chargement. */
  onPace = () => {};
  #last = null; // { model, at } du dernier résultat

  #start() {
    const w = new Worker(new URL('./segment.worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      if (data.type === 'progress') return this.onProgress(data.loaded, data.total);
      if (data.type === 'ready') return this.onReady(data);
      const job = this.#pending.get(data.id);
      this.#pending.delete(data.id);
      const now = performance.now();
      // Le premier calcul d'un modèle compte son chargement.
      if (job?.video && data.type === 'result' && this.#last?.model === job.model) this.onPace(job.model, (now - Math.max(this.#last.at, job.sent)) / 1000);
      if (job) this.#last = { model: job.model, at: now };
      if (data.type === 'result') job?.resolve(data.matte);
      else job?.reject(new Error(data.message));
    };
    w.onerror = (e) => {
      // Bibliothèque injoignable ou worker planté : on repartira d'un worker neuf.
      for (const job of this.#pending.values()) job.reject(new Error(e.message || 'Le module IA n’a pas pu démarrer'));
      this.#pending.clear();
      w.terminate();
      this.#worker = this.#last = null;
    };
    this.#worker = w;
  }

  /** Abandonne le calcul ou le téléchargement en cours (changement de modèle ou de méthode). */
  cancel() {
    this.#worker?.terminate();
    this.#worker = this.#last = null;
    for (const job of this.#pending.values()) job.reject(new DOMException('Détourage interrompu', 'AbortError'));
    this.#pending.clear();
  }

  /** place, pour la distance : { series, time, rect, base }, voir depth.js. @returns {Promise<{data: Uint8Array, width: number, height: number}>} */
  async run(source, w, h, model, video = false, place = undefined) {
    if (!this.#worker) this.#start();
    // En vidéo, relire l'image depuis la carte graphique coûte plus cher que le petit modèle.
    const k = Math.min(1, (!video ? 1280 : longOf(model)) / Math.max(w, h));
    const bitmap = await createImageBitmap(source, {
      resizeWidth: Math.max(1, Math.round(w * k)), resizeHeight: Math.max(1, Math.round(h * k)), resizeQuality: video ? 'medium' : 'high',
    });
    if (!this.#worker) this.#start();
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      this.#pending.set(id, { resolve, reject, model, video, sent: performance.now() });
      this.#worker.postMessage({ id, model, bitmap, video, place }, [bitmap]);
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
