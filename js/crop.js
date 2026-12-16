// Cadre de recadrage posé sur le viewer. Les coordonnées sont en pixels de l'image d'origine.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const MIN = 16;

export class CropBox {
  #size = { w: 1, h: 1 };
  #ratio = null;

  constructor(root, onChange) {
    this.root = root;
    this.frame = root.querySelector('.crop-frame');
    this.onChange = onChange;
    this.rect = { x: 0, y: 0, w: 1, h: 1 };

    root.addEventListener('pointerdown', (e) => {
      const target = e.target.closest('[data-handle], .crop-frame');
      if (!target || e.button) return;
      e.preventDefault();
      this.frame.focus({ preventScroll: true });
      const handle = target.dataset.handle ?? 'move', from = { ...this.rect };
      const scale = this.#size.w / root.getBoundingClientRect().width;
      root.setPointerCapture(e.pointerId);
      const move = (ev) => this.#drag(handle, from, (ev.clientX - e.clientX) * scale, (ev.clientY - e.clientY) * scale);
      const stop = () => {
        root.removeEventListener('pointermove', move);
        root.removeEventListener('pointerup', stop);
        root.removeEventListener('pointercancel', stop);
      };
      root.addEventListener('pointermove', move);
      root.addEventListener('pointerup', stop);
      root.addEventListener('pointercancel', stop);
    });
    // Flèches : déplacer ; Alt + flèches : redimensionner ; Maj : par 10 px.
    this.frame.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      const k = e.shiftKey ? 10 : 1;
      this.#drag(e.altKey ? (d[0] ? 'e' : 's') : 'move', { ...this.rect }, d[0] * k, d[1] * k);
    });
  }

  open(w, h, rect, ratio) {
    this.#size = { w, h };
    this.rect = { ...rect };
    this.#ratio = ratio;
    this.#sync();
  }

  /** Impose un rapport largeur / hauteur (null = libre), en gardant le cadre centré où il est. */
  setRatio(ratio) {
    this.#ratio = ratio;
    if (ratio) {
      const { w: W, h: H } = this.#size, r = this.rect;
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      const w = Math.min(W, H * ratio), h = w / ratio;
      this.rect = { x: clamp(cx - w / 2, 0, W - w), y: clamp(cy - h / 2, 0, H - h), w, h };
    }
    this.#sync();
  }

  #drag(handle, from, dx, dy) {
    const { w: W, h: H } = this.#size, ratio = this.#ratio;
    if (handle === 'move') {
      this.rect = { ...from, x: clamp(from.x + dx, 0, W - from.w), y: clamp(from.y + dy, 0, H - from.h) };
      this.#sync();
      return;
    }
    const has = (c) => handle.includes(c);
    let x0 = from.x, y0 = from.y, x1 = from.x + from.w, y1 = from.y + from.h;
    if (has('w')) x0 = clamp(x0 + dx, 0, x1 - MIN);
    if (has('e')) x1 = clamp(x1 + dx, x0 + MIN, W);
    if (has('n')) y0 = clamp(y0 + dy, 0, y1 - MIN);
    if (has('s')) y1 = clamp(y1 + dy, y0 + MIN, H);
    let w = x1 - x0, h = y1 - y0;
    if (ratio) {
      const cx = from.x + from.w / 2, cy = from.y + from.h / 2;
      const sideways = has('w') || has('e'), upright = has('n') || has('s');
      // Place disponible depuis le côté opposé, ou de part et d'autre du centre.
      const roomW = has('w') ? from.x + from.w : has('e') ? W - from.x : 2 * Math.min(cx, W - cx);
      const roomH = has('n') ? from.y + from.h : has('s') ? H - from.y : 2 * Math.min(cy, H - cy);
      w = sideways && upright ? Math.max(w, h * ratio) : sideways ? w : h * ratio;
      w = Math.min(w, roomW, roomH * ratio);
      h = w / ratio;
      x0 = has('w') ? from.x + from.w - w : has('e') ? from.x : cx - w / 2;
      y0 = has('n') ? from.y + from.h - h : has('s') ? from.y : cy - h / 2;
    }
    this.rect = { x: x0, y: y0, w, h };
    this.#sync();
  }

  /** Rectangle en pixels entiers ; largeur et hauteur paires si demandé (vidéo). */
  result(even) {
    const { w: W, h: H } = this.#size, step = even ? 2 : 1;
    const w = clamp(Math.round(this.rect.w / step) * step, step, W), h = clamp(Math.round(this.rect.h / step) * step, step, H);
    return { x: clamp(Math.round(this.rect.x), 0, W - w), y: clamp(Math.round(this.rect.y), 0, H - h), w, h };
  }

  #sync() {
    const { w: W, h: H } = this.#size, r = this.rect;
    Object.assign(this.frame.style, {
      left: `${(r.x / W) * 100}%`, top: `${(r.y / H) * 100}%`, width: `${(r.w / W) * 100}%`, height: `${(r.h / H) * 100}%`,
    });
    this.onChange(r);
  }
}
