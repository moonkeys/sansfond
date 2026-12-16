import { Compositor } from './compositor.js';
import { detectScreen, trustMap } from './screen.js';
import { Segmenter, steady } from './segmenter.js';
import { Timeline, timecode } from './timeline.js';
import { CropBox } from './crop.js';
import { Pool } from './pool.js';

const $ = (id) => document.getElementById(id);
const main = $('main'), panel = $('panel'), canvas = $('canvas'), scroller = $('scroller');
const radios = (name) => [...document.querySelectorAll(`input[name="${name}"]`)];
const setRadio = (name, value) => radios(name).forEach((r) => { r.checked = r.value === value; });

const DEFAULTS = {
  key: [0, 177, 64], tolerance: 35, softness: 80, shade: 40, spill: 100,
  threshold: 50, hardness: 10, clean: true, grow: 0, feather: 0,
};
const SLIDERS = {
  chroma: [
    ['tolerance', 'Tolérance', 0, 100, 1, 'Augmentez si du fond reste visible'],
    ['shade', 'Vert à l’ombre', 0, 100, 1, 'Enlève le vert sombre, par exemple sous un bras'],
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
// Choix d'export, communs à tous les fichiers ; height : petit côté des vidéos, 0 = d'origine.
const output = { image: 'png', video: 'webm', height: 0 };
const segmenter = new Segmenter();
let compositor = null;
// { clip, kind, file, name, full: { w, h }, crop: { x, y, w, h } | null, width, height (zone gardée),
//   bitmap? (recadré), whole? (bitmap entier), video?, url?, cut?, fps? }
let media = null;
let view = 'result';
let detectedKey = null;
let exporting = null;  // AbortController pendant un export
let picking = false;
let matted = null;     // { bitmap, model, matte } : dernier masque calculé pour une photo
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

/** Donne le masque au rendu et, en mode combiné, repère où la couleur doit l'emporter. */
function applyMatte({ mode, key }, frame, matte) {
  compositor.setMatte(matte);
  compositor.setTrust(mode === 'mix' ? trustMap(frame, frame.width, frame.height, key, matte) : null);
}

async function refreshAI() {
  if (!media || settings.mode === 'chroma' || exporting || cropping) return;
  if (aiBusy) { aiDirty = true; return; }
  aiBusy = true;
  const target = media, { crop } = media, model = settings.model;
  let frame = null;
  try {
    const playing = target.video && !target.video.paused;
    if (!playing) setStatus('Détourage en cours…');
    // On fige l'image analysée pour que le masque tombe toujours sur la bonne image.
    frame = target.bitmap ?? await createImageBitmap(source());
    const known = target.bitmap && matted?.bitmap === target.bitmap && matted.model === model;
    const matte = known ? matted.matte : await segmenter.run(frame, frame.width, frame.height, model, !!target.video);
    if (target.bitmap) matted = { bitmap: target.bitmap, model, matte };
    if (media === target && settings.mode !== 'chroma' && settings.model === model && media.crop === crop && !exporting && !cropping) {
      compositor.setSource(frame, frame.width, frame.height);
      applyMatte(settings, frame, matte);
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
  if (settings.mode !== 'chroma') { refreshAI(); return; }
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

const isVideo = (file) => file.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name);
const isMedia = (file) => isVideo(file) || file.type.startsWith('image/') || /\.(jpe?g|png|webp|avif|gif|bmp)$/i.test(file.name);

const pool = new Pool($('pool'), { onSelect: (clip) => { if (clip !== media?.clip) openClip(clip); }, onRemove: removeClip });

/** Ajoute des fichiers à la liste et ouvre le premier lisible. */
async function addFiles(files) {
  files = [...files];
  if (!files.length || exporting) return;
  const complain = (text) => {
    if (media) showError(text);
    else document.querySelector('.drop .hint').textContent = text;
  };
  if (!compositor) {
    try { compositor = new Compositor(canvas); } catch (e) {
      console.error(e);
      complain('Votre navigateur ne propose pas WebGL 2, nécessaire au détourage. Essayez une version récente de Chrome, Edge ou Firefox.');
      return;
    }
  }
  const good = files.filter(isMedia);
  if (!good.length) { complain('Aucune photo ou vidéo dans cette sélection. Pour un dossier, ouvrez-le et choisissez les fichiers.'); return; }

  const added = good.map((file) => pool.add(file, isVideo(file) ? 'video' : 'image'));
  syncPool();
  readPosters(added);
  const failed = [];
  for (const clip of added) {
    const error = await openClip(clip);
    if (!error) { goTo('cut'); break; }
    if (error === 'replaced') break; // un autre fichier a été choisi entre-temps
    failed.push(`${clip.file.name} : ${error}`);
    pool.remove(clip);
  }
  syncPool();
  if (failed.length) complain(failed.join(' '));
}

function removeClip(clip) {
  if (exporting || pool.clips.length < 2) return;
  const i = pool.clips.indexOf(clip);
  pool.remove(clip);
  if (media?.clip === clip) openClip(pool.clips[Math.min(i, pool.clips.length - 1)]);
  syncPool();
}

/** Vignettes et durées de la liste, l'une après l'autre. */
let posters = Promise.resolve();
function readPosters(clips) {
  for (const clip of clips) {
    posters = posters.then(async () => {
      if (!pool.has(clip)) return;
      if (clip.kind === 'image') {
        const image = await createImageBitmap(clip.file, { resizeHeight: 80, resizeQuality: 'medium' });
        pool.setThumb(clip, image);
        image.close();
      } else {
        const { readPoster } = await import('./video.js');
        const { canvas: shot, duration } = await readPoster(clip.file, 80);
        if (shot) pool.setThumb(clip, shot);
        pool.update(clip, { detail: seconds(duration) });
      }
    }).catch((e) => console.warn('Vignette illisible', clip.file.name, e));
  }
}

/** Met de côté les réglages du fichier affiché, pour les retrouver en y revenant. */
function stash() {
  if (!media) return;
  const { clip, cut, crop, ratio, fps, strokes } = media;
  clip.saved = { look: { ...settings }, cut, crop, ratio, fps, strokes };
}

let opening = 0;
/**
 * Affiche un clip avec ses réglages, ou ceux devinés à la première ouverture.
 * quiet : pendant l'export d'un lot, sans aperçu ni lecture de la timeline.
 * Renvoie null si tout va bien, sinon le message d'erreur.
 */
async function openClip(clip, { quiet = false } = {}) {
  if (exporting && !quiet) return 'replaced';
  const token = ++opening;
  showError(null);
  let next, bitmap;
  try {
    next = await (clip.kind === 'video' ? readVideo(clip.file) : readImage(clip.file));
    const crop = clip.saved?.crop;
    bitmap = next.whole && crop
      ? await createImageBitmap(next.whole, crop.x, crop.y, crop.w, crop.h, { premultiplyAlpha: 'none' })
      : next.bitmap;
  } catch (e) {
    if (token !== opening) return 'replaced';
    if (!quiet && media) showError(`${clip.file.name} : ${e.message}`);
    return e.message;
  }
  if (token !== opening || !pool.has(clip)) { next.bitmap?.close(); if (next.url) URL.revokeObjectURL(next.url); return 'replaced'; }

  stash();
  if (media?.video) { media.video.pause(); media.video.removeAttribute('src'); URL.revokeObjectURL(media.url); }
  // L'IA lit peut-être encore l'ancien bitmap : on le laisse au ramasse-miettes.
  if (cropping) closeCrop();
  const { look, crop = null, ratio, fps = 25, cut = next.cut, strokes = [] } = clip.saved ?? {};
  const full = { w: next.width, h: next.height };
  media = { ...next, clip, file: clip.file, name: clip.name, full, crop, ratio, fps, cut, strokes, bitmap };
  $('filename').textContent = clip.file.name || 'Image collée';

  const screen = detectScreen(next.whole ?? media.video, full.w, full.h);
  detectedKey = screen?.key ?? null;
  media.width = crop?.w ?? full.w;
  media.height = crop?.h ?? full.h;
  const model = look?.model ?? (media.kind === 'video' ? 'live' : navigator.gpu ? 'precise' : 'fast');
  const mode = look?.mode ?? (!screen ? 'ai' : screen.partial ? 'mix' : 'chroma');
  // Inutile de finir de charger un modèle dont le nouveau fichier ne se servira pas.
  if (aiBusy && !quiet && (mode === 'chroma' || model !== settings.model)) segmenter.cancel();
  Object.assign(settings, defaultsFor(media, model), { mode }, look);
  $('detected').textContent = (screen
    ? `Fond ${screen.name} reconnu.${screen.partial ? ' Il ne remplit pas l’image : l’IA enlève ce qui dépasse autour.' : ''}`
    : 'Pas de fond vert reconnu : le sujet est repéré automatiquement.')
    + (media.reduced ? ` Image réduite à ${full.w} × ${full.h} px pour tenir en mémoire.` : '');

  $('format').replaceChildren(...FORMATS[media.kind].map(([v, label]) => new Option(label, v)));
  $('format').value = output[media.kind];
  $('scale-row').hidden = media.kind !== 'video';
  main.dataset.kind = media.kind;
  updateFormatNote();
  $('transport').hidden = $('timeline').hidden = media.kind !== 'video';
  if (!media.video) reading?.abort();
  $('change').hidden = false;
  main.dataset.state = 'ready';
  pool.setCurrent(clip);
  setPicking(false);
  setBrush(null);
  paintTouch();
  view = 'result';
  setRadio('view', view);
  realSize = false;
  $('zoom').setAttribute('aria-pressed', 'false');
  compositor.setMatte(null);
  compositor.setSource(source(), media.width, media.height);
  syncControls();
  syncSize();
  syncPool();
  if (media.video) bindVideo(media.video, quiet);
  if (quiet) return null;
  refresh();
  // Pendant le premier calcul IA, on montre l'original plutôt qu'une zone vide.
  if (settings.mode !== 'chroma') render();
  return null;
}

const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/** Ce qui dépend du nombre de fichiers ouverts. */
function syncPool() {
  const { clips } = pool, many = clips.length > 1;
  main.toggleAttribute('data-many', many);
  $('pool').hidden = !many;
  $('pool-count').textContent = plural(clips.length, 'fichier');
  $('export-all').hidden = $('batch-note').hidden = !many;
  $('export').classList.toggle('primary', !many);
  $('export').classList.toggle('plain', many);
  $('export-all').textContent = `Exporter les ${clips.length} fichiers`;
  const groups = ['video', 'image'].map((kind) => {
    const n = clips.filter((c) => c.kind === kind).length;
    const label = FORMATS[kind].find(([v]) => v === output[kind])[1];
    return n && `${plural(n, kind === 'video' ? 'vidéo' : 'photo')} en ${label}`;
  }).filter(Boolean);
  $('batch-note').textContent = `${groups.join(', ')}. ` + ('showDirectoryPicker' in window
    ? 'Le navigateur vous demande d’abord un dossier : créez-en un, par exemple dans Téléchargements.'
    : 'Votre navigateur peut vous demander d’autoriser plusieurs téléchargements.');
  if (media) {
    const others = clips.filter((c) => c !== media.clip && c.kind === media.kind).length;
    $('share').hidden = !others;
    $('apply-all').textContent = media.kind === 'video' ? 'Appliquer à toutes les vidéos' : 'Appliquer à toutes les photos';
    $('apply-note').textContent = 'Copie la méthode et les réglages, pas le passage ni le recadrage.';
    syncSummary();
  }
}

$('apply-all').onclick = () => {
  const others = pool.clips.filter((c) => c !== media.clip && c.kind === media.kind);
  for (const c of others) c.saved = { ...c.saved, look: { ...settings } };
  $('apply-note').textContent = `Réglages copiés sur ${plural(others.length, media.kind === 'video' ? 'autre vidéo' : 'autre photo').replace('autre ', others.length > 1 ? 'autres ' : 'autre ')}.`;
};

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

function bindVideo(video, quiet) {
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
  if (quiet) return;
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
  if (e.key === 'Escape' && (picking || brush)) { setPicking(false); setBrush(null); return; }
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
    new Option(`D’origine (${size(width, height)})`, 0),
    ...[1080, 720, 480].filter((s) => s < short).map((s) => new Option(`${s}p, plus léger`, s)),
  );
  $('scale').value = output.height && output.height < short ? output.height : 0;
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
  setBrush(null);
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
  compositor.setTrust(null);
  compositor.setSource(source(), media.width, media.height);
  paintTouch();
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

/* ---------- Retouches au pinceau ---------- */

// Traits en coordonnées de l'image entière (0 à 1) : ils survivent au recadrage et à la réduction.
let brush = null; // null | 'erase' | 'keep'
const touchCtx = document.createElement('canvas').getContext('2d');

function paintTouch() {
  const { full: { w, h }, crop, strokes } = media;
  if (strokes.length) {
    const c = touchCtx.canvas, k = 768 / Math.max(w, h);
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    touchCtx.fillRect(0, 0, c.width, c.height);
    touchCtx.lineCap = touchCtx.lineJoin = 'round';
    for (const s of strokes) {
      touchCtx.strokeStyle = s.type === 'erase' ? '#f00' : '#0f0';
      touchCtx.lineWidth = s.size * 768;
      touchCtx.beginPath();
      s.points.forEach(([x, y], i) => touchCtx[i ? 'lineTo' : 'moveTo'](x * c.width, y * c.height));
      // Un simple clic pose un point.
      if (s.points.length === 1) touchCtx.lineTo(s.points[0][0] * c.width + 0.01, s.points[0][1] * c.height);
      touchCtx.stroke();
    }
    compositor.setTouch(c, crop ? [crop.x / w, crop.y / h, crop.w / w, crop.h / h] : [0, 0, 1, 1]);
  } else compositor.setTouch(null);
  $('touch-undo').disabled = $('touch-clear').disabled = !strokes.length;
}

function setBrush(type) {
  if (type && (exporting || !media)) return;
  if (type && cropping) applyCrop();
  if (type && picking) setPicking(false);
  brush = type;
  for (const name of ['erase', 'keep']) $(`brush-${name}`).setAttribute('aria-pressed', String(brush === name));
  scroller.classList.toggle('brushing', !!brush);
  $('brush-cursor').hidden = true;
  if (brush && view === 'original') { view = 'result'; setRadio('view', view); render(); }
}

const imagePoint = (e) => {
  const box = canvas.getBoundingClientRect(), { full, crop, width, height } = media;
  return [
    (((e.clientX - box.left) / box.width) * width + (crop?.x ?? 0)) / full.w,
    (((e.clientY - box.top) / box.height) * height + (crop?.y ?? 0)) / full.h,
  ];
};
const brushSize = () => +$('brush-size').value / 100;

canvas.addEventListener('pointerdown', (e) => {
  if (!brush || e.button || !media || exporting) return;
  e.preventDefault();
  const target = media, stroke = { type: brush, size: brushSize(), points: [imagePoint(e)] };
  media.strokes.push(stroke);
  canvas.setPointerCapture(e.pointerId);
  const draw = () => { paintTouch(); render(); };
  const move = (ev) => {
    if (media !== target) return;
    for (const p of ev.getCoalescedEvents?.() ?? [ev]) stroke.points.push(imagePoint(p));
    draw();
  };
  const stop = () => {
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('pointerup', stop);
    canvas.removeEventListener('pointercancel', stop);
  };
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
  draw();
});
// Cercle à la taille du pinceau.
canvas.addEventListener('pointermove', (e) => {
  if (!brush || !media) return;
  const box = canvas.getBoundingClientRect(), dot = $('brush-cursor');
  const d = brushSize() * Math.max(media.full.w, media.full.h) * (box.width / media.width);
  Object.assign(dot.style, { width: `${d}px`, height: `${d}px`, left: `${e.clientX - box.left}px`, top: `${e.clientY - box.top}px` });
  dot.hidden = false;
});
canvas.addEventListener('pointerleave', () => { $('brush-cursor').hidden = true; });
$('brush-erase').onclick = () => setBrush(brush === 'erase' ? null : 'erase');
$('brush-keep').onclick = () => setBrush(brush === 'keep' ? null : 'keep');
$('touch-undo').onclick = () => { media.strokes.pop(); paintTouch(); render(); };
$('touch-clear').onclick = () => { media.strokes = []; paintTouch(); render(); };

/* ---------- Pages ---------- */

function goTo(page) {
  if (page === 'export' && cropping) applyCrop();
  if (page === 'export') { setPicking(false); setBrush(null); }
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
  if (on) setBrush(null);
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
  refresh();
};
$('dropper').onclick = () => setPicking(!picking);
$('reset').onclick = () => {
  const { mode, model } = settings;
  Object.assign(settings, defaultsFor(media, model), { mode });
  syncControls();
  refresh();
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
  refresh();
};
panel.onsubmit = (e) => e.preventDefault();

/* ---------- Export ---------- */

function updateFormatNote() {
  const f = FORMATS[media.kind].find(([v]) => v === $('format').value);
  $('format-note').textContent = f[2];
}
/** Taille visée pour l'image exportée ; les vidéos déjà plus petites ne sont pas agrandies. */
function scaleOf(m) {
  const short = Math.min(m.width, m.height);
  return m.kind === 'video' && output.height && output.height < short ? output.height / short : 1;
}

$('format').onchange = () => { output[media.kind] = $('format').value; updateFormatNote(); syncPool(); };
$('scale').onchange = () => { output.height = +$('scale').value; syncSummary(); };

function syncSummary() {
  const k = scaleOf(media), even = (v) => (k < 1 ? Math.round((v * k) / 2) * 2 : v);
  const rows = [['Image', `${size(even(media.width), even(media.height))} px`]];
  let label = 'Télécharger l’image';
  if (media.video) {
    const length = media.cut.end - media.cut.start;
    rows.unshift(['Durée', seconds(length)]);
    rows.push(['Images', `${Math.round(length * media.fps)} à ${String(media.fps).replace('.', ',')} i/s`]);
    label = `Télécharger ${seconds(length)} de vidéo`;
  }
  $('export').textContent = pool.clips.length > 1 ? 'Télécharger ce fichier seulement' : label;
  $('summary').replaceChildren(...rows.flatMap((row) => row.map((text, i) => {
    const el = document.createElement(i ? 'dd' : 'dt');
    el.textContent = text;
    return el;
  })));
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** Écrit dans le dossier choisi, sans jamais remplacer un fichier déjà présent. */
async function writeTo(folder, blob, name) {
  const [, base, ext] = name.match(/^(.*)(\.[^.]+)$/);
  const taken = (n) => folder.getFileHandle(n).then(() => true, (e) => {
    if (e.name === 'NotFoundError') return false;
    if (e.name === 'TypeMismatchError') return true;
    throw e;
  });
  let free = name;
  for (let i = 2; await taken(free); i++) free = `${base}-${i}${ext}`;
  const handle = await folder.getFileHandle(free, { create: true });
  try {
    const out = await handle.createWritable();
    await out.write(blob);
    await out.close();
  } catch (e) {
    await folder.removeEntry(free).catch(() => {});
    throw e;
  }
}

async function makeImage(type, signal) {
  if (settings.mode !== 'chroma') {
    const { bitmap } = media, { model } = settings;
    if (matted?.bitmap !== bitmap || matted.model !== model) {
      matted = { bitmap, model, matte: await segmenter.run(bitmap, media.width, media.height, model, false) };
    }
    setStatus(null);
    signal.throwIfAborted();
    applyMatte(settings, bitmap, matted.matte);
  }
  compositor.setSource(media.bitmap, media.width, media.height);
  compositor.render(settings, 'result');
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, `image/${type}`, 0.92));
  if (!blob) throw new Error('L’image est trop grande pour être exportée par ce navigateur.');
  return { blob, ext: type };
}

async function makeVideo(type, signal, onProgress) {
  const { file, name, cut, crop } = media;
  const scale = scaleOf(media);
  const frozen = { ...settings, grow: settings.grow * scale, feather: settings.feather * scale };
  let previous = null;
  const renderFrame = async (frame) => {
    signal.throwIfAborted();
    if (frozen.mode !== 'chroma') {
      const first = !previous;
      previous = steady(await segmenter.run(frame, frame.width, frame.height, frozen.model, true), previous);
      if (first) setStatus(null); // le modèle est chargé
      applyMatte(frozen, frame, previous);
    }
    compositor.setSource(frame, frame.width, frame.height);
    compositor.render(frozen, 'result');
    return canvas;
  };
  const { exportWebM, exportPngSequence } = await import('./video.js');
  const options = { file, name, range: cut, scale, crop, renderFrame, onProgress, signal };
  if (type === 'webm') return { ...await exportWebM(options), ext: 'webm' };
  return { ...await exportPngSequence(options), ext: 'zip' };
}

function setExporting(on) {
  exporting = on ? new AbortController() : null;
  $('controls').disabled = on;
  $('export-controls').hidden = on;
  $('exporting').hidden = !on;
  for (const id of ['transport', 'timeline', 'change', 'crop-toggle', 'pool']) $(id).inert = on;
  if (on) { media.video?.pause(); setPicking(false); setBrush(null); }
  setStatus(null);
}

/** Exporte les clips l'un après l'autre. Un échec n'arrête pas les suivants. */
async function exportClips(clips, folder) {
  const shown = media.clip, many = clips.length > 1;
  setExporting(true);
  const { signal } = exporting;
  // Sans cela, la mise en veille de l'écran peut interrompre un long export.
  const awake = await navigator.wakeLock?.request('screen').catch(() => null);
  const failed = [], mute = [];
  for (const clip of pool.clips) pool.update(clip, { state: clips.includes(clip) ? 'wait' : null });
  try {
    for (const [i, clip] of clips.entries()) {
      if (signal.aborted) break;
      pool.update(clip, { state: 'run' });
      const started = performance.now();
      const progress = (p) => {
        $('export-bar').value = p;
        const elapsed = (performance.now() - started) / 1000;
        const left = p > 0.03 && elapsed > 3 ? (elapsed / p) * (1 - p) : null;
        $('export-text').textContent = (many ? `Fichier ${i + 1} sur ${clips.length}, ${clip.file.name} : ` : '')
          + `${Math.floor(p * 100)} %`
          + (left === null ? '' : left < 60 ? `, encore ${Math.ceil(left)} s` : `, encore ${Math.ceil(left / 60)} min`);
      };
      progress(0);
      try {
        if (media.clip !== clip) {
          const error = await openClip(clip, { quiet: true });
          if (error) throw new Error(error);
        }
        const type = output[clip.kind];
        const { blob, ext, lostAudio } = await (clip.kind === 'image' ? makeImage(type, signal) : makeVideo(type, signal, progress));
        const name = `${clip.name}-sans-fond.${ext}`;
        if (folder) await writeTo(folder, blob, name); else download(blob, name);
        if (lostAudio) mute.push(clip.file.name);
        pool.update(clip, { state: 'done' });
      } catch (e) {
        if (signal.aborted || e.name === 'AbortError') break;
        console.error(clip.file.name, e);
        failed.push(many ? `${clip.file.name} : ${e.message}` : e.message);
        pool.update(clip, { state: 'error', error: e.message });
      }
    }
  } finally {
    awake?.release().catch(() => {});
    for (const clip of clips) if (clip.state === 'wait' || clip.state === 'run') pool.update(clip, { state: null });
    setExporting(false);
    if (media.clip !== shown) await openClip(shown); else refresh();
  }
  if (signal.aborted) return;
  const notes = [];
  if (failed.length) notes.push(many ? `${failed.length} sur ${clips.length} en échec. ${failed.join(' ')}` : failed[0]);
  if (mute.length) notes.push(`Exporté sans le son, que ce navigateur ne sait pas convertir : ${mute.join(', ')}.`);
  showError(notes.join(' '));
}

$('export').onclick = () => {
  if (!media || exporting) return;
  showError(null);
  exportClips([media.clip]);
};
$('export-all').onclick = async () => {
  if (!media || exporting) return;
  showError(null);
  let folder = null;
  if ('showDirectoryPicker' in window) {
    try {
      folder = await showDirectoryPicker({ id: 'sansfond', mode: 'readwrite', startIn: 'downloads' });
    } catch (e) {
      if (e.name !== 'AbortError') showError(`Ce dossier n’est pas accessible. Choisissez-en un autre. Détail : ${e.message}`);
      return;
    }
  }
  if (!exporting) exportClips([...pool.clips], folder);
};
$('cancel').onclick = () => {
  exporting?.abort();
  // Un modèle en cours de chargement ou une photo en cours de calcul retarderait l'arrêt.
  if (!$('status').hidden || media.kind === 'image') segmenter.cancel();
};
addEventListener('beforeunload', (e) => { if (exporting) e.preventDefault(); });

/* ---------- Entrées de fichiers ---------- */

$('pick').onclick = $('change').onclick = () => $('file').click();
$('file').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter(isMedia);
  if (files.length) { e.preventDefault(); addFiles(files); }
});
let depth = 0;
const dragging = (on) => document.body.classList.toggle('dragging', on);
addEventListener('dragenter', (e) => { e.preventDefault(); depth++; dragging(true); });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; dragging(false); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); depth = 0; dragging(false); addFiles(e.dataTransfer.files); });

/* ---------- Démarrage ---------- */

(async () => {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  const half = adapter?.features.has('shader-f16');
  $('size-precise').textContent = `Modèle de ${half ? 123 : 192} Mo à charger une fois.`
    + (adapter ? '' : ' Très lent sur ce navigateur, sans accélération graphique.');
  $('size-live').textContent = 'Modèle de 0,5 Mo à charger une fois.';
  $('size-fast').textContent = `Modèle de ${adapter ? (half ? 13 : 26) : 7} Mo à charger une fois.`;
})();
