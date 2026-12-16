// Sauvegarde automatique du travail dans le navigateur : rien ne part sur un serveur.
// - Réglages, coupes et retouches : IndexedDB.
// - Fichiers : un simple lien vers l'original quand le navigateur le permet (Chrome, Edge), sinon une copie privée.

const FOLDER = 'projet';

const wait = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export class Store {
  #db = null;
  #timers = new Map();
  #copies = new Map(); // id → copie en cours
  #gone = new Set();

  /** onState('saving' | 'saved' | 'failed', détail) */
  constructor(onState) { this.onState = onState; }

  /** Ouvre la sauvegarde. Renvoie false si un autre onglet s'en sert déjà, ou si le navigateur refuse. */
  async open() {
    if (!navigator.locks || !self.indexedDB) return false;
    const mine = await new Promise((resolve) => {
      navigator.locks.request('sansfond-projet', { ifAvailable: true }, (lock) => {
        resolve(!!lock);
        return lock && new Promise(() => {}); // gardé jusqu'à la fermeture de l'onglet
      }).catch(() => resolve(false));
    });
    if (!mine) return false;
    const request = indexedDB.open('sansfond', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('clips', { keyPath: 'id' }); request.result.createObjectStore('meta'); };
    this.#db = await wait(request);
    return true;
  }

  get ready() { return !!this.#db; }
  #table(name, mode = 'readonly') { return this.#db.transaction(name, mode).objectStore(name); }

  /** Travail enregistré : { clips, meta }, dans l'ordre de la liste. */
  async load() {
    const [clips, meta] = await Promise.all([wait(this.#table('clips').getAll()), wait(this.#table('meta').get('projet'))]);
    return { clips: clips.sort((a, b) => a.order - b.order), meta: meta ?? {} };
  }

  async saveMeta(meta) { if (this.ready) await wait(this.#table('meta', 'readwrite').put({ ...meta, date: Date.now() }, 'projet')); }

  /** Enregistre bientôt un fichier ; plusieurs demandes rapprochées n'en font qu'une. read() renvoie son état. */
  save(clip, read, delay = 700) {
    if (!this.ready || this.#gone.has(clip.id)) return;
    clearTimeout(this.#timers.get(clip.id)?.timer);
    const run = async () => {
      this.#timers.delete(clip.id);
      try {
        if (!clip.handle && !clip.copied) await this.#copy(clip);
        if (this.#gone.has(clip.id)) return;
        const { id, kind, file, handle = null } = clip;
        await wait(this.#table('clips', 'readwrite').put({ id, kind, handle, name: file.name, type: file.type, modified: file.lastModified, ...read() }));
        this.onState('saved');
      } catch (e) {
        console.warn('Sauvegarde impossible', clip.file.name, e);
        this.onState('failed', e.name === 'QuotaExceededError' ? 'Il n’y a plus assez de place sur le disque pour garder votre travail.' : e.message);
      }
    };
    this.onState('saving');
    this.#timers.set(clip.id, { run, timer: setTimeout(run, delay) });
  }

  /** Enregistre tout de suite ce qui attendait, par exemple quand l'onglet passe en arrière-plan. */
  flush() { for (const { run, timer } of [...this.#timers.values()]) { clearTimeout(timer); run(); } }

  /** Copie privée d'un fichier dont on ne peut pas garder le lien. */
  #copy(clip) {
    if (!this.#copies.has(clip.id)) {
      this.#copies.set(clip.id, (async () => {
        const { quota = 0, usage = 0 } = await navigator.storage.estimate();
        if (quota - usage < clip.file.size * 1.1) throw new DOMException('Espace insuffisant', 'QuotaExceededError');
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });
        const out = await (await dir.getFileHandle(clip.id, { create: true })).createWritable();
        await clip.file.stream().pipeTo(out);
        clip.copied = true;
        navigator.storage.persist?.().catch(() => {});
      })().finally(() => this.#copies.delete(clip.id)));
    }
    return this.#copies.get(clip.id);
  }

  /** Retrouve le fichier d'un enregistrement. ask : peut demander l'autorisation (après un clic seulement). */
  async file({ id, name, type, modified, handle }, ask = false) {
    if (handle) {
      let state = await handle.queryPermission({ mode: 'read' });
      if (state !== 'granted' && ask) state = await handle.requestPermission({ mode: 'read' });
      if (state !== 'granted') throw new DOMException('Accès au fichier non autorisé', 'NotAllowedError');
      return handle.getFile();
    }
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER);
    return new File([await (await dir.getFileHandle(id)).getFile()], name, { type, lastModified: modified });
  }

  /** Vrai si le fichier peut être rouvert sans rien demander. */
  async reachable({ handle }) { return !handle || (await handle.queryPermission({ mode: 'read' })) === 'granted'; }

  async remove(id) {
    if (!this.ready) return;
    this.#gone.add(id);
    clearTimeout(this.#timers.get(id)?.timer);
    this.#timers.delete(id);
    await wait(this.#table('clips', 'readwrite').delete(id));
    await this.#copies.get(id)?.catch(() => {});
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER).catch(() => null);
    await dir?.removeEntry(id).catch(() => {});
  }

  async clear() {
    if (!this.ready) return;
    for (const { timer } of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    await Promise.all([wait(this.#table('clips', 'readwrite').clear()), wait(this.#table('meta', 'readwrite').clear())]);
    await (await navigator.storage.getDirectory()).removeEntry(FOLDER, { recursive: true }).catch(() => {});
  }
}

