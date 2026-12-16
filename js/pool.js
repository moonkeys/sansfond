// Liste des fichiers ouverts. Un clip : { file, name, kind, saved, state, detail }
// saved : réglages mis de côté quand on passe à un autre fichier.
// state : null | 'wait' | 'run' | 'done' | 'error'

const LABELS = { wait: 'En attente', run: 'En cours…', done: 'Exporté', error: 'Échec' };

export class Pool {
  clips = [];
  #rows = new Map();
  #list;

  constructor(root, { onSelect, onRemove }) {
    this.#list = root.querySelector('ul');
    this.onSelect = onSelect;
    this.onRemove = onRemove;
  }

  add(file, kind) {
    const clip = { file, kind, name: (file.name || 'image').replace(/\.[^.]+$/, '') || 'image', saved: null, state: null, detail: '' };
    const row = document.createElement('li');
    row.innerHTML = '<button type="button" class="clip-open"><canvas width="128" height="80"></canvas><b></b><span></span></button>'
      + '<button type="button" class="clip-remove"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.2 3.1 3.8 3.8 3.8-3.8 1.1 1.1L9.1 8l3.8 3.8-1.1 1.1L8 9.1l-3.8 3.8-1.1-1.1L6.9 8 3.1 4.2z"/></svg></button>';
    const [open, remove] = row.querySelectorAll('button');
    row.querySelector('b').textContent = file.name || 'Image collée';
    open.title = file.name;
    open.onclick = () => this.onSelect(clip);
    remove.title = 'Retirer de la liste';
    remove.setAttribute('aria-label', `Retirer ${file.name || 'l’image'} de la liste`);
    remove.onclick = () => this.onRemove(clip);
    this.clips.push(clip);
    this.#rows.set(clip, row);
    this.#list.append(row);
    this.update(clip);
    return clip;
  }

  remove(clip) {
    this.clips = this.clips.filter((c) => c !== clip);
    this.#rows.get(clip)?.remove();
    this.#rows.delete(clip);
  }

  has(clip) { return this.#rows.has(clip); }

  /** Change l'état affiché ; info : durée, pourcentage ou message d'erreur. */
  update(clip, changes = {}) {
    Object.assign(clip, changes);
    const row = this.#rows.get(clip);
    if (!row) return;
    row.dataset.state = clip.state ?? '';
    const text = row.querySelector('span');
    text.textContent = LABELS[clip.state] ?? (clip.detail || (clip.kind === 'video' ? 'Vidéo' : 'Photo'));
    if (clip.state === 'error' && clip.error) text.textContent = `Échec : ${clip.error}`;
    text.title = clip.state === 'error' ? clip.error ?? '' : '';
  }

  setCurrent(clip) {
    for (const [c, row] of this.#rows) {
      const open = row.querySelector('.clip-open');
      if (c === clip) {
        open.setAttribute('aria-current', 'true');
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } else open.removeAttribute('aria-current');
    }
  }

  setThumb(clip, image) {
    const canvas = this.#rows.get(clip)?.querySelector('canvas');
    if (!canvas) return;
    const k = Math.max(canvas.width / image.width, canvas.height / image.height);
    const w = image.width * k, h = image.height * k;
    canvas.getContext('2d').drawImage(image, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  }
}
