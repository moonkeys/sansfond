import { Compositor, detectScreen } from './compositor.js';
import { Segmenter, steady } from './segmenter.js';
import { Timeline, timecode } from './timeline.js';
import { CropBox } from './crop.js';

const $ = (id) => document.getElementById(id);
const main = $('main'), panel = $('panel'), canvas = $('canvas'), scroller = $('scroller');
const radios = (name) => [...document.querySelectorAll(`input[name="${name}"]`)];
const setRadio = (name, value) => radios(name).forEach((r) => { r.checked = r.value === value; });

const DEFAULTS = {
  key: [0, 177, 64], tolerance: 35, softness: 80, spill: 100,
  threshold: 50, hardness: 10, clean: true, grow: 0, feather: 0,
};
const SLIDERS = {
  chroma: [
    ['tolerance', 'Tolérance', 0, 100, 1, 'Augmentez si du fond reste visible'],
    ['softness', 'Douceur', 0, 100, 1, 'Conserve cheveux et transparences'],
    ['spill', 'Retirer les reflets', 0, 100, 1, 'Enlève la teinte verte sur le sujet'],
  ],
  ai: [
    ['threshold', 'Seuil', 0, 100, 1, 'Plus haut : garde moins de choses'],
    ['hardness', 'Netteté', 0, 100, 1, 'Plus haut : bords plus francs'],
  ],
  edge: [
    ['grow', 'Épaisseur', -10, 10, 0.5, 'En pixels : négatif pour rétrécir, positif pour élargir'],
    ['feather', 'Adoucir', 0, 20, 0.5, 'En pixels'],
  ],
};
// La compression vidéo mélange sujet et fond sur le pixel du bord : on le rogne par défaut.
const defaultsFor = (m, model) => ({
  ...DEFAULTS, ...EDGES[model], model, grow: m.kind === 'video' ? -1 : 0, key: detectedKey ?? DEFAULTS.key,
});
// Le petit modèle hésite davantage autour du sujet : un masque plus tranché évite le halo.
const EDGES = {
  live: { threshold: 58, hardness: 40 },
  fast: { threshold: DEFAULTS.threshold, hardness: DEFAULTS.hardness },
  precise: { threshold: DEFAULTS.threshold, hardness: DEFAULTS.hardness },
};
const FORMATS = {
  image: [
    ['png', 'PNG transparent', 'Sans perte, lu partout.'],
    ['webp', 'WebP transparent', 'Plus léger, idéal pour un site web.'],
  ],
  video: [
    ['webm', 'WebM transparent', 'Pour le web et OBS, avec le son. Safari n’affiche pas cette transparence.'],
    ['png-seq', 'Séquence PNG (ZIP)', 'Pour Premiere, After Effects, DaVinci ou Final Cut. Sans le son, fichier volumineux.'],
  ],
};

const settings = { ...DEFAULTS, mode: 'chroma', model: 'fast' };
const segmenter = new Segmenter();
let compositor = null;
// { kind, file, name, full: { w, h }, crop: { x, y, w, h } | null, width, height (zone gardée),
//   bitmap? (recadré), whole? (bitmap entier), video?, url?, cut?, fps? }
let media = null;
let view = 'result';
let detectedKey = null;
let exporting = null;  // AbortController pendant un export
let picking = false;
let realSize = false;
let cropping = false;
let reading = null;    // AbortController de la lecture des vignettes et du son

/* ---------- Messages ---------- */

function showError(text) {
  $('message').textContent = text ?? '';
  $('message').hidden = !text;
}

function setStatus(text, progress) {
  $('status').hidden = !text;
  $('status-text').textContent = text ?? '';
  const bar = $('status-bar');
  bar.hidden = progress === undefined;
  if (progress !== undefined) bar.value = progress;
}

const mega = (n) => `${Math.round(n / 1e6)} Mo`;
segmenter.onProgress = (got, total) => setStatus(
  got < total ? `Téléchargement du modèle, une seule fois : ${mega(got)} sur ${mega(total)}` : 'Préparation du modèle…',
  got / total,
);

/* ---------- Rendu ---------- */

let renderQueued = false;
function render() {
  if (renderQueued || !media || exporting) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    // La pipette se fait sur l'original, sinon la couleur à prélever est déjà invisible.
    if (media && !exporting) compositor.render(settings, picking || cropping ? 'original' : view);
  });
}

function layout() {
  if (!media) return;
  const { width, height } = cropping ? { width: media.full.w, height: media.full.h } : media;
  let k = 1 / (devicePixelRatio || 1);
  if (!realSize) {
    const box = document.querySelector('.screen');
    k = Math.min((box.clientWidth - 24) / width, (box.clientHeight - 24) / height, 1);
  }
  canvas.style.width = `${Math.max(1, width * k)}px`;
  canvas.style.height = `${Math.max(1, height * k)}px`;
  scroller.classList.toggle('real', realSize);
}
new ResizeObserver(layout).observe(document.querySelector('.screen'));

/** L'image courante, réduite à la zone gardée. */
function source() {
  if (media.bitmap) return media.bitmap;
  if (!media.crop) return media.video;
  const { x, y, w, h } = media.crop;
  if (media.cropped?.width !== w || media.cropped?.height !== h) media.cropped = new OffscreenCanvas(w, h);
  media.cropped.getContext('2d').drawImage(media.video, x, y, w, h, 0, 0, w, h);
  return media.cropped;
}

/* ---------- Traitement IA ---------- */

let aiBusy = false, aiDirty = false;

async function refreshAI() {
  if (!media || settings.mode !== 'ai' || exporting || cropping) return;
  if (aiBusy) { aiDirty = true; return; }
  aiBusy = true;
  const target = media, { crop } = media, model = settings.model;
  let frame = null;
  try {
    const playing = target.video && !target.video.paused;
    if (!playing) setStatus('Détourage en cours…');
    // On fige l'image analysée pour que le masque tombe toujours sur la bonne image.
    frame = target.bitmap ?? await createImageBitmap(source());
    const matte = await segmenter.run(frame, frame.width, frame.height, model, !!target.video);
    if (media === target && settings.mode === 'ai' && settings.model === model && media.crop === crop && !exporting && !cropping) {
      compositor.setSource(frame, frame.width, frame.height);
      compositor.setMatte(matte);
      render();
    }
    if (media === target) { setStatus(null); showError(null); }
  } catch (e) {
    if (e.name === 'AbortError') {
      aiDirty = true; // relance avec les nouveaux réglages, si l'IA est toujours choisie
    } else if (media === target) {
      console.error(e);
      setStatus(null);
      aiDirty = false;
      target.video?.pause();
      showError('Le détourage automatique n’a pas fonctionné. Vérifiez votre connexion, ou choisissez un modèle plus léger. Détail : ' + e.message);
    }
  } finally {
    if (frame && target.video) frame.close();
    aiBusy = false;
    const again = aiDirty || media !== target;
    aiDirty = false;
    if (again || (media?.video && !media.video.paused)) refreshAI();
  }
}

/** À appeler dès que l'image source ou la méthode change. */
function refresh() {
  if (!media || exporting) return;
  if (cropping) {
    setStatus(null);
    compositor.setSource(media.whole ?? media.video, media.full.w, media.full.h);
    render();
    return;
  }
  if (settings.mode === 'ai') { refreshAI(); return; }
  setStatus(null);
  compositor.setSource(source(), media.width, media.height);
  render();
}

/* ---------- Ouverture d'un fichier ---------- */

async function readImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { premultiplyAlpha: 'none' });
  } catch {
    throw new Error('Ce navigateur ne sait pas lire cette image. Convertissez-la en JPEG ou PNG.');
  }
  const { width, height } = bitmap;
  // Au-delà, les navigateurs réduisent le canvas en silence : on préfère le faire nous-mêmes.
  const k = Math.min(1, Math.min(compositor.maxSize, 8192) / Math.max(width, height), Math.sqrt(50e6 / (width * height)));
  if (k < 1) {
    const small = await createImageBitmap(bitmap, {
      resizeWidth: Math.round(width * k), resizeHeight: Math.round(height * k), resizeQuality: 'high', premultiplyAlpha: 'none',
    });
    bitmap.close();
    bitmap = small;
  }
  return { kind: 'image', bitmap, whole: bitmap, width: bitmap.width, height: bitmap.height, reduced: k < 1 };
}

async function readVideo(file) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.loop = true;
  const url = URL.createObjectURL(file);
  try {
    await new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error('Ce navigateur ne sait pas lire cette vidéo. Convertissez-la en MP4 H.264.'));
      video.src = url;
    });
    if (!video.videoWidth) throw new Error('Ce fichier ne contient pas d’image.');
    if (Math.max(video.videoWidth, video.videoHeight) > compositor.maxSize) throw new Error('Cette vidéo est trop grande pour votre carte graphique.');
    // Les WebM enregistrés par un navigateur n'annoncent pas leur durée : aller à la fin la révèle.
    if (!Number.isFinite(video.duration)) {
      await new Promise((resolve) => { video.onseeked = resolve; video.currentTime = 1e7; });
      await new Promise((resolve) => { video.onseeked = resolve; video.currentTime = 0; });
      if (!Number.isFinite(video.duration)) throw new Error('La durée de cette vidéo est illisible. Convertissez-la en MP4 H.264.');
    }
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  return { kind: 'video', video, url, cut: { start: 0, end: video.duration }, width: video.videoWidth, height: video.videoHeight };
}

let opening = 0;
async function openFile(file) {
  if (!file || exporting) return;
  if (!compositor) {
    try { compositor = new Compositor(canvas); } catch (e) {
      console.error(e);
      document.querySelector('.drop .hint').textContent = 'Votre navigateur ne propose pas WebGL 2, nécessaire au détourage. Essayez une version récente de Chrome, Edge ou Firefox.';
      return;
    }
  }
  const token = ++opening;
  showError(null);
  let next;
  try {
    const isVideo = file.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name);
    next = await (isVideo ? readVideo(file) : readImage(file));
  } catch (e) {
    if (token !== opening) return;
    if (media) showError(e.message);
    else document.querySelector('.drop .hint').textContent = e.message;
    return;
  }
  if (token !== opening) { next.bitmap?.close(); if (next.url) URL.revokeObjectURL(next.url); return; }

  if (media?.video) { media.video.pause(); media.video.removeAttribute('src'); URL.revokeObjectURL(media.url); }
  // L'IA lit peut-être encore l'ancien bitmap : on le laisse au ramasse-miettes.
  if (cropping) closeCrop();
  media = {
    ...next, file, name: (file.name || 'image').replace(/\.[^.]+$/, '') || 'image',
    full: { w: next.width, h: next.height }, crop: null, fps: 25,
  };
  $('filename').textContent = file.name || 'Image collée';

  const screen = detectScreen(media.bitmap ?? media.video, media.width, media.height);
  detectedKey = screen?.key ?? null;
  const model = media.kind === 'video' ? 'live' : navigator.gpu ? 'precise' : 'fast';
  // Inutile de finir de charger un modèle dont le nouveau fichier ne se servira pas.
  if (aiBusy && (screen || model !== settings.model)) segmenter.cancel();
  Object.assign(settings, defaultsFor(media, model), { mode: screen ? 'chroma' : 'ai' });
  $('detected').textContent = (screen
    ? `Fond ${screen.name} reconnu.`
    : 'Pas de fond vert reconnu : le sujet est repéré automatiquement.')
    + (media.reduced ? ` Image réduite à ${media.width} × ${media.height} px pour tenir en mémoire.` : '');

  $('format').replaceChildren(...FORMATS[media.kind].map(([v, label]) => new Option(label, v)));
  $('scale-row').hidden = media.kind !== 'video';
  main.dataset.kind = media.kind;
  updateFormatNote();
  $('transport').hidden = $('timeline').hidden = media.kind !== 'video';
  if (!media.video) reading?.abort();
  $('change').hidden = false;
  main.dataset.state = 'ready';
  goTo('cut');
  setPicking(false);
  view = 'result';
  setRadio('view', view);
  realSize = false;
  $('zoom').setAttribute('aria-pressed', 'false');
  compositor.setMatte(null);
  compositor.setSource(media.bitmap ?? media.video, media.width, media.height);
  syncControls();
  syncSize();
  if (media.video) bindVideo(media.video);
  refresh();
  // Pendant le premier calcul IA, on montre l'original plutôt qu'une zone vide.
  if (settings.mode === 'ai') render();
}

/* ---------- Vidéo : lecture ---------- */

const seconds = (t) => (t < 60
  ? `${t.toFixed(1).replace('.', ',')} s`
  : `${Math.floor(Math.round(t) / 60)} min ${String(Math.round(t) % 60).padStart(2, '0')} s`);

const timeline = new Timeline($('timeline'), { onSeek: seek, onCut: moveEdge });

function seek(t) {
  const { video } = media;
  if (!video || exporting) return;
  video.currentTime = Math.min(Math.max(0, t), video.duration);
  updateTime(video.currentTime);
}

/** Déplace une coupe et montre l'image correspondante. */
function moveEdge(edge, t) {
  if (exporting) return;
  media.video.pause();
  setCut({ [edge]: t }, edge);
  seek(edge === 'end' ? Math.max(media.cut.start, media.cut.end - 0.5 / media.fps) : media.cut.start);
}

/** Avance d'une image ; on vise le milieu de l'image pour ne pas retomber sur la voisine. */
function step(by) {
  media.video.pause();
  seek((Math.floor(media.video.currentTime * media.fps + 0.01) + by + 0.5) / media.fps);
}

function updateTime(t = media?.video?.currentTime) {
  if (!media?.video) return;
  $('time').textContent = timecode(Math.floor(t * media.fps + 0.01) / media.fps, media.fps);
  timeline.update({ time: t });
}

/** Change le passage à garder ; les valeurs absentes ne bougent pas. */
function setCut({ start = media.cut.start, end = media.cut.end }, moved) {
  const { video: { duration }, fps } = media;
  const gap = Math.min(2 / fps, duration), snap = (t) => Math.round(t * fps) / fps;
  start = Math.max(0, snap(start));
  end = duration - end < 0.5 / fps ? duration : snap(end);
  if (moved === 'start') start = Math.max(0, Math.min(start, end - gap));
  else end = Math.min(duration, Math.max(end, start + gap));
  media.cut = { start, end };
  syncCut();
}

function syncCut() {
  const { cut: { start, end }, video: { duration }, fps } = media;
  timeline.update({ start, end });
  const whole = start === 0 && end === duration;
  $('cut-text').textContent = whole
    ? 'Faites glisser les bords du clip pour choisir le passage'
    : `${timecode(start, fps)} à ${timecode(end, fps)}`;
  $('cut-all').hidden = whole;
  $('total').textContent = timecode(end - start, fps);
  syncSummary();
}

function bindVideo(video) {
  const current = media;
  const onFrame = () => {
    if (media !== current) return;
    const { start, end } = media.cut;
    if (!video.paused) {
      updateTime();
      if (!video.seeking && end < video.duration && video.currentTime >= end - 0.02) video.currentTime = start;
      else if (settings.mode === 'chroma') refresh();
    }
    schedule();
  };
  const schedule = () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(onFrame) : requestAnimationFrame(onFrame));
  schedule();
  const playing = (on) => {
    $('play').toggleAttribute('data-playing', on);
    $('play').setAttribute('aria-label', on ? 'Pause' : 'Lire');
  };
  video.onseeked = () => { if (media === current) { if (!video.paused) updateTime(); refresh(); } };
  video.onplay = () => { if (media === current) { playing(true); refresh(); } };
  video.onpause = () => { if (media === current) { playing(false); refresh(); } };
  playing(false);
  $('sound').setAttribute('aria-pressed', 'false');
  timeline.load({ duration: video.duration, fps: media.fps, time: 0, ...media.cut, aspect: media.width / media.height });
  syncCut();
  updateTime();

  reading?.abort();
  const { signal } = reading = new AbortController();
  // Après la mise en page, pour connaître la largeur de la piste.
  requestAnimationFrame(async () => {
    try {
      const { readTimeline } = await import('./video.js');
      await readTimeline({
        file: current.file, duration: video.duration, count: timeline.thumbCount, height: 116, signal,
        onRate(fps) { if (signal.aborted) return; current.fps = fps; timeline.update({ fps }); syncCut(); updateTime(); },
        onThumb(t, shot) { if (!signal.aborted) timeline.addThumb(t, shot); },
        onPeaks(peaks) { if (!signal.aborted) timeline.setPeaks(peaks); },
      });
    } catch (e) {
      // La timeline reste utilisable sans vignettes ; l'export expliquera le problème s'il persiste.
      console.warn('Timeline incomplète', e);
      if (!signal.aborted) timeline.setPeaks(null);
    }
  });
}

function togglePlay() {
  const v = media?.video;
  if (!v || exporting || cropping) return;
  if (!v.paused) { v.pause(); return; }
  if (v.currentTime < media.cut.start - 0.05 || v.currentTime >= media.cut.end - 0.05) v.currentTime = media.cut.start;
  v.play().catch((e) => showError(e.message));
}
const moveTo = (t) => { media.video.pause(); seek(t); };
const goStart = () => moveTo(media.cut.start), goEnd = () => moveTo(media.cut.end - 0.5 / media.fps);
const startHere = () => setCut({ start: Math.floor(media.video.currentTime * media.fps + 0.01) / media.fps }, 'start');
const endHere = () => setCut({ end: (Math.floor(media.video.currentTime * media.fps + 0.01) + 1) / media.fps }, 'end');
$('play').onclick = togglePlay;
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('go-start').onclick = goStart;
$('go-end').onclick = goEnd;
$('start-here').onclick = startHere;
$('end-here').onclick = endHere;
$('cut-all').onclick = () => setCut({ start: 0, end: media.video.duration });
$('sound').onclick = () => {
  const v = media?.video;
  if (!v) return;
  v.muted = !v.muted;
  $('sound').setAttribute('aria-pressed', String(!v.muted));
};

addEventListener('keydown', (e) => {
  if (!media || e.ctrlKey || e.metaKey || e.altKey) return;
  if (cropping && (e.key === 'Enter' || e.key === 'Escape')) {
    if (e.target.closest('button, select')) return;
    e.preventDefault();
    if (e.key === 'Enter') applyCrop(); else cancelCrop();
    return;
  }
  if (e.key === 'Escape' && picking) { setPicking(false); return; }
  if (!media.video || exporting || e.target.closest('input[type="number"], select')) return;
  const act = {
    ' ': togglePlay, i: startHere, o: endHere, ArrowLeft: () => step(-1), ArrowRight: () => step(1), Home: goStart, End: goEnd,
  }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  // Un champ ou un bouton atteint au clavier garde ses propres touches.
  if (!act || (!/^[io]$/i.test(e.key) && e.target.closest('input, button, summary'))) return;
  e.preventDefault();
  act();
});
// Après un clic à la souris, on rend le clavier à la timeline.
addEventListener('click', (e) => {
  if (e.detail > 0) e.target.closest('button, summary, input[type="radio"], input[type="range"], input[type="checkbox"]')?.blur();
});

/* ---------- Recadrage ---------- */

const size = (w, h) => `${Math.round(w)} × ${Math.round(h)}`;
const cropBox = new CropBox($('crop'), (r) => { if (cropping) $('dims').textContent = `${size(r.w, r.h)} px`; });

/** Répercute la taille de la zone gardée sur l'affichage et les choix d'export. */
function syncSize() {
  const { width, height } = media, short = Math.min(width, height);
  $('dims').textContent = `${size(width, height)} px`;
  $('scale').replaceChildren(
    new Option(`D’origine (${size(width, height)})`, 1),
    ...[1080, 720, 480].filter((s) => s < short).map((s) => new Option(`${s}p, plus léger`, s / short)),
  );
  $('crop-open').textContent = media.crop ? 'Modifier le recadrage' : 'Recadrer l’image';
  $('crop-clear').hidden = !media.crop;
  layout();
  syncSummary();
}

function openCrop() {
  if (!media || exporting) return;
  goTo('cut');
  media.video?.pause();
  setPicking(false);
  cropping = true;
  $('crop-toggle').setAttribute('aria-pressed', 'true');
  $('crop-toggle').textContent = 'Appliquer';
  if (aiBusy) segmenter.cancel();
  $('crop').hidden = $('crop-tools').hidden = false;
  $('crop-open').hidden = $('crop-clear').hidden = true;
  const { w, h } = media.full;
  $('ratio').value = media.ratio ?? '';
  cropBox.open(w, h, media.crop ?? { x: 0, y: 0, w, h }, ratioOf($('ratio').value));
  layout();
  refresh();
  const section = $('crop-tools').closest('details');
  section.open = true;
  // Sur téléphone, l'inspecteur est sous l'image : on ne quitte pas le cadre des yeux.
  if (panel.scrollHeight > panel.clientHeight) section.scrollIntoView({ block: 'nearest' });
  $('crop').querySelector('.crop-frame').focus({ preventScroll: true });
}

function ratioOf(value) {
  if (!value) return null;
  if (value === 'original') return media.full.w / media.full.h;
  const [a, b] = value.split(':');
  return a / b;
}

function closeCrop() {
  cropping = false;
  $('crop-toggle').setAttribute('aria-pressed', 'false');
  $('crop-toggle').textContent = 'Recadrer';
  $('crop').hidden = $('crop-tools').hidden = true;
  $('crop-open').hidden = false;
}

async function setCrop(rect) {
  const target = media, { w, h } = media.full;
  const crop = rect && (rect.w < w || rect.h < h) ? rect : null;
  if (media.whole) {
    const bitmap = crop
      ? await createImageBitmap(media.whole, crop.x, crop.y, crop.w, crop.h, { premultiplyAlpha: 'none' })
      : media.whole;
    if (media !== target) return;
    media.bitmap = bitmap;
  }
  media.crop = crop;
  media.width = crop?.w ?? w;
  media.height = crop?.h ?? h;
  closeCrop();
  showKept();
}

/** Affiche la zone gardée ; en attendant le nouveau masque, on la montre telle quelle. */
function showKept() {
  compositor.setMatte(null);
  compositor.setSource(source(), media.width, media.height);
  syncSize();
  render();
  refresh();
}

const applyCrop = () => {
  media.ratio = $('ratio').value;
  return setCrop(cropBox.result(media.kind === 'video'));
};
const cancelCrop = () => { closeCrop(); showKept(); };
$('crop-open').onclick = openCrop;
$('crop-toggle').onclick = () => (cropping ? applyCrop() : openCrop());
$('crop-apply').onclick = applyCrop;
$('crop-cancel').onclick = cancelCrop;
$('crop-clear').onclick = () => { media.ratio = ''; setCrop(null); };
$('ratio').onchange = (e) => cropBox.setRatio(ratioOf(e.target.value));

/* ---------- Pages ---------- */

function goTo(page) {
  if (page === 'export' && cropping) applyCrop();
  if (page === 'export' && picking) setPicking(false);
  main.dataset.page = page;
  for (const b of document.querySelectorAll('[data-go]')) {
    if (b.dataset.go === page) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
}
document.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => goTo(b.dataset.go); });

/* ---------- Réglages ---------- */

const hex = (rgb) => '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

for (const [group, list] of Object.entries(SLIDERS)) {
  const host = document.querySelector(`[data-sliders="${group}"]`);
  for (const [name, label, min, max, step, hint] of list) {
    const row = document.createElement('div');
    row.title = `${hint}. Double-clic sur le nom pour rétablir.`;
    const limits = `min="${min}" max="${max}" step="${step}"`;
    row.innerHTML = `<label for="s-${name}">${label}</label><input id="s-${name}" type="range" name="${name}" ${limits}>`
      + `<input type="number" aria-label="${label}, valeur" ${limits}>`;
    const [range, number] = row.querySelectorAll('input');
    const set = (v) => { settings[name] = v; range.value = v; render(); };
    range.oninput = () => { set(+range.value); number.value = range.value; };
    number.oninput = () => { if (number.value !== '' && number.checkValidity()) set(+number.value); };
    number.onblur = () => row.sync();
    row.sync = () => { range.value = number.value = settings[name]; };
    row.querySelector('label').ondblclick = () => { set(defaultsFor(media, settings.model)[name]); row.sync(); };
    host.append(row);
  }
}

function syncControls() {
  panel.dataset.mode = settings.mode;
  setRadio('mode', settings.mode);
  setRadio('model', settings.model);
  $('key').value = hex(settings.key);
  $('clean').checked = settings.clean;
  panel.querySelectorAll('.sliders > div').forEach((row) => row.sync());
}

function setPicking(on) {
  picking = on;
  $('dropper').setAttribute('aria-pressed', String(on));
  $('dropper').textContent = on ? 'Cliquez sur le fond…' : 'Prélever dans l’image';
  scroller.classList.toggle('picking', on);
  render();
}

radios('mode').forEach((r) => { r.onchange = () => { settings.mode = r.value; if (aiBusy) segmenter.cancel(); setPicking(false); showError(null); syncControls(); refresh(); }; });
radios('model').forEach((r) => { r.onchange = () => {
  // Les réglages de bord suivent le modèle, sauf si l'utilisateur les a déjà modifiés.
  for (const [name, value] of Object.entries(EDGES[settings.model])) if (settings[name] === value) settings[name] = EDGES[r.value][name];
  settings.model = r.value; syncControls(); if (aiBusy) segmenter.cancel(); showError(null); refresh(); }; });
radios('view').forEach((r) => { r.onchange = () => { view = r.value; render(); }; });
radios('back').forEach((r) => {
  r.onchange = () => {
    scroller.classList.toggle('checker', r.value === 'checker');
    scroller.style.background = r.value === 'checker' ? '' : r.value;
  };
});
$('clean').onchange = (e) => { settings.clean = e.target.checked; render(); };
$('key').oninput = (e) => {
  settings.key = [1, 3, 5].map((i) => parseInt(e.target.value.slice(i, i + 2), 16));
  render();
};
$('dropper').onclick = () => setPicking(!picking);
$('reset').onclick = () => {
  const { mode, model } = settings;
  Object.assign(settings, defaultsFor(media, model), { mode });
  syncControls();
  render();
};
$('zoom').onclick = () => {
  realSize = !realSize;
  $('zoom').setAttribute('aria-pressed', String(realSize));
  layout();
};

canvas.onclick = (e) => {
  if (!picking || !media || cropping) return;
  const box = canvas.getBoundingClientRect();
  const x = ((e.clientX - box.left) / box.width) * media.width;
  const y = ((e.clientY - box.top) / box.height) * media.height;
  const ctx = new OffscreenCanvas(7, 7).getContext('2d');
  ctx.drawImage(source(), 3 - Math.floor(x), 3 - Math.floor(y));
  const { data } = ctx.getImageData(0, 0, 7, 7);
  const sum = [0, 0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    for (let c = 0; c < 3; c++) sum[c] += data[i + c];
    sum[3]++;
  }
  if (sum[3]) settings.key = sum.slice(0, 3).map((v) => Math.round(v / sum[3]));
  syncControls();
  setPicking(false);
};
panel.onsubmit = (e) => e.preventDefault();

/* ---------- Export ---------- */

function updateFormatNote() {
  const f = FORMATS[media.kind].find(([v]) => v === $('format').value);
  $('format-note').textContent = f[2];
}
$('format').onchange = updateFormatNote;

function syncSummary() {
  const k = +$('scale').value || 1, even = (v) => (k < 1 ? Math.round((v * k) / 2) * 2 : v);
  const rows = [['Image', `${size(even(media.width), even(media.height))} px`]];
  if (media.video) {
    const length = media.cut.end - media.cut.start;
    rows.unshift(['Durée', seconds(length)]);
    rows.push(['Images', `${Math.round(length * media.fps)} à ${String(media.fps).replace('.', ',')} i/s`]);
    $('export').textContent = `Télécharger ${seconds(length)} de vidéo`;
  } else $('export').textContent = 'Télécharger l’image';
  $('summary').replaceChildren(...rows.flatMap((row) => row.map((text, i) => {
    const el = document.createElement(i ? 'dd' : 'dt');
    el.textContent = text;
    return el;
  })));
}
$('scale').onchange = syncSummary;


function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

async function exportImage(type) {
  if (settings.mode === 'ai' && aiBusy) throw new Error('Le détourage n’est pas terminé. Patientez quelques secondes.');
  compositor.render(settings, 'result');
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, `image/${type}`, 0.92));
  render();
  if (!blob) throw new Error('L’image est trop grande pour être exportée par ce navigateur.');
  save(blob, `${media.name}-sans-fond.${type}`);
}

async function exportVideo(type) {
  const { file, name, video, cut, crop } = media;
  const scale = +$('scale').value;
  exporting = new AbortController();
  const { signal } = exporting;
  video.pause();
  setStatus(null);
  setPicking(false);
  $('controls').disabled = true;
  $('export-controls').hidden = true;
  $('exporting').hidden = false;
  $('transport').inert = $('timeline').inert = $('change').inert = $('crop-toggle').inert = true;
  const progress = (p) => {
    $('export-bar').value = p;
    const elapsed = (performance.now() - started) / 1000;
    const left = p > 0.03 && elapsed > 3 ? (elapsed / p) * (1 - p) : null;
    $('export-text').textContent = `${Math.floor(p * 100)} %`
      + (left === null ? '' : left < 60 ? `, encore ${Math.ceil(left)} s` : `, encore ${Math.ceil(left / 60)} min`);
  };
  const started = performance.now();
  progress(0);

  const frozen = { ...settings, grow: settings.grow * scale, feather: settings.feather * scale };
  let previous = null;
  const renderFrame = async (frame) => {
    signal.throwIfAborted();
    if (frozen.mode === 'ai') {
      previous = steady(await segmenter.run(frame, frame.width, frame.height, frozen.model, true), previous);
      compositor.setMatte(previous);
    }
    compositor.setSource(frame, frame.width, frame.height);
    compositor.render(frozen, 'result');
    return canvas;
  };

  try {
    const { exportWebM, exportPngSequence } = await import('./video.js');
    const options = { file, name, range: cut, scale, crop, renderFrame, onProgress: progress, signal };
    if (type === 'webm') {
      const { blob, lostAudio } = await exportWebM(options);
      save(blob, `${name}-sans-fond.webm`);
      if (lostAudio) showError('La vidéo est exportée, mais sans le son : ce navigateur ne sait pas le convertir.');
    } else {
      const { blob } = await exportPngSequence(options);
      save(blob, `${name}-sans-fond.zip`);
    }
  } finally {
    exporting = null;
    setStatus(null);
    $('controls').disabled = false;
    $('export-controls').hidden = false;
    $('exporting').hidden = true;
    $('transport').inert = $('timeline').inert = $('change').inert = $('crop-toggle').inert = false;
    refresh();
  }
}

$('export').onclick = async () => {
  if (!media || exporting) return;
  showError(null);
  $('export').disabled = true;
  try {
    const type = $('format').value;
    await (media.kind === 'image' ? exportImage(type) : exportVideo(type));
  } catch (e) {
    if (e.name !== 'AbortError') { console.error(e); showError(e.message); }
  } finally {
    $('export').disabled = false;
  }
};
$('cancel').onclick = () => exporting?.abort();
addEventListener('beforeunload', (e) => { if (exporting) e.preventDefault(); });

/* ---------- Entrées de fichiers ---------- */

$('pick').onclick = $('change').onclick = () => $('file').click();
$('file').onchange = (e) => { openFile(e.target.files[0]); e.target.value = ''; };
addEventListener('paste', (e) => {
  const file = [...(e.clipboardData?.files ?? [])].find((f) => /^(image|video)\//.test(f.type));
  if (file) { e.preventDefault(); openFile(file); }
});
let depth = 0;
const dragging = (on) => document.body.classList.toggle('dragging', on);
addEventListener('dragenter', (e) => { e.preventDefault(); depth++; dragging(true); });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; dragging(false); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); depth = 0; dragging(false); openFile(e.dataTransfer.files[0]); });

/* ---------- Démarrage ---------- */

(async () => {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  const half = adapter?.features.has('shader-f16');
  $('size-precise').textContent = `Modèle de ${half ? 123 : 192} Mo à charger une fois.`
    + (adapter ? '' : ' Très lent sur ce navigateur, sans accélération graphique.');
  $('size-live').textContent = 'Modèle de 0,5 Mo à charger une fois.';
  $('size-fast').textContent = `Modèle de ${adapter ? (half ? 13 : 26) : 7} Mo à charger une fois.`;
})();
