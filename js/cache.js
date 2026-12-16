// Masques déjà calculés d'une vidéo, retrouvés par instant : la lecture n'a plus qu'à les afficher.

const LIMIT = 400e6; // octets

export class MatteCache {
  #map = new Map();
  #bytes = 0;
  tag = null;

  /** Change de vidéo, de modèle ou de recadrage : les anciens masques ne valent plus rien. */
  use(tag) {
    if (tag === this.tag) return;
    this.tag = tag;
    this.#map.clear();
    this.#bytes = 0;
  }

  /** back : durée pendant laquelle une image reste affichée, quand l'instant exact n'est pas connu. */
  get(time, back = 0.003) {
    const k = Math.round(time * 1000);
    for (let d = 3; d >= -Math.round(back * 1000); d--) {
      const entry = this.#map.get(k + d);
      if (entry) return entry;
    }
    return null;
  }

  /** final : calculé dans l'ordre et lissé d'une image à l'autre, donc bon pour l'export. */
  set(time, matte, final) {
    const k = Math.round(time * 1000), old = this.#map.get(k);
    if (old?.final && !final) return old;
    const entry = { time, matte, final, trust: null, trustKey: null };
    this.#bytes += matte.data.length - (old?.matte.data.length ?? 0);
    this.#map.set(k, entry);
    return entry;
  }

  get full() { return this.#bytes > LIMIT; }
  get times() { return [...this.#map.values()].map((e) => e.time); }
}
