// Timeline façon logiciel de montage : règle, vignettes, forme d'onde, tête de lecture, poignées, coupes.
import { pieceAt, pieces } from './cut.js';

const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pad = (n) => String(n).padStart(2, '0');

/** HH:MM:SS:II, la dernière paire étant le numéro d'image dans la seconde. */
export function timecode(t, fps) {
  const base = Math.max(1, Math.round(fps));
  const frames = Math.max(0, Math.round(t * fps));
  const s = Math.floor(frames / base);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, frames % base].map(pad).join(':');
}

export class Timeline {
  #thumbs = [];
  #peaks = null;
  #state = { duration: 1, fps: 25, time: 0, start: 0, end: 1, marks: [], aspect: 16 / 9 };

  /** onSeek(t) ; onCut('start' | 'end' | numéro de repère, t) */
  constructor(root, { onSeek, onCut }) {
    const q = (name) => root.querySelector(`[data-tl="${name}"]`);
    this.el = Object.fromEntries(['lane', 'ruler', 'video', 'audio', 'before', 'after', 'range', 'start', 'end', 'head', 'cache', 'scroll', 'pieces'].map((n) => [n, q(n)]));
    this.root = root;
    this.el.scroll.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      this.setZoom(this.zoom * Math.exp(-clamp(e.deltaY, -120, 120) * 0.003), e.clientX);
    }, { passive: false });

    const timeAt = (e) => {
      const box = this.el.lane.getBoundingClientRect();
      return clamp((e.clientX - box.left) / box.width, 0, 1) * this.#state.duration;
    };
    this.el.lane.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      const edge = e.target.closest('[data-edge]')?.dataset.edge;
      const apply = (ev) => (edge !== undefined ? onCut(edge, timeAt(ev)) : onSeek(timeAt(ev)));
      this.el.lane.setPointerCapture(e.pointerId);
      if (edge === undefined) apply(e);
      const move = (ev) => apply(ev);
      const stop = () => {
        this.el.lane.removeEventListener('pointermove', move);
        this.el.lane.removeEventListener('pointerup', stop);
        this.el.lane.removeEventListener('pointercancel', stop);
      };
      this.el.lane.addEventListener('pointermove', move);
      this.el.lane.addEventListener('pointerup', stop);
      this.el.lane.addEventListener('pointercancel', stop);
    });

    const keys = (name, act, valueOf = () => this.#state[name === 'head' ? 'time' : name]) => this.el[name].addEventListener('keydown', (e) => {
      const { fps, duration } = this.#state;
      const by = { ArrowLeft: -1, ArrowRight: 1, PageDown: -fps, PageUp: fps }[e.key];
      const value = valueOf(e);
      if (value === undefined) return;
      if (by) act(clamp(value + (by * (e.shiftKey ? 10 : 1)) / fps, 0, duration), e);
      else if (e.key === 'Home') act(0, e);
      else if (e.key === 'End') act(duration, e);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    keys('head', onSeek);
    keys('start', (t) => onCut('start', t));
    keys('end', (t) => onCut('end', t));
    const markOf = (e) => e.target.closest('[data-edge]')?.dataset.edge;
    keys('pieces', (t, e) => onCut(markOf(e), t), (e) => this.#state.marks[markOf(e)]?.t);
    new ResizeObserver(() => this.draw()).observe(this.el.lane);
  }

  load(state) {
    this.#thumbs = [];
    this.#peaks = null;
    Object.assign(this.#state, state);
    this.root.dataset.audio = 'unknown';
    this.setZoom(1);
    this.setCache([]);
    this.update({});
    this.draw();
  }

  /** Met à jour time, start, end ou fps. */
  update(changes) {
    const s = Object.assign(this.#state, changes);
    const pct = (t) => `${(t / s.duration) * 100}%`;
    const { head, start, end, before, after, range } = this.el;
    head.style.left = pct(s.time);
    start.style.left = range.style.left = pct(s.start);
    end.style.left = pct(s.end);
    before.style.width = pct(s.start);
    range.style.right = after.style.width = pct(s.duration - s.end);
    for (const [el, t] of [[head, s.time], [start, s.start], [end, s.end]]) {
      el.setAttribute('aria-valuemin', 0);
      el.setAttribute('aria-valuemax', s.duration.toFixed(2));
      el.setAttribute('aria-valuenow', t.toFixed(2));
      el.setAttribute('aria-valuetext', timecode(t, s.fps));
    }
    if ('marks' in changes || 'start' in changes || 'end' in changes) this.#drawPieces();
    if ('time' in changes || 'marks' in changes) this.#markCurrent();
    if ('fps' in changes) this.#drawRuler();
    if ('time' in changes && this.zoom > 1) this.#reveal();
  }

  /** Bouts retirés et repères de coupe. Les éléments sont réutilisés, pour ne pas casser un glissement en cours. */
  #drawPieces() {
    const { duration, fps, marks, start, end } = this.#state, host = this.el.pieces;
    const list = pieces({ start, end, marks }), pct = (t) => `${(t / duration) * 100}%`;
    while (host.children.length > list.length * 2 - 1) host.lastChild.remove();
    while (host.children.length < list.length * 2 - 1) host.append(document.createElement('div'));
    list.forEach((p, i) => {
      const el = host.children[i], mark = host.children[list.length + i];
      el.className = 'piece';
      for (const name of ['role', 'tabindex', 'aria-label', 'aria-valuenow', 'aria-valuetext', 'data-edge']) el.removeAttribute(name);
      el.toggleAttribute('data-off', p.off);
      el.style.left = pct(p.start);
      el.style.width = pct(p.end - p.start);
      if (i === list.length - 1) return;
      mark.className = 'mark';
      mark.removeAttribute('data-off');
      mark.style.left = pct(p.end);
      mark.style.width = '';
      for (const [name, value] of Object.entries({ role: 'slider', tabindex: 0, 'data-edge': i, 'aria-label': `Coupe ${i + 1}`, 'aria-valuemin': 0, 'aria-valuemax': duration.toFixed(2), 'aria-valuenow': p.end.toFixed(2), 'aria-valuetext': timecode(p.end, fps) })) mark.setAttribute(name, value);
    });
  }

  /** Souligne le bout où se trouve la tête de lecture : c'est lui que « Retirer » vise. */
  #markCurrent() {
    const { time, marks } = this.#state, at = marks.length ? pieceAt(this.#state, time) : -1;
    [...this.el.pieces.querySelectorAll('.piece')].forEach((el, i) => el.toggleAttribute('data-current', i === at));
  }

  /** Agrandit la timeline autour de la position x de l'écran, ou de la tête de lecture. */
  zoom = 1;
  setZoom(zoom, x) {
    const { scroll, lane, head } = this.el, max = Math.max(1, 12000 / scroll.clientWidth);
    const from = lane.getBoundingClientRect();
    x ??= head.getBoundingClientRect().left;
    const u = clamp((x - from.left) / from.width, 0, 1);
    this.zoom = clamp(zoom, 1, max);
    lane.style.width = this.zoom === 1 ? '' : `${this.zoom * 100}%`;
    const to = lane.getBoundingClientRect();
    scroll.scrollLeft += to.left + u * to.width - x;
  }

  /** Garde la tête de lecture visible quand la timeline est agrandie. */
  #reveal() {
    const { scroll, head } = this.el, view = scroll.getBoundingClientRect(), x = head.getBoundingClientRect().left - view.left;
    if (x < 0 || x > view.width - 10) scroll.scrollLeft += x - view.width * 0.1;
  }

  /** Trait fin au-dessus du clip : images déjà calculées. */
  setCache(times) {
    const c = this.#context(this.el.cache);
    if (!c) return;
    const { ctx, w, h } = c, { duration, fps } = this.#state, wide = w / duration / fps;
    ctx.fillStyle = getComputedStyle(this.el.cache).color;
    for (const t of times) ctx.fillRect((t / duration) * w, 0, wide * 1.3 + 0.5, h);
  }

  get thumbCount() {
    const { lane, video } = this.el;
    return clamp(Math.ceil(lane.clientWidth / Math.max(20, video.clientHeight * this.#state.aspect)), 1, 60);
  }

  addThumb(time, canvas) {
    this.#thumbs.push({ time, canvas });
    this.#drawThumbs();
  }

  setPeaks(peaks) {
    this.#peaks = peaks;
    this.root.dataset.audio = peaks ? 'yes' : 'none';
    this.#drawWave();
  }

  draw() {
    this.#drawRuler();
    this.#drawThumbs();
    this.#drawWave();
  }

  #context(canvas) {
    const dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return null;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    return { ctx, w, h };
  }

  #drawRuler() {
    const c = this.#context(this.el.ruler);
    if (!c) return;
    const { ctx, w, h } = c, { duration, fps } = this.#state;
    const style = getComputedStyle(this.el.ruler);
    const step = STEPS.find((s) => (s / duration) * w >= 84) ?? STEPS.at(-1);
    ctx.fillStyle = ctx.strokeStyle = style.color;
    ctx.font = `11px ${style.fontFamily}`;
    ctx.textBaseline = 'top';
    // À 29,97 i/s, une seconde de timecode (30 images) dure un peu plus d'une seconde réelle.
    const minor = (step / 5) * (Math.max(1, Math.round(fps)) / fps);
    for (let i = 0; i * minor <= duration + 1e-6; i++) {
      const x = Math.round(((i * minor) / duration) * w) + 0.5, major = i % 5 === 0;
      ctx.globalAlpha = major ? 0.7 : 0.35;
      ctx.beginPath();
      ctx.moveTo(x, h);
      ctx.lineTo(x, h - (major ? 10 : 5));
      ctx.stroke();
      if (major && x < w - 50) {
        ctx.globalAlpha = 1;
        const tc = timecode(i * minor, fps);
        ctx.fillText(step < 1 ? tc.slice(3) : tc.slice(duration >= 3600 ? 0 : 3, 8), x + 4, 3);
      }
    }
  }

  #drawThumbs() {
    const c = this.#context(this.el.video);
    if (!c || !this.#thumbs.length) return;
    const { ctx, w, h } = c, { duration, aspect } = this.#state;
    const tw = Math.max(20, h * aspect);
    for (let x = 0; x < w; x += tw) {
      const t = ((x + tw / 2) / w) * duration;
      const best = this.#thumbs.reduce((a, b) => (Math.abs(b.time - t) < Math.abs(a.time - t) ? b : a));
      ctx.drawImage(best.canvas, x, 0, tw, h);
    }
  }

  #drawWave() {
    const c = this.#context(this.el.audio);
    if (!c || !this.#peaks) return;
    const { ctx, w, h } = c, n = this.#peaks.length;
    ctx.fillStyle = getComputedStyle(this.el.audio).color;
    for (let x = 0; x < w; x += 2) {
      let p = 0;
      for (let i = Math.floor((x / w) * n); i < Math.max(Math.floor((x / w) * n) + 1, ((x + 2) / w) * n); i++) p = Math.max(p, this.#peaks[i] ?? 0);
      const bar = Math.max(1, p * (h - 4));
      ctx.fillRect(x, (h - bar) / 2, 1.25, bar);
    }
  }
}
