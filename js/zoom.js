// Zoom et déplacement dans le viewer.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class Zoom {
  scale = null; // pixels CSS par pixel d'image ; null = ajusté à la fenêtre

  /**
   * size() : taille affichée de l'image, en pixels ; canPan() : le clic gauche est-il libre ?
   * onChange() : après chaque changement.
   */
  constructor({ screen, scroller, canvas, size, canPan, onChange }) {
    Object.assign(this, { screen, scroller, canvas, size, onChange });
    screen.addEventListener('wheel', (e) => {
      // Sur petit écran, la page défile : la molette seule lui est laissée.
      if (!size() || e.shiftKey || (!e.ctrlKey && document.documentElement.scrollHeight > innerHeight + 1)) return;
      e.preventDefault();
      this.by(Math.exp(-clamp(e.deltaY * (e.deltaMode ? 30 : 1), -120, 120) * (e.ctrlKey && Math.abs(e.deltaY) < 40 ? 0.01 : 0.002)), e.clientX, e.clientY);
    }, { passive: false });
    screen.addEventListener('pointerdown', (e) => {
      if (this.scale === null || !(e.button === 1 || (e.button === 0 && e.pointerType === 'mouse' && canPan()))) return;
      e.preventDefault();
      const from = [scroller.scrollLeft + e.clientX, scroller.scrollTop + e.clientY];
      screen.setPointerCapture(e.pointerId);
      scroller.classList.add('panning');
      const move = (ev) => { scroller.scrollLeft = from[0] - ev.clientX; scroller.scrollTop = from[1] - ev.clientY; };
      const stop = () => {
        scroller.classList.remove('panning');
        screen.removeEventListener('pointermove', move);
        screen.removeEventListener('pointerup', stop);
        screen.removeEventListener('pointercancel', stop);
      };
      screen.addEventListener('pointermove', move);
      screen.addEventListener('pointerup', stop);
      screen.addEventListener('pointercancel', stop);
    });
  }

  get fit() {
    const { width, height } = this.size();
    return Math.min((this.screen.clientWidth - 24) / width, (this.screen.clientHeight - 24) / height, 1);
  }

  get current() { return this.scale ?? this.fit; }

  /** Pourcentage : 100 % = un pixel d'image par pixel d'écran. */
  get percent() { return Math.round(this.current * (devicePixelRatio || 1) * 100); }

  layout() {
    const { width, height } = this.size(), k = this.current;
    this.canvas.style.width = `${Math.max(1, width * k)}px`;
    this.canvas.style.height = `${Math.max(1, height * k)}px`;
    this.scroller.classList.toggle('real', this.scale !== null);
  }

  by(factor, x, y) { this.to(this.current * factor, x, y); }
  one() { this.to(1 / (devicePixelRatio || 1)); }
  reset() { this.scale = null; this.layout(); this.onChange(); }

  /** Change l'échelle en gardant sous le curseur le même point de l'image. */
  to(scale, x, y) {
    if (!this.size()) return;
    const view = this.screen.getBoundingClientRect(), box = this.canvas.getBoundingClientRect();
    x ??= view.left + view.width / 2;
    y ??= view.top + view.height / 2;
    const u = clamp((x - box.left) / box.width, 0, 1), v = clamp((y - box.top) / box.height, 0, 1);
    const { fit } = this, max = 16 / (devicePixelRatio || 1);
    scale = Math.min(scale, max);
    this.scale = scale <= fit * 1.001 && fit < max ? null : scale;
    this.layout();
    const now = this.canvas.getBoundingClientRect();
    this.scroller.scrollLeft += now.left + u * now.width - x;
    this.scroller.scrollTop += now.top + v * now.height - y;
    this.onChange();
  }
}
