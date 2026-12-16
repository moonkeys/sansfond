import { Compositor } from './compositor.js';
import { detectScreen, plateMap, trustMap } from './screen.js';
import { Segmenter, longOf, steady } from './segmenter.js';
import { bestDistance, distanceBehind } from './depth.js';
import { Timeline, timecode } from './timeline.js';
import { CropBox } from './crop.js';
import { Pool } from './pool.js';
import { MatteCache } from './cache.js';
import { Stopwatch, about, estimate, learnPace, learnResult, learnTrial, paceOf, sampleRanges, weigh, weight } from './estimate.js';
import { kept, lengthOf, pieceAt, pieces, split, tidy, toggle } from './cut.js';
import { TouchLayer, needsTrack, trackStroke } from './touch.js';
import { Selector, drawObjects, followObject, proposals } from './select.js';
import { Store } from './store.js';
import { Zoom } from './zoom.js';

const $ = (id) => document.getElementById(id);
const main = $('main'), panel = $('panel'), canvas = $('canvas'), scroller = $('scroller');
const radios = (name) => [...document.querySelectorAll(`input[name="${name}"]`)];
/** Change le texte d'un bouton sans toucher à son icône. */
const label = (id, text) => { $(id).querySelector('span').textContent = text; };
const setRadio = (name, value) => radios(name).forEach((r) => { r.checked = r.value === value; });

const DEFAULTS = {
  key: [0, 177, 64], tolerance: 35, softness: 80, shade: 40, spill: 100,
  threshold: 50, hardness: 10, clean: true, grow: 0, feather: 0, detail: 100,
  distance: null, fade: 10, // distance : null tant qu'elle n'a pas été devinée sur l'image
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
  depth: [
    ['distance', 'Garder jusqu’à', 0, 100, 0.5, 'Vers la droite : garde des choses plus lointaines. À fond, seul le ciel disparaît'],
    ['fade', 'Fondu', 0, 100, 1, 'Efface progressivement ce qui approche de la limite, par exemple un sol continu'],
  ],
  edge: [
    ['detail', 'Finesse', 0, 100, 1, 'Retrouve les mèches de cheveux et le flou de mouvement'],
    ['grow', 'Épaisseur', -10, 10, 0.5, 'En pixels : négatif pour rétrécir, positif pour élargir'],
    ['feather', 'Adoucir', 0, 20, 0.5, 'En pixels'],
  ],
};
const defaultsFor = (model) => ({
  ...DEFAULTS, ...EDGES[model], model, key: detectedKey ?? DEFAULTS.key,
});
// Le petit modèle hésite davantage autour du sujet : un masque plus tranché évite le halo.
const EDGES = {
  live: { threshold: 58, hardness: 40 },
  fast: { threshold: DEFAULTS.threshold, hardness: DEFAULTS.hardness },
  precise: { threshold: DEFAULTS.threshold, hardness: DEFAULTS.hardness },
};
/** Modèle dont une méthode a besoin. */
const modelOf = (look) => (look.mode === 'depth' ? 'depth' : look.model);
const FORMATS = {
  image: [
    ['png', 'PNG transparent', 'Sans perte, lu partout.'],
    ['webp', 'WebP transparent', 'Plus léger, idéal pour un site web.'],
  ],
  video: [
    ['webm', 'WebM transparent', 'Pour le web et OBS : léger, avec le son. Safari n’affiche pas cette transparence.'],
    ['prores', 'ProRes 4444 (MOV)', 'Le meilleur choix pour le montage : DaVinci Resolve, Premiere, Final Cut, After Effects. Avec le son, qualité maximale, fichiers très lourds.'],
    ['png-seq', 'Séquence PNG (ZIP)', 'Une image par fichier, lisible partout. Sans le son, fichier volumineux.'],
  ],
};

const settings = { ...DEFAULTS, mode: 'chroma', model: 'fast' };
// Choix d'export, communs à tous les fichiers ; height : petit côté des vidéos, 0 = d'origine.
const output = { image: 'png', video: 'webm', height: 0 };
const segmenter = new Segmenter();
segmenter.onPace = learnPace;
let compositor = null;
// { clip, kind, file, name, full: { w, h }, crop: { x, y, w, h } | null, width, height (zone gardée),
//   bitmap? (recadré), whole? (bitmap entier), video?, url?, cut?, fps? }
let media = null;
let view = 'result';
let detectedKey = null;
let exporting = null;  // AbortController pendant un export
let picking = null;    // null | 'color' | 'distance'
let matted = null;     // { bitmap, model, matte } : dernier masque calculé pour une photo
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
    if (!media || exporting) return;
    // Pendant la lecture l'image est réduite, et les épaisseurs en pixels avec elle.
    const k = compositor.width / (cropping ? media.full.w : media.width);
    compositor.render({ ...settings, grow: settings.grow * k, feather: settings.feather * k }, picking || cropping ? 'original' : view);
    drawGhost();
  });
}

const zoom = new Zoom({
  screen: document.querySelector('.screen'), scroller, canvas,
  size: () => media && (cropping ? { width: media.full.w, height: media.full.h } : media),
  canPan: () => !brush && !picking && !selecting && !cropping,
  onChange: syncZoom,
});
function syncZoom() {
  $('zoom-one').textContent = `${zoom.percent} %`;
  $('zoom-fit').disabled = zoom.scale === null;
}
function layout() {
  if (!media) return;
  zoom.layout();
  syncZoom();
}
new ResizeObserver(layout).observe(document.querySelector('.screen'));
$('zoom-in').onclick = () => zoom.by(1.5);
$('zoom-out').onclick = () => zoom.by(1 / 1.5);
$('zoom-fit').onclick = () => zoom.reset();
$('zoom-one').onclick = () => zoom.one();

/** L'image courante, réduite à la zone gardée. */
function source(k = 1) {
  if (media.bitmap) return media.bitmap;
  if (!media.crop) return media.video;
  const { x, y, w, h } = media.crop, cw = Math.round(w * k), ch = Math.round(h * k);
  if (media.cropped?.width !== cw || media.cropped?.height !== ch) media.cropped = new OffscreenCanvas(cw, ch);
  media.cropped.getContext('2d').drawImage(media.video, x, y, w, h, 0, 0, cw, ch);
  return media.cropped;
}

/** Instant de l'image affichée : celui annoncé par le navigateur s'il est à jour, sinon la position de lecture. */
function frameTime() {
  const { currentTime: now } = media.video, { shown, fps } = media;
  return shown !== undefined && now >= shown - 0.002 && now < shown + 1 / fps ? shown : now;
}

/* ---------- Traitement IA ---------- */

let aiBusy = false, aiDirty = false;

const cache = new MatteCache();
let session = 0; // change à chaque fichier ouvert
const cacheTag = (model = modelOf(settings)) => [media.session, model, ...Object.values(media.crop ?? {})].join();

/** Zones où la couleur l'emporte sur l'IA, gardées avec le masque tant que la couleur ne change pas. */
function trustOf({ mode, key }, frame, w, h, matte, entry) {
  if (mode !== 'mix') return null;
  const k = key.join();
  if (entry?.trustKey === k) return entry.trust;
  const trust = trustMap(frame, w, h, key, matte);
  if (entry) Object.assign(entry, { trust, trustKey: k });
  return trust;
}

/** Donne au rendu l'image, et la couleur du fond vert en chaque endroit. */
function setFrame(look, frame, w, h, stage = compositor) {
  stage.setSource(frame, w, h);
  stage.setPlate(look.mode === 'ai' || look.mode === 'depth' ? null : plateMap(frame, w, h, look.key));
}

/** Donne le masque au rendu et, en mode combiné, repère où la couleur doit l'emporter. */
function applyMatte(look, frame, w, h, matte, entry, stage = compositor) {
  if (look.mode === 'depth' && look.distance === null) guessDistance(look, matte);
  if (stage === compositor) media.map = look.mode === 'depth' ? matte : null; // pour viser une distance dans l'image
  stage.setMatte(matte);
  stage.setTrust(trustOf(look, frame, w, h, matte, entry));
}

/** Première limite d'un fichier ; ce n'est pas un geste de l'utilisateur, donc rien à annuler. */
function guessDistance(look, matte) {
  look.distance = bestDistance(matte);
  if (look !== settings) return;
  if (media.mark?.look.mode === 'depth') media.mark = { ...media.mark, look: { ...media.mark.look, distance: look.distance } };
  syncControls();
  keep();
}

/** Masque d'une image : sujet repéré par l'IA, ou distance de chaque point. */
async function matteOf(frame, w, h, look, time = 0) {
  const target = media, model = modelOf(look), video = !!target.video;
  if (model !== 'depth') return segmenter.run(frame, w, h, model, video);
  const { full, crop } = target, rect = crop ? [crop.x / full.w, crop.y / full.h, crop.w / full.w, crop.h / full.h] : [0, 0, 1, 1];
  const { base, ...matte } = await segmenter.run(frame, w, h, model, video, { series: target.session, time, rect, base: target.base });
  if (base) target.base = base;
  return matte;
}

/** Conseil à donner quand un modèle ne se charge pas. */
const offline = (otherwise) => (navigator.onLine ? `Vérifiez votre connexion, ou ${otherwise}.` : `Vous êtes hors connexion et ce modèle n’a encore jamais été chargé : reconnectez-vous une fois, ou ${otherwise}.`);

function aiFailed(target, e) {
  console.error(e);
  setStatus(null);
  aiDirty = false;
  target.video?.pause();
  showError(`Le détourage automatique n’a pas fonctionné. ${offline('choisissez un autre modèle')} Détail : ${e.message}`);
}

/** Détoure l'image affichée, à l'arrêt ou pour une photo. */
async function refreshAI() {
  if (!media || settings.mode === 'chroma' || exporting || cropping) return;
  if (aiBusy) { aiDirty = true; return; }
  aiBusy = true;
  const target = media, { crop } = media, model = modelOf(settings);
  let frame = null;
  try {
    let matte, entry = null, time = 0;
    if (target.video) {
      cache.use(cacheTag());
      time = frameTime();
      entry = cache.get(time, time === target.shown ? undefined : 1 / target.fps);
      matte = entry?.matte;
    } else if (matted?.bitmap === target.bitmap && matted.model === model) ({ matte } = matted);
    if (!matte) setStatus('Détourage en cours…');
    // On fige l'image analysée pour que le masque tombe toujours sur la bonne image.
    frame = target.bitmap ?? await createImageBitmap(source());
    if (!matte) {
      const tag = cache.tag, exact = time === target.shown;
      matte = await matteOf(frame, frame.width, frame.height, settings, time);
      if (target.bitmap) matted = { bitmap: target.bitmap, model, matte };
      else if (exact && cache.tag === tag) entry = cache.set(time, matte, false);
    }
    if (media === target && settings.mode !== 'chroma' && modelOf(settings) === model && media.crop === crop && !exporting && !cropping && !(target.video && !target.video.paused)) {
      setFrame(settings, frame, frame.width, frame.height);
      applyMatte(settings, frame, frame.width, frame.height, matte, entry);
      if (target.video) touchAt(time);
      render();
    }
    if (media === target) { setStatus(null); showError(null); }
  } catch (e) {
    if (e.name === 'AbortError') aiDirty = true; // relance avec les nouveaux réglages, si l'IA est toujours choisie
    else if (media === target) aiFailed(target, e);
  } finally {
    if (frame && target.video) frame.close();
    aiBusy = false;
    const again = aiDirty || media !== target;
    aiDirty = false;
    if (again) refreshAI(); else { prepare(); syncEstimate(); }
  }
}

/* ---------- Lecture fluide ---------- */

/** Inutile de calculer plus de pixels que l'écran n'en montre. */
const previewScale = () => Math.min(1, (canvas.clientWidth * (devicePixelRatio || 1)) / media.width, (zoom.scale === null ? 1280 : 1920) / Math.max(media.width, media.height));

let flying = 0, order = 0, shownOrder = 0;

/** Affiche l'image en cours de lecture. Deux calculs d'avance au plus, pour ne jamais faire attendre l'IA. */
async function playFrame(time) {
  const target = media, { video } = media, k = previewScale(), turn = ++order;
  const w = Math.max(2, Math.round(media.width * k)), h = Math.max(2, Math.round(media.height * k));
  const show = (frame, matte, entry) => {
    shownOrder = turn;
    setFrame(settings, frame, w, h);
    if (matte) applyMatte(settings, frame, w, h, matte, entry);
    touchAt(time);
    render();
  };
  if (settings.mode === 'chroma') { show(source(k)); return; }
  cache.use(cacheTag());
  const hit = cache.get(time);
  if (hit) { show(source(k), hit.matte, hit); return; }
  if (flying > 1) return;
  flying++;
  const { tag } = cache;
  let frame = null;
  try {
    frame = await createImageBitmap(source(k), { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' });
    const matte = await matteOf(frame, w, h, settings, time);
    if (media !== target || cache.tag !== tag) return;
    const entry = cache.set(time, matte, false);
    setStatus(null);
    if (!video.paused && turn > shownOrder && settings.mode !== 'chroma' && !exporting && !cropping) show(frame, matte, entry);
  } catch (e) {
    if (e.name !== 'AbortError' && media === target) aiFailed(target, e);
  } finally {
    frame?.close();
    flying--;
  }
}

let preparing = null, prepareTimer = 0;

/** À l'arrêt, détoure d'avance le passage : la lecture devient fluide et l'export n'a plus à le refaire. */
function prepare() {
  clearTimeout(prepareTimer);
  preparing?.abort();
  preparing = null;
  // Le modèle le plus précis est trop lourd pour tourner sans qu'on le demande.
  if (!media?.video || !media.video.paused || exporting || cropping || trying || settings.mode === 'chroma' || modelOf(settings) === 'precise') return;
  prepareTimer = setTimeout(async () => {
    const { signal } = preparing = new AbortController();
    const target = media, look = { ...settings }, model = modelOf(look);
    const { file, crop, cut } = target, ranges = kept(cut);
    cache.use(cacheTag());
    const goal = [cache.tag, ranges, look.mode === 'mix' && look.key].join();
    if (target.prepared === goal) return;
    // D'abord ce qui suit la tête de lecture, puis le reste.
    const from = Math.min(Math.max(cut.start, target.video.currentTime), cut.end);
    const parts = [...ranges.map(([a, b]) => [Math.max(a, from), b]), ...ranges.map(([a, b]) => [a, Math.min(b, from)])];
    let drawn = 0;
    try {
      const { smallFrames } = await import('./video.js');
      for (const [a, b] of parts) {
        if (b - a < 0.002) continue;
        let previous = null;
        for await (const { canvas: frame, time } of smallFrames({ file, crop, start: a, end: b, long: longOf(model), signal })) {
          let entry = cache.get(time);
          if (!entry?.final) {
            const matte = steady(await matteOf(frame, frame.width, frame.height, look, time), previous);
            if (signal.aborted) return;
            entry = cache.set(time, matte, true);
          }
          trustOf(look, frame, frame.width, frame.height, entry.matte, entry);
          previous = entry.matte;
          if (performance.now() - drawn > 300) { drawn = performance.now(); timeline.setCache(cache.times); syncEstimate(); }
          if (cache.full) return;
        }
        if (signal.aborted) return;
      }
      target.prepared = goal;
    } catch (e) {
      // Sans ce calcul d'avance, tout marche encore, simplement moins vite.
      if (!signal.aborted && e.name !== 'AbortError') console.warn('Calcul d’avance impossible', e);
    } finally {
      if (media === target) timeline.setCache(cache.times);
    }
  }, 600);
}

/** À appeler dès que l'image source ou la méthode change. */
function refresh() {
  if (!media || exporting) return;
  prepare();
  if (cropping) {
    setStatus(null);
    compositor.setSource(media.whole ?? media.video, media.full.w, media.full.h);
    render();
    return;
  }
  if (media.video && !media.video.paused) return; // la lecture s'en charge
  if (settings.mode !== 'chroma') { refreshAI(); return; }
  setStatus(null);
  timeline.setCache([]);
  setFrame(settings, source(), media.width, media.height);
  if (media.video) touchAt(frameTime());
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
      video.onerror = async () => {
        const gone = await file.slice(0, 1).arrayBuffer().then(() => null, (e) => e);
        reject(new Error(gone ? explain(gone) : 'Ce navigateur ne sait pas lire cette vidéo. Convertissez-la en MP4 H.264.'));
      };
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
  return { kind: 'video', video, url, cut: { start: 0, end: video.duration, marks: [] }, width: video.videoWidth, height: video.videoHeight };
}

const isVideo = (file) => file.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name);
const isMedia = (file) => isVideo(file) || file.type.startsWith('image/') || /\.(jpe?g|png|webp|avif|gif|bmp)$/i.test(file.name);

const pool = new Pool($('pool'), { onSelect: (clip) => { if (clip !== media?.clip) openClip(clip); }, onRemove: removeClip });

/** Prépare le rendu au premier fichier. Renvoie un message si le navigateur ne le permet pas. */
function startCompositor() {
  try {
    compositor ??= new Compositor(canvas);
    compositor.onRestore = () => { if (media) { paintTouch(); refresh(); } };
    return null;
  } catch (e) {
    console.error(e);
    return 'Votre navigateur ne propose pas WebGL 2, nécessaire au détourage. Essayez une version récente de Chrome, Edge ou Firefox.';
  }
}

/** Ajoute des fichiers à la liste et ouvre le premier lisible. handles : liens vers les originaux, dans le même ordre. */
async function addFiles(files, handles = []) {
  const links = new Map([...files].map((file, i) => [file, handles[i] ?? null]));
  files = [...files];
  if (!files.length || exporting) return;
  const complain = (text) => {
    if (media) showError(text);
    else document.querySelector('.drop .hint').textContent = text;
  };
  const refused = startCompositor();
  if (refused) { complain(refused); return; }
  const good = files.filter(isMedia);
  if (!good.length) { complain('Aucune photo ou vidéo dans cette sélection. Pour un dossier, ouvrez-le et choisissez les fichiers.'); return; }

  const added = good.map((file) => Object.assign(pool.add(file, isVideo(file) ? 'video' : 'image'), { id: crypto.randomUUID(), handle: links.get(file) }));
  syncPool();
  readPosters(added);
  const failed = [];
  for (const clip of added) {
    const error = await openClip(clip);
    if (!error) { goTo('cut'); break; }
    if (error === 'replaced') break; // un autre fichier a été choisi entre-temps
    failed.push(`${clip.file.name} : ${error}`);
    forget(clip);
  }
  syncPool();
  for (const clip of added) if (pool.has(clip)) keep(clip);
  if (failed.length) complain(failed.join(' '));
}

function removeClip(clip) {
  if (exporting || pool.clips.length < 2) return;
  const i = pool.clips.indexOf(clip);
  forget(clip);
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
        const { canvas: shot, ...info } = await readPoster(clip.file, 80), { duration } = info;
        if (shot) pool.setThumb(clip, shot);
        const screen = shot && detectScreen(shot, shot.width, shot.height);
        clip.info = { ...info, mode: !screen ? 'ai' : screen.partial ? 'mix' : 'chroma' };
        syncEstimate();
        pool.update(clip, { detail: seconds(duration) });
      }
    }).catch((e) => console.warn('Vignette illisible', clip.file.name, e));
  }
}

/* ---------- Sauvegarde automatique ---------- */

const store = new Store((state, detail) => {
  $('saved').dataset.state = state;
  $('saved').textContent = { saving: 'Enregistrement…', saved: 'Enregistré', failed: `Travail non enregistré. ${detail ?? ''}` }[state];
  $('saved').title = state === 'saved' ? 'Vous retrouverez votre travail en rouvrant cette page, sur ce navigateur.' : '';
});

/** Enregistre un fichier, ses réglages, ses coupes et ses retouches. */
function keep(clip = media?.clip) {
  if (!clip) return;
  store.save(clip, () => {
    if (clip === media?.clip) stash();
    return { saved: clip.saved, order: pool.clips.indexOf(clip) };
  });
  keepMeta();
}
const keepMeta = () => store.saveMeta({ output: { ...output }, current: media?.clip.id }).catch((e) => console.warn('Sauvegarde impossible', e));
function forget(clip) { pool.remove(clip); store.remove(clip.id).catch((e) => console.warn('Sauvegarde impossible', e)); }

/** Au démarrage : rouvre le travail précédent, ou propose de le faire si le navigateur doit d'abord demander l'accès. */
async function resume() {
  if (!(await store.open())) return;
  const { clips, meta } = await store.load();
  if (!clips.length || pool.clips.length) return;
  const open = async (ask) => {
    $('resume').hidden = true;
    const refused = startCompositor();
    if (refused) { document.querySelector('.drop .hint').textContent = refused; return; }
    const missing = [], added = [];
    for (const record of clips) {
      try {
        const file = await store.file(record, ask);
        added.push(Object.assign(pool.add(file, record.kind), { id: record.id, handle: record.handle, copied: !record.handle, saved: record.saved }));
      } catch (e) {
        console.warn('Fichier introuvable', record.name, e);
        missing.push(record);
      }
    }
    Object.assign(output, meta.output);
    readPosters(added);
    const first = added.find((c) => c.id === meta.current) ?? added[0];
    for (const clip of new Set([first, ...added])) if (clip && !(await openClip(clip))) { goTo('cut'); break; }
    syncPool();
    if (!missing.length) return;
    const text = `${missing.map((r) => r.name).join(', ')} : fichier introuvable ou accès refusé. ${missing.length > 1 ? 'Ils ont peut-être été déplacés, renommés ou supprimés' : 'Il a peut-être été déplacé, renommé ou supprimé'}.`;
    if (media) { showError(text); return; }
    document.querySelector('.drop .hint').textContent = text;
    $('resume').hidden = false;
  };
  if ((await Promise.all(clips.map((r) => store.reachable(r)))).every(Boolean)) { await open(false); return; }
  const when = new Date(meta.date ?? Date.now()).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
  $('resume-text').textContent = `Votre travail du ${when} est gardé : ${clips.length > 1 ? `${clips[0].name} et ${plural(clips.length - 1, 'autre')}` : clips[0].name}. Le navigateur va vous demander l’accès aux fichiers.`;
  $('resume').hidden = false;
  $('resume-go').onclick = () => open(true);
  $('resume-drop').onclick = async () => { $('resume').hidden = true; await store.clear(); };
}
addEventListener('visibilitychange', () => { if (document.hidden) store.flush(); });
addEventListener('pagehide', () => store.flush());

$('close-all').onclick = () => $('closing').showModal();
$('closing-no').onclick = () => $('closing').close();
$('closing-yes').onclick = async () => { await store.clear().catch(() => {}); location.reload(); };

/** Met de côté les réglages du fichier affiché, pour les retrouver en y revenant. */
function stash() {
  if (!media) return;
  const { clip, cut, crop, ratio, fps, strokes, base } = media;
  clip.saved = { look: { ...settings }, cut, crop, ratio, fps, strokes, base };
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
  const { look, crop = null, ratio, fps = 25, cut = next.cut, strokes = [], base } = clip.saved ?? {};
  const full = { w: next.width, h: next.height };
  media = { ...next, session: ++session, clip, file: clip.file, name: clip.name, full, crop, ratio, fps, cut, strokes, base, bitmap };
  $('filename').textContent = clip.file.name || 'Image collée';

  const screen = detectScreen(next.whole ?? media.video, full.w, full.h);
  detectedKey = screen?.key ?? null;
  media.width = crop?.w ?? full.w;
  media.height = crop?.h ?? full.h;
  const model = look?.model ?? (media.kind === 'video' ? 'live' : navigator.gpu ? 'precise' : 'fast');
  const mode = look?.mode ?? (!screen ? 'ai' : screen.partial ? 'mix' : 'chroma');
  // Inutile de finir de charger un modèle dont le nouveau fichier ne se servira pas.
  if (aiBusy && !quiet && (mode === 'chroma' || modelOf({ mode, model }) !== modelOf(settings))) segmenter.cancel();
  Object.assign(settings, defaultsFor(model), { mode }, look);
  $('detected').textContent = (screen
    ? `Fond ${screen.name} reconnu.${screen.partial ? ' Il ne remplit pas l’image : l’IA enlève ce qui dépasse autour.' : ''}`
    : 'Pas de fond vert reconnu : le sujet est repéré automatiquement. Pour garder aussi le décor au premier plan, choisissez « Distance ».')
    + (media.reduced ? ` Image réduite à ${full.w} × ${full.h} px pour tenir en mémoire.` : '');

  $('format').replaceChildren(...FORMATS[media.kind].map(([v, label]) => new Option(label, v)));
  $('format').value = output[media.kind];
  $('scale-row').hidden = media.kind !== 'video';
  main.dataset.kind = media.kind;
  updateFormatNote();
  $('transport').hidden = $('timeline').hidden = media.kind !== 'video';
  if (!media.video) reading?.abort();
  $('change').hidden = $('close-all').hidden = false;
  main.dataset.state = 'ready';
  pool.setCurrent(clip);
  dropTools();
  paintTouch();
  view = 'result';
  setRadio('view', view);
  zoom.scale = null;
  compositor.setMatte(null);
  compositor.setSource(source(), media.width, media.height);
  syncControls();
  syncSize();
  syncPool();
  if (media.video) bindVideo(media.video, quiet);
  media.mark = snapshot();
  syncHistory();
  stopTracking();
  if (quiet) return null;
  trackAll();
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
  label('export-all', `Exporter les ${clips.length} fichiers`);
  const groups = ['video', 'image'].map((kind) => {
    const n = clips.filter((c) => c.kind === kind).length;
    const format = FORMATS[kind].find(([v]) => v === output[kind])[1];
    return n && `${plural(n, kind === 'video' ? 'vidéo' : 'photo')} en ${format}`;
  }).filter(Boolean);
  $('batch-note').textContent = `${groups.join(', ')}. ` + ('showDirectoryPicker' in window
    ? 'Le navigateur vous demande d’abord un dossier : créez-en un, par exemple dans Téléchargements.'
    : 'Votre navigateur peut vous demander d’autoriser plusieurs téléchargements.');
  if (media) {
    const others = clips.filter((c) => c !== media.clip && c.kind === media.kind).length;
    $('share').hidden = !others;
    label('apply-all', media.kind === 'video' ? 'Appliquer à toutes les vidéos' : 'Appliquer à toutes les photos');
    $('apply-note').textContent = 'Copie la méthode et les réglages, pas le passage ni le recadrage.';
    syncSummary();
  }
}

$('apply-all').onclick = () => {
  const others = pool.clips.filter((c) => c !== media.clip && c.kind === media.kind);
  for (const c of others) { c.saved = { ...c.saved, look: { ...settings } }; keep(c); }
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

/** Déplace une coupe et montre l'image correspondante. edge : 'start', 'end' ou numéro de repère. */
function moveEdge(edge, t) {
  if (exporting) return;
  media.video.pause();
  if (edge !== 'start' && edge !== 'end') {
    const { fps, cut } = media, i = +edge, gap = 2 / fps, list = pieces(cut);
    t = Math.round(Math.min(list[i + 1].end - gap, Math.max(list[i].start + gap, t)) * fps) / fps;
    media.cut = { ...cut, marks: cut.marks.map((m, k) => (k === i ? { ...m, t } : m)) };
    syncCut();
    // On montre la dernière image gardée avant la coupe, ou la première après.
    seek(list[i].off ? t + 0.5 / fps : t - 0.5 / fps);
    return;
  }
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
  syncPiece(t);
}

/** Le bouton vise le bout où se trouve la tête de lecture. */
function syncPiece(t = media.video.currentTime) {
  const { cut } = media, i = pieceAt(cut, t), list = pieces(cut);
  $('piece-off').hidden = list.length < 2;
  $('piece-off').disabled = i < 0;
  label('piece-off', list[i]?.off ? 'Remettre ce bout' : 'Retirer ce bout');
  $('piece-off').querySelector('use').setAttribute('href', list[i]?.off ? '#i-rotate-ccw' : '#i-trash-2');
}

function setPieces(cut) {
  if (cut === media.cut) return;
  media.cut = cut;
  syncCut();
}
function splitHere() {
  const { fps, video } = media;
  setPieces(split(media.cut, Math.floor(video.currentTime * fps + 0.01) / fps, 2 / fps));
}
function togglePiece() { setPieces(toggle(media.cut, pieceAt(media.cut, media.video.currentTime))); }

/** Change le passage à garder ; les valeurs absentes ne bougent pas. */
function setCut({ start = media.cut.start, end = media.cut.end }, moved) {
  const { video: { duration }, fps } = media;
  const gap = Math.min(2 / fps, duration), snap = (t) => Math.round(t * fps) / fps;
  start = Math.max(0, snap(start));
  end = duration - end < 0.5 / fps ? duration : snap(end);
  if (moved === 'start') start = Math.max(0, Math.min(start, end - gap));
  else end = Math.min(duration, Math.max(end, start + gap));
  media.cut = tidy({ start, end, marks: media.cut.marks }, gap);
  syncCut();
}

function syncCut() {
  const { cut, video: { duration }, fps } = media, { start, end, marks = [] } = cut, ranges = kept(cut);
  timeline.update({ start, end, marks });
  const whole = start === 0 && end === duration && !marks.length;
  $('cut-text').textContent = ranges.length > 1 ? `${ranges.length} passages gardés, mis bout à bout`
    : whole ? 'Faites glisser les bords du clip pour choisir le passage' : `${timecode(start, fps)} à ${timecode(end, fps)}`;
  $('cut-all').hidden = whole;
  $('total').textContent = timecode(lengthOf(cut), fps);
  syncPiece();
  syncSummary();
}

function bindVideo(video, quiet) {
  const current = media;
  const onFrame = (_, info) => {
    if (media !== current) return;
    const { start, end } = media.cut, before = media.shown, hole = pieces(media.cut).find((p) => p.off && video.currentTime >= p.start - 0.02 && video.currentTime < p.end - 0.02);
    media.shown = info?.mediaTime ?? video.currentTime;
    if (exporting || cropping) { /* rien à montrer */ } else if (!video.paused) {
      updateTime();
      if (!video.seeking && end < video.duration && video.currentTime >= end - 0.02) video.currentTime = start;
      else if (!video.seeking && hole) video.currentTime = hole.end;
      else playFrame(media.shown);
    } else if (media.shown !== before) refresh();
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
$('tl-in').onclick = () => timeline.setZoom(timeline.zoom * 1.6);
$('tl-out').onclick = () => timeline.setZoom(timeline.zoom / 1.6);
$('cut-all').onclick = () => setPieces({ start: 0, end: media.video.duration, marks: [] });
$('split').onclick = splitHere;
$('piece-off').onclick = togglePiece;
$('sound').onclick = toggleSound;
function toggleSound() {
  const v = media?.video;
  if (!v) return;
  v.muted = !v.muted;
  $('sound').setAttribute('aria-pressed', String(!v.muted));
}

const SHORTCUTS = {
  c: () => $('crop-toggle').click(), x: () => $('select-erase').click(), v: () => $('select-keep').click(), e: () => $('brush-erase').click(), g: () => $('brush-keep').click(),
  a: () => { view = view === 'original' ? 'result' : 'original'; setRadio('view', view); render(); },
  '+': () => zoom.by(1.25), '=': () => zoom.by(1.25), '-': () => zoom.by(1 / 1.25),
  '?': () => $('keys').showModal(),
};
const VIDEO_SHORTCUTS = {
  ' ': togglePlay, s: splitHere, Delete: togglePiece, Backspace: togglePiece, i: startHere, o: endHere, m: toggleSound, ArrowLeft: () => step(-1), ArrowRight: () => step(1), Home: goStart, End: goEnd,
};

addEventListener('keydown', (e) => {
  if (!media || exporting || document.querySelector('dialog[open]')) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const typing = e.target.closest('input[type="number"], select');
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y')) {
    if (typing?.matches('input')) return; // le champ a son propre historique
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redo(); else undo();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (cropping && (e.key === 'Enter' || e.key === 'Escape')) {
    if (e.target.closest('button, select')) return;
    e.preventDefault();
    if (e.key === 'Enter') applyCrop(); else cancelCrop();
    return;
  }
  if (e.key === 'Escape' && (picking || brush || selecting)) { dropTools(); return; }
  if (typing) return;
  // Par position : sur un clavier AZERTY, ces chiffres demandent Maj.
  const digit = { Digit0: () => zoom.reset(), Numpad0: () => zoom.reset(), Digit1: () => zoom.one(), Numpad1: () => zoom.one() }[e.code];
  const act = SHORTCUTS[key] ?? digit ?? (media.video && !cropping ? VIDEO_SHORTCUTS[key] : null);
  // Un champ ou un bouton atteint au clavier garde ses propres touches.
  if (!act || (/^( |Arrow|Home|End)/.test(key) && e.target.closest('input, button, summary'))) return;
  e.preventDefault();
  act();
});
// Après un clic à la souris, on rend le clavier à la timeline.
addEventListener('click', (e) => {
  if (e.detail > 0) e.target.closest('button, summary, input[type="radio"], input[type="range"], input[type="checkbox"]')?.blur();
});

/* ---------- Historique ---------- */

/** Tout ce que Ctrl+Z sait rétablir. Les listes et objets ne sont jamais modifiés sur place. */
const snapshot = () => ({ look: { ...settings }, cut: media.cut, crop: media.crop, ratio: media.ratio, strokes: [...media.strokes] });
const same = (a, b) => JSON.stringify([a.look, a.cut, a.crop]) === JSON.stringify([b.look, b.cut, b.crop])
  && a.strokes.length === b.strokes.length && a.strokes.every((s, i) => s === b.strokes[i]);

function syncHistory() {
  const { past = [], future = [] } = media.clip;
  $('undo').disabled = !past.length;
  $('redo').disabled = !future.length;
}

/** Note une étape si quelque chose a changé depuis la précédente. */
function commit() {
  if (!media?.mark || exporting || cropping || drawing) return;
  const now = snapshot();
  if (same(now, media.mark)) return;
  const { clip } = media;
  clip.past = [...(clip.past ?? []).slice(-99), media.mark];
  clip.future = [];
  media.mark = now;
  syncHistory();
  trackAll();
  keep();
}
// Chaque geste terminé peut avoir changé quelque chose : clic, relâchement, champ validé, touche.
for (const type of ['click', 'change', 'pointerup', 'pointercancel', 'dblclick', 'keyup']) {
  addEventListener(type, (e) => { if (type !== 'keyup' || !e.target.matches?.('input[type="number"]')) setTimeout(commit, 0); });
}

async function restore(state) {
  const target = media, { crop } = media;
  const redoAI = settings.mode !== state.look.mode || settings.model !== state.look.model;
  media.mark = state;
  Object.assign(settings, state.look);
  if (redoAI && aiBusy) segmenter.cancel();
  Object.assign(media, { strokes: [...state.strokes], ratio: state.ratio, cut: state.cut });
  showError(null);
  if (redoAI) compositor.setMatte(null);
  syncControls();
  syncHistory();
  if (media.video) syncCut();
  if (JSON.stringify(crop) !== JSON.stringify(state.crop)) await setCrop(state.crop);
  if (media !== target) return;
  paintTouch();
  refresh();
  render();
  trackAll();
  keep();
}

function travel(from, to) {
  if (!media || exporting || drawing) return;
  if (cropping) { cancelCrop(); return; }
  commit();
  const { clip, mark } = media, steps = clip[from] ?? [];
  if (!steps.length) return;
  clip[from] = steps.slice(0, -1);
  clip[to] = [...(clip[to] ?? []), mark];
  restore(steps.at(-1));
}
const undo = () => travel('past', 'future'), redo = () => travel('future', 'past');
$('undo').onclick = undo;
$('redo').onclick = redo;
$('help').onclick = () => $('keys').showModal();
$('keys').onclick = (e) => { if (e.target === $('keys')) $('keys').close(); };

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
  label('crop-open', media.crop ? 'Modifier le recadrage' : 'Recadrer l’image');
  $('crop-clear').hidden = !media.crop;
  layout();
  syncSummary();
}

function openCrop() {
  if (!media || exporting) return;
  goTo('cut');
  media.video?.pause();
  dropTools();
  cropping = true;
  zoom.scale = null;
  $('crop-toggle').setAttribute('aria-pressed', 'true');
  label('crop-toggle', 'Appliquer');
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
  label('crop-toggle', 'Recadrer');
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
  commit();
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

// Traits { type, size, points, follow, time, track } en coordonnées de l'image entière (0 à 1) :
// ils survivent au recadrage et à la réduction.
let brush = null; // null | 'erase' | 'keep'
let drawing = null; // trait en cours
const touches = new TouchLayer();

const isObject = (s) => s.kind === 'object';

function paintTouch(time = media.video ? frameTime() : 0, stage = compositor) {
  const { full: { w, h }, crop, strokes } = media, drawn = strokes.filter((s) => !isObject(s));
  const part = crop ? [crop.x / w, crop.y / h, crop.w / w, crop.h / h] : [0, 0, 1, 1];
  stage.setTouch(drawn.length ? touches.draw(drawn, w, h, time) : null, part);
  stage.setObjects(drawObjects(strokes.filter(isObject), time));
  $('touch-undo').disabled = $('touch-clear').disabled = !strokes.length;
}

/** Met à jour les retouches qui bougent ; les autres sont déjà en place. */
function touchAt(time, stage) { if (media.strokes.some((s) => s.track || s.partial)) paintTouch(time, stage); }

let tracking = null; // { target, stroke, part, stop, done }

/** Secondes de suivi qu'un export devrait encore attendre. */
const trackKind = (stroke) => (isObject(stroke) ? 'suivi-objet' : 'suivi-trait');
function trackLeft() {
  const { cut, strokes } = media;
  return strokes.filter((s) => needsTrack(s, cut)).reduce((sum, s) => sum
    + (cut.end - cut.start) * paceOf(trackKind(s), isObject(s) ? 5 : 1) * (1 - (tracking?.stroke === s ? tracking.part : 0)), 0);
}
function stopTracking() { tracking?.stop.abort(); tracking = null; $('track-note').textContent = ''; }

/** Suit, l'un après l'autre, les traits qui ne couvrent pas encore tout le passage. */
function trackAll() {
  if (!media?.video) return Promise.resolve();
  if (tracking) {
    const { target, stroke, done } = tracking;
    if (target === media && (!stroke || media.strokes.includes(stroke))) return done;
    stopTracking();
  }
  const target = media, waiting = () => target.strokes.find((s) => needsTrack(s, target.cut));
  if (!waiting()) return Promise.resolve();
  const job = tracking = { target, stroke: null, stop: new AbortController() }, { signal } = job.stop;
  job.done = (async () => {
    for (let stroke; !signal.aborted && (stroke = waiting());) {
      job.stroke = stroke;
      job.part = 0;
      const began = performance.now(), anew = !stroke.track;
      try {
        const onProgress = (p) => {
          if (signal.aborted) return;
          job.part = p;
          const text = `Suivi du mouvement : ${Math.round(p * 100)} %`;
          $('track-note').textContent = text;
          if (main.dataset.page === 'export') syncEstimate();
          if (exporting) setStatus(text, p);
        };
        const { file, cut } = target;
        stroke.track = await (isObject(stroke)
          ? followObject({ selector, file, object: stroke, cut, signal, onProgress, onUpdate: (track) => { stroke.partial = track; } })
          : trackStroke({ file, stroke, cut, signal, key: stroke.key, onProgress })) ?? stroke.track;
        delete stroke.partial;
        if (!stroke.track) stroke.failed = true;
        else if (anew) learnPace(trackKind(stroke), (performance.now() - began) / 1000 / (cut.end - cut.start));
      } catch (e) {
        // Ce qui est déjà suivi servira de point de départ la prochaine fois.
        if (stroke.partial) { stroke.track = stroke.partial; delete stroke.partial; }
        if (signal.aborted) return;
        console.warn('Suivi impossible', e);
        stroke.failed = true;
      }
      if (media === target && !exporting && !signal.aborted) { paintTouch(); render(); }
    }
    if (job.stroke) keep(target.clip);
    if (tracking === job) {
      tracking = null;
      $('track-note').textContent = target.strokes.some((s) => s.failed) ? 'Une retouche n’a pas pu être suivie : elle reste fixe.' : '';
      if (media === target) syncEstimate();
    }
  })();
  return job.done;
}

function setBrush(type) {
  if (type && (exporting || !media)) return;
  if (type && cropping) applyCrop();
  if (type) { setPicking(null); setSelecting(null); }
  brush = type;
  for (const name of ['erase', 'keep']) $(`brush-${name}`).setAttribute('aria-pressed', String(brush === name));
  scroller.classList.toggle('brushing', !!brush);
  $('brush-cursor').hidden = true;
  if (brush && view === 'original') { view = 'result'; setRadio('view', view); }
  render();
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
  if (media.video) {
    media.video.pause();
    Object.assign(stroke, { follow: $('follow').checked, time: frameTime(), key: settings.mode === 'ai' ? detectedKey : settings.key });
  }
  drawing = stroke;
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
    drawing = null;
  };
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
  draw();
});
// Cercle à la taille du pinceau.
canvas.addEventListener('pointermove', moveCursor);
function moveCursor(e) {
  if (!brush || !media) return;
  const box = canvas.getBoundingClientRect(), dot = $('brush-cursor');
  const d = brushSize() * Math.max(media.full.w, media.full.h) * (box.width / media.width);
  Object.assign(dot.style, { width: `${d}px`, height: `${d}px`, left: `${e.clientX - box.left}px`, top: `${e.clientY - box.top}px` });
  dot.hidden = false;
}
canvas.addEventListener('pointerleave', () => { $('brush-cursor').hidden = true; });
$('brush-erase').onclick = () => setBrush(brush === 'erase' ? null : 'erase');
$('brush-keep').onclick = () => setBrush(brush === 'keep' ? null : 'keep');
$('touch-undo').onclick = () => { media.strokes = media.strokes.slice(0, -1); paintTouch(); render(); };
$('touch-clear').onclick = () => { media.strokes = []; paintTouch(); render(); };
// Maj + molette : taille du pinceau.
document.querySelector('.screen').addEventListener('wheel', (e) => {
  if (!brush || !e.shiftKey) return;
  e.preventDefault();
  $('brush-size').value = brushSize() * 100 * ((e.deltaY || e.deltaX) < 0 ? 1.12 : 1 / 1.12);
  moveCursor(e);
}, { passive: false });

/* ---------- Choix d'un objet au clic ---------- */

const selector = new Selector();
selector.onProgress = segmenter.onProgress;
let selecting = null; // null | 'erase' | 'keep'
let choice = null;    // { object, list, level } : dernier objet choisi, encore modifiable

function setSelecting(type) {
  if (type && (exporting || !media)) return;
  if (type && cropping) applyCrop();
  if (type) { setPicking(null); setBrush(null); media.video?.pause(); }
  selecting = type;
  for (const name of ['erase', 'keep']) $(`select-${name}`).setAttribute('aria-pressed', String(selecting === name));
  scroller.classList.toggle('selecting', !!selecting);
  if (selecting && view === 'original') { view = 'result'; setRadio('view', view); }
  if (!selecting) setChoice(null);
  render();
}
$('select-erase').onclick = () => setSelecting(selecting === 'erase' ? null : 'erase');
$('select-keep').onclick = () => setSelecting(selecting === 'keep' ? null : 'keep');

function dropTools() { setPicking(null); setBrush(null); setSelecting(null); }

function setChoice(next) {
  choice = next;
  $('select-less').hidden = $('select-more').hidden = !next;
  if (!next) return;
  $('select-less').disabled = next.level === 0;
  $('select-more').disabled = next.level === next.list.length - 1;
}

/** Met un objet dans les retouches, à la place de sa version précédente s'il y en a une. */
function putObject(object, list, level) {
  media.strokes = [...media.strokes.filter((s) => s !== choice?.object), object];
  setChoice({ object, list, level });
  paintTouch();
  render();
  flash(object);
  commit();
}

/** Montre un instant ce qui vient d'être choisi : sans cela, garder un objet déjà visible ne se verrait pas. */
function flash({ mask, type }) {
  const el = $('flash'), { full: { w, h }, crop } = media, whole = new OffscreenCanvas(256, 256), ctx = whole.getContext('2d');
  const image = ctx.createImageData(256, 256), px = new Uint32Array(image.data.buffer);
  for (let i = 0; i < mask.length; i++) if (mask[i] > 0) px[i] = type === 'erase' ? 0xff4040ff : 0xff60e040;
  ctx.putImageData(image, 0, 0);
  const out = el.getContext('2d'), k = 256;
  out.clearRect(0, 0, k, k);
  const c = crop ?? { x: 0, y: 0, w, h };
  out.drawImage(whole, (c.x / w) * k, (c.y / h) * k, (c.w / w) * k, (c.h / h) * k, 0, 0, k, k);
  el.hidden = true;
  void el.offsetWidth; // relance l'animation
  el.hidden = false;
}
$('flash').onanimationend = () => { $('flash').hidden = true; };

async function selectAt(e) {
  const target = media, type = selecting, time = media.video ? frameTime() : 0, [x, y] = imagePoint(e);
  media.video?.pause();
  // Maj ou Alt : on précise l'objet précédent, s'il a été choisi sur cette même image.
  const base = (e.shiftKey || e.altKey) && choice?.object.time === time ? choice.object : null;
  if (!base) setChoice(null);
  const points = [...base?.points ?? [], [x, y, e.altKey ? 0 : 1]];
  setStatus('Recherche de l’objet…');
  try {
    stopTracking(); // il reprendra ensuite : le clic passe avant
    const { list, best } = proposals(await selector.ask(media.whole ?? media.video, points, `${media.session} ${time}`));
    if (media !== target || selecting !== type) return;
    showError(list.length ? null : 'Aucun objet net à cet endroit. Cliquez plutôt au milieu de l’objet.');
    if (!list.length) return;
    const { full } = media;
    putObject({ kind: 'object', type: base?.type ?? type, points, mask: list[best].data, aspect: full.w / full.h, time, follow: !!media.video }, list, best);
  } catch (error) {
    if (error.name === 'AbortError' || media !== target) return;
    console.error(error);
    showError(`Le choix au clic n’a pas fonctionné. ${offline('utilisez le pinceau')} Détail : ${error.message}`);
  } finally {
    // Le détourage de l'image peut encore être en cours derrière.
    if (media === target) { setStatus(aiBusy ? 'Détourage en cours…' : null); trackAll(); }
  }
}

/** Passe à la proposition voisine : une partie de l'objet, ou un ensemble plus large. */
function resizeChoice(by) {
  const { object, list, level } = choice, next = list[level + by];
  if (next) putObject({ ...object, mask: next.data, track: undefined, partial: undefined, failed: undefined }, list, level + by);
}
$('select-less').onclick = () => resizeChoice(-1);
$('select-more').onclick = () => resizeChoice(1);

/** Original en transparence sous le résultat, pour viser ce qui a disparu. */
function drawGhost() {
  const el = $('ghost'), on = (selecting === 'keep' || brush === 'keep') && view === 'result' && !cropping && !(media.video && !media.video.paused);
  el.hidden = !on;
  if (!on) return;
  const k = Math.min(1, 1280 / Math.max(media.width, media.height));
  el.width = Math.round(media.width * k);
  el.height = Math.round(media.height * k);
  el.getContext('2d').drawImage(source(), 0, 0, el.width, el.height);
}

/* ---------- Pages ---------- */

function goTo(page) {
  if (page === 'export' && cropping) applyCrop();
  if (page === 'export') dropTools();
  main.dataset.page = page;
  for (const b of document.querySelectorAll('[data-go]')) {
    if (b.dataset.go === page) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  if (page === 'export') readSpare().then(syncEstimate); else planTrial();
}
document.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => goTo(b.dataset.go); });

/* ---------- Réglages ---------- */

const hex = (rgb) => '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

for (const [group, list] of Object.entries(SLIDERS)) {
  const host = document.querySelector(`[data-sliders="${group}"]`);
  for (const [name, text, min, max, step, hint] of list) {
    const row = document.createElement('div');
    row.title = `${hint}. Double-clic sur le nom pour rétablir.`;
    const limits = `min="${min}" max="${max}" step="${step}"`;
    row.innerHTML = `<label for="s-${name}">${text}</label><input id="s-${name}" type="range" name="${name}" ${limits}>`
      + `<input type="number" aria-label="${text}, valeur" ${limits}>`;
    const [range, number] = row.querySelectorAll('input');
    const set = (v) => { settings[name] = v; range.value = v; render(); };
    range.oninput = () => { set(+range.value); number.value = range.value; };
    number.oninput = () => { if (number.value !== '' && number.checkValidity()) set(+number.value); };
    number.onblur = () => row.sync();
    row.sync = () => { range.value = number.value = settings[name]; };
    row.querySelector('label').ondblclick = () => { set(defaultsFor(settings.model)[name]); row.sync(); if (settings[name] === null) refresh(); };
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
  if (on) { setBrush(null); setSelecting(null); }
  picking = on;
  $('dropper').setAttribute('aria-pressed', String(on === 'color'));
  label('dropper', on === 'color' ? 'Cliquez sur le fond…' : 'Prélever dans l’image');
  $('aim').setAttribute('aria-pressed', String(on === 'distance'));
  label('aim', on === 'distance' ? 'Cliquez dans l’image…' : 'Viser dans l’image');
  scroller.classList.toggle('picking', !!on);
  render();
}

radios('mode').forEach((r) => { r.onchange = () => {
  // Une carte de distance n'est pas un masque de sujet, ni l'inverse : en attendant la bonne, on montre l'original.
  if ((settings.mode === 'depth') !== (r.value === 'depth')) compositor.setMatte(null);
  settings.mode = r.value; if (aiBusy) segmenter.cancel(); setPicking(null); showError(null); syncControls(); refresh();
}; });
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
$('dropper').onclick = () => setPicking(picking === 'color' ? null : 'color');
$('aim').onclick = () => setPicking(picking === 'distance' ? null : 'distance');
$('reset').onclick = () => {
  const { mode, model } = settings;
  Object.assign(settings, defaultsFor(model), { mode });
  syncControls();
  refresh();
};

canvas.onclick = (e) => {
  if (selecting && media && !exporting) { selectAt(e); return; }
  if (!picking || !media || cropping) return;
  const box = canvas.getBoundingClientRect();
  const x = ((e.clientX - box.left) / box.width) * media.width;
  const y = ((e.clientY - box.top) / box.height) * media.height;
  if (picking === 'distance') {
    if (aiBusy || !media.map) return; // la carte de cette image arrive, le message d'attente le dit
    settings.distance = distanceBehind(media.map, x / media.width, y / media.height);
    syncControls();
    setPicking(null);
    return;
  }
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
  setPicking(null);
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

$('format').onchange = () => { output[media.kind] = $('format').value; updateFormatNote(); syncPool(); keepMeta(); };
$('scale').onchange = () => { output.height = +$('scale').value; syncSummary(); keepMeta(); };

/* Estimation : un essai sur quelques images du fichier affiché, dans un rendu à part pour ne pas toucher à l'aperçu. */

let trial = null;      // { key, result, failed } : dernier essai du fichier affiché
let trying = null;     // essai en cours
let trialTimer = 0, trialStage = null;

const outSize = (m, k = scaleOf(m)) => [m.width, m.height].map((v) => (k < 1 ? Math.round((v * k) / 2) * 2 : v));
/** Poids du son par seconde : 128 kbit/s en WebM, non compressé en ProRes, aucun dans un ZIP d'images. */
const soundRate = (type, on) => (!on ? 0 : type === 'webm' ? 16e3 : type === 'prores' ? 192e3 : 0);

/** De quoi reconnaître un essai encore valable : tout ce qui change le temps ou le poids. */
const trialKey = () => [media.session, output[media.kind], scaleOf(media), JSON.stringify([settings, media.crop, media.kind === 'video' && kept(media.cut)]), media.strokes.length, matted?.bitmap === media.bitmap && matted?.model, media.base?.top].join();

function planOf(clip) {
  const shown = clip === media?.clip, type = output[clip.kind];
  if (clip.kind === 'image') return shown ? { type, image: true } : null;
  const { look, crop, cut, fps } = shown ? { look: settings, ...media } : clip.saved ?? {}, { info } = clip;
  if (!info) return null;
  const frame = { kind: 'video', width: crop?.w ?? info.width, height: crop?.h ?? info.height }, [w, h] = outSize(frame);
  const length = cut ? lengthOf(cut) : info.duration, frames = Math.max(1, Math.round(length * (fps ?? info.fps)));
  const ready = shown && cache.tag === cacheTag() ? Math.min(frames, cache.times.filter((t) => kept(cut).some(([a, b]) => t >= a - 0.02 && t < b)).length) : 0;
  return { type, mode: look?.mode ?? info.mode, model: modelOf({ mode: look?.mode, model: look?.model ?? 'live' }), pixels: w * h, frames, length, ready, sound: soundRate(type, info.sound) };
}
/** Ce qui rend l'essai d'un fichier encore valable quand on passe à un autre. */
const measureOf = ({ type, mode, pixels }) => [type, mode, pixels].join();
function estimateOf(clip) {
  const plan = planOf(clip);
  if (!plan) return null;
  if (clip !== media?.clip) return estimate(plan, clip.measure?.of === measureOf(plan) ? clip.measure.result : null);
  if (trial?.key !== trialKey()) return null; // l'essai du fichier affiché arrive, inutile d'annoncer un chiffre de moindre qualité
  if (plan.image) return trial.result;
  const own = estimate(plan, trial.result);
  return own && { ...own, seconds: own.seconds + trackLeft() };
}

/** Relance l'essai si quelque chose a changé ; seulement sur la page Exporter, pour ne pas ralentir le montage. */
function planTrial() {
  clearTimeout(trialTimer);
  if (!media || exporting || main.dataset.page !== 'export') { trying?.abort(); return; }
  const key = trialKey();
  if (trial?.key === key || trying?.key === key) return;
  trying?.abort();
  trialTimer = setTimeout(() => runTrial(key), 400);
}

async function runTrial(key) {
  const job = trying = Object.assign(new AbortController(), { key }), target = media;
  preparing?.abort(); // deux calculs à la fois fausseraient la mesure
  let result = null;
  try {
    result = await (media.kind === 'image' ? tryImage(job.signal) : tryVideo(job.signal));
  } catch (e) {
    if (!job.signal.aborted) console.warn('Estimation impossible', e);
  } finally {
    if (trying === job) trying = null;
  }
  if (media !== target || exporting) return;
  if (!job.signal.aborted) trial = { key, result, failed: !result };
  if (result && media.video) media.clip.measure = { of: measureOf(planOf(media.clip)), result };
  if (!trying) prepare();
  syncEstimate();
}

/** Une photo se compte exactement : on l'exporte pour de bon. */
async function tryImage(signal) {
  if (settings.mode !== 'chroma' && (matted?.bitmap !== media.bitmap || matted.model !== modelOf(settings))) return null;
  const [w, h] = [media.width, media.height], stage = await trialCanvas();
  if (settings.mode !== 'chroma') applyMatte(settings, media.bitmap, w, h, matted.matte, undefined, stage);
  else { stage.setMatte(null); stage.setTrust(null); }
  paintTouch(0, stage);
  setFrame(settings, media.bitmap, w, h, stage);
  stage.render(settings, 'result');
  const blob = await new Promise((resolve) => stage.canvas.toBlob(resolve, `image/${output.image}`, 0.92));
  signal.throwIfAborted();
  return blob && { bytes: blob.size };
}

async function trialCanvas() {
  if (trialStage?.lost) trialStage = null;
  return trialStage ??= new Compositor(document.createElement('canvas'));
}

async function tryVideo(signal) {
  const { file, name, cut, crop, fps } = media, type = output.video, scale = scaleOf(media), look = { ...settings, grow: settings.grow * scale, feather: settings.feather * scale };
  const ranges = sampleRanges(kept(cut), fps), stage = await trialCanvas(), watch = new Stopwatch();
  const { exportWebM, exportPngSequence, exportProRes } = await import('./video.js');
  const same = cache.tag === cacheTag(), known = new Map(); // à défaut de tous les masques, un par bout suffit pour juger du poids
  let frames = 0;
  stage.setMatte(null);
  stage.setTrust(null);
  if (look.mode !== 'chroma') {
    for (const [a] of ranges) {
      const entry = same ? cache.get(a + 0.5 / fps, 1 / fps) : null;
      if (entry) { known.set(a, entry.matte); continue; }
      const { smallFrames } = await import('./video.js');
      for await (const { canvas: frame, time } of smallFrames({ file, crop, start: a, end: a + 0.5 / fps, long: longOf(modelOf(look)), signal })) {
        known.set(a, await matteOf(frame, frame.width, frame.height, look, time));
        // Au premier calcul, le chargement du modèle fausse la durée : on recommence.
        if (known.size === 1) await matteOf(frame, frame.width, frame.height, look, time);
        break;
      }
      setStatus(null);
      signal.throwIfAborted();
    }
  }
  paintTouch(cut.start, stage);
  const renderFrame = async (frame, time) => {
    signal.throwIfAborted();
    watch.tick(time, 1 / fps);
    frames++;
    if (look.mode !== 'chroma') {
      const [start] = ranges.findLast(([a]) => time >= a - 0.5 / fps) ?? ranges[0];
      applyMatte(look, frame, frame.width, frame.height, (same && cache.get(time, 0.5 / fps)?.matte) ?? known.get(start) ?? known.values().next().value, undefined, stage);
    }
    touchAt(time, stage);
    setFrame(look, frame, frame.width, frame.height, stage);
    stage.render(look, 'result');
    return stage.canvas;
  };
  const options = { file, name, ranges, scale, crop, renderFrame, onProgress: () => {}, signal };
  const { blob, release } = await (type === 'webm' ? exportWebM(options) : type === 'prores'
    ? exportProRes({ ...options, readPixels: (buffer) => stage.read(buffer) }) : exportPngSequence(options));
  try {
    const result = { seconds: watch.stop(), ...await weigh(blob, type, frames, ranges) };
    if (type === 'prores' && media.clip.info?.sound) result.bytes = Math.max(0, result.bytes - 192e3 / fps); // le son est compté à part
    learnTrial({ type, mode: look.mode, pixels: stage.width * stage.height }, result);
    return result;
  } finally {
    release?.();
  }
}

let spare = Infinity; // place que le navigateur peut encore utiliser
const readSpare = async () => {
  const { quota = Infinity, usage = 0 } = await navigator.storage?.estimate?.().catch(() => ({})) ?? {};
  spare = quota - usage;
};

/** Temps et poids annoncés, pour ce fichier et pour le lot. */
function syncEstimate() {
  if (!media) return;
  planTrial();
  const own = estimateOf(media.clip), busy = trial?.key !== trialKey();
  const row = (id, text) => { if (!$(id)) return; $(id).textContent = text; $(id).previousElementSibling.hidden = $(id).hidden = !text; };
  row('est-time', own ? `environ ${about(own.seconds)}` : busy ? 'calcul…' : '');
  row('est-weight', own ? `${media.video ? 'environ ' : ''}${weight(own.bytes)}` : busy ? 'calcul…' : '');
  const { clips } = pool, all = clips.map((c) => (c === media.clip ? own : c.kind === 'video' ? estimateOf(c) : null)).filter((e) => e?.seconds);
  const videos = clips.filter((c) => c.kind === 'video').length, known = clips.length > 1 && videos && all.length === videos;
  const sum = (name) => all.reduce((n, e) => n + e[name], 0);
  $('batch-total').hidden = !known;
  if (known) $('batch-total').textContent = `${videos === clips.length ? 'En tout' : videos > 1 ? 'Pour les vidéos' : 'Pour la vidéo'} : environ ${about(sum('seconds'))} et ${weight(sum('bytes'))}.${all.every((e) => e.tried) ? '' : ' Ouvrez chaque fichier sur cette page pour un chiffre plus précis.'}`;
  const need = Math.max(own?.bytes ?? 0, ...all.map((e) => e.bytes));
  $('low-space').hidden = need < spare;
  if (need >= spare) $('low-space').textContent = `Le navigateur ne dispose que de ${weight(Math.max(0, spare))} sur ce disque : libérez de la place, raccourcissez le passage ou réduisez la définition.`;
}

function syncSummary() {
  const rows = [['Image', `${size(...outSize(media))} px`]];
  let action = 'Télécharger l’image';
  if (media.video) {
    const length = lengthOf(media.cut);
    rows.unshift(['Durée', seconds(length)]);
    rows.push(['Images', `${Math.round(length * media.fps)} à ${String(media.fps).replace('.', ',')} i/s`]);
    action = `Télécharger ${seconds(length)} de vidéo`;
    rows.push(['Temps', '', 'est-time']);
  }
  rows.push(['Poids', '', 'est-weight']);
  label('export', pool.clips.length > 1 ? 'Télécharger ce fichier seulement' : action);
  $('summary').replaceChildren(...rows.flatMap(([name, text, id]) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = text;
    if (id) dd.id = id;
    return [dt, dd];
  }));
  syncEstimate();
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
    const { bitmap } = media, model = modelOf(settings);
    if (matted?.bitmap !== bitmap || matted.model !== model) {
      matted = { bitmap, model, matte: await matteOf(bitmap, media.width, media.height, settings) };
    }
    setStatus(null);
    signal.throwIfAborted();
    applyMatte(settings, bitmap, media.width, media.height, matted.matte);
  }
  setFrame(settings, media.bitmap, media.width, media.height);
  compositor.render(settings, 'result');
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, `image/${type}`, 0.92));
  if (!blob) throw new Error('L’image est trop grande pour être exportée par ce navigateur.');
  return { blob, ext: type };
}

async function makeVideo(type, signal, onProgress, safe) {
  const { file, name, cut, crop } = media;
  const scale = scaleOf(media);
  const frozen = { ...settings, grow: settings.grow * scale, feather: settings.feather * scale };
  if (media.strokes.some((s) => needsTrack(s, cut))) {
    setStatus('Suivi des retouches…');
    const stop = () => stopTracking();
    signal.addEventListener('abort', stop, { once: true });
    await trackAll();
    signal.removeEventListener('abort', stop);
    signal.throwIfAborted();
    setStatus(null);
  }
  paintTouch(cut.start);
  const ready = cache.tag === cacheTag(), { fps } = media;
  let previous = null;
  const renderFrame = async (frame, time) => {
    signal.throwIfAborted();
    if (frozen.mode !== 'chroma') {
      const first = !previous, known = ready ? cache.get(time, 0.5 / fps) : null, entry = known?.final ? known : null;
      previous = entry?.matte ?? steady(await matteOf(frame, frame.width, frame.height, frozen, time), previous);
      if (first) setStatus(null); // le modèle est chargé
      applyMatte(frozen, frame, frame.width, frame.height, previous, entry);
    }
    touchAt(time);
    setFrame(frozen, frame, frame.width, frame.height);
    compositor.render(frozen, 'result');
    if (compositor.lost) throw new Error('La carte graphique a été réinitialisée pendant l’export');
    return canvas;
  };
  const { exportWebM, exportPngSequence, exportProRes } = await import('./video.js');
  const options = { file, name, ranges: kept(cut), scale, crop, safe, renderFrame, onProgress, signal };
  if (type === 'webm') return { ...await exportWebM(options), ext: 'webm' };
  if (type === 'prores') return { ...await exportProRes({ ...options, readPixels: (buffer) => compositor.read(buffer) }), ext: 'mov' };
  return { ...await exportPngSequence(options), ext: 'zip' };
}

function setExporting(on) {
  exporting = on ? new AbortController() : null;
  $('controls').disabled = on;
  $('export-controls').hidden = on;
  $('exporting').hidden = !on;
  for (const id of ['transport', 'timeline', 'change', 'crop-toggle', 'pool']) $(id).inert = on;
  if (on) { media.video?.pause(); dropTools(); prepare(); planTrial(); }
  setStatus(null);
}

/** Traduit une erreur technique en cause et en solution, sans perdre le détail. */
function explain(e) {
  if (e.name === 'UserError') return e.message;
  const text = {
    NotReadableError: 'Le fichier d’origine n’est plus lisible. S’il vient de OneDrive, d’un téléphone ou d’une clé USB, copiez-le d’abord sur l’ordinateur.',
    NotFoundError: 'Le fichier d’origine a été déplacé, renommé ou supprimé. Ajoutez-le de nouveau.',
    QuotaExceededError: 'Il n’y a plus assez de place sur le disque. Libérez de l’espace, raccourcissez le passage ou réduisez la définition.',
    RangeError: 'La mémoire est insuffisante. Raccourcissez le passage ou réduisez la définition.',
    EncodingError: 'Le navigateur n’a pas réussi à décoder ou encoder cette vidéo. Essayez un autre format d’export, ou réduisez la définition.',
    OperationError: 'Le navigateur n’a pas réussi à décoder ou encoder cette vidéo. Essayez un autre format d’export, ou réduisez la définition.',
  }[e.name];
  const broken = /decod/i.test(e.message) && 'Cette vidéo semble abîmée, ou dans un format mal pris en charge. Convertissez-la en MP4 H.264, ou coupez le passage avant l’endroit qui pose problème.';
  return `${broken || text || 'Erreur inattendue.'} Détail : ${e.message || e.name}`;
}

/** Bilan du dernier export ; il reste affiché jusqu'au suivant. */
function showReport({ title = '', items = [], retry = null } = {}) {
  $('report').hidden = !title;
  $('report-title').textContent = title;
  $('report').querySelector('ul').replaceChildren(...items.map(([name, text]) => {
    const li = document.createElement('li'), b = document.createElement('b');
    b.textContent = name;
    li.append(b, ` ${text}`);
    return li;
  }));
  $('retry').hidden = !retry;
  $('retry').onclick = retry;
  if (title) $('report').scrollIntoView({ block: 'nearest' });
}

/** Exporte les clips l'un après l'autre. Un échec n'arrête pas les suivants. */
async function exportClips(clips, folder) {
  const shown = media.clip, many = clips.length > 1;
  commit();
  showReport();
  setExporting(true);
  const { signal } = exporting;
  // Sans cela, la mise en veille de l'écran peut interrompre un long export.
  const awake = await navigator.wakeLock?.request('screen').catch(() => null);
  const failed = [], notes = [];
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
        const type = output[clip.kind], guess = estimateOf(clip);
        let result = null;
        for (let safe = false; !result; safe = true) {
          try {
            if (media.clip !== clip || safe) {
              const error = await openClip(clip, { quiet: true });
              if (error) throw Object.assign(new Error(error), { name: 'UserError' });
            }
            result = await (clip.kind === 'image' ? makeImage(type, signal) : makeVideo(type, signal, progress, safe));
          } catch (e) {
            // Décodeurs, encodeurs et cartes graphiques ont des ratés passagers : on retente une fois, en mode prudent.
            if (signal.aborted || safe || e.name === 'UserError') throw e;
            console.warn('Nouvel essai', clip.file.name, e);
            progress(0);
            for (let wait = 0; compositor.lost && wait < 50; wait++) await new Promise((resolve) => { setTimeout(resolve, 100); });
          }
        }
        if (clip.kind === 'video' && !media.strokes.length) learnResult(type, guess, (performance.now() - started) / 1000);
        const { blob, ext, lostAudio, release } = result, name = `${clip.name}-sans-fond.${ext}`;
        if (folder) {
          try {
            await writeTo(folder, blob, name);
            release?.();
          } catch (e) {
            // Dossier protégé, synchronisé ou débranché : le travail n'est pas perdu.
            console.warn('Écriture impossible', name, e);
            download(blob, name);
            notes.push([clip.file.name, `Le dossier choisi a refusé ce fichier, il est dans vos Téléchargements. Détail : ${e.message}`]);
          }
        } else download(blob, name);
        if (lostAudio) notes.push([clip.file.name, 'Le son est absent ou incomplet : ce navigateur n’a pas réussi à le convertir.']);
        pool.update(clip, { state: 'done' });
      } catch (e) {
        if (signal.aborted) break;
        console.error(clip.file.name, e);
        const error = explain(e);
        failed.push({ clip, error });
        pool.update(clip, { state: 'error', error });
      }
    }
  } finally {
    awake?.release().catch(() => {});
    for (const clip of clips) if (clip.state === 'wait' || clip.state === 'run') pool.update(clip, { state: null });
    setExporting(false);
    if (media.clip !== shown) await openClip(shown); else refresh();
    readSpare().then(syncEstimate);
  }
  if (signal.aborted) return;
  const done = clips.length - failed.length;
  if (failed.length || notes.length) {
    showReport({
      title: !failed.length ? 'Export terminé, avec une remarque' : many ? `${plural(done, 'fichier')} sur ${clips.length} exporté${done > 1 ? 's' : ''}, ${failed.length} en échec` : 'L’export a échoué',
      items: [...failed.map(({ clip, error }) => [clip.file.name, error]), ...notes],
      retry: failed.length ? () => { const again = failed.map((f) => f.clip).filter((c) => pool.has(c)); if (again.length && !exporting) exportClips(again, folder); } : null,
    });
  }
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

$('pick').onclick = $('change').onclick = async () => {
  if (!('showOpenFilePicker' in window)) { $('file').click(); return; }
  // Ce sélecteur garde un lien vers les originaux : la sauvegarde n'a pas besoin de les recopier.
  try {
    const handles = await showOpenFilePicker({ id: 'sansfond-medias', multiple: true, types: [{
      description: 'Photos et vidéos',
      accept: { 'image/*': ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp'], 'video/*': ['.mp4', '.m4v', '.mov', '.webm', '.mkv'] },
    }] });
    addFiles(await Promise.all(handles.map((h) => h.getFile())), handles);
  } catch (e) {
    if (e.name !== 'AbortError') $('file').click();
  }
};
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
addEventListener('drop', (e) => { e.preventDefault(); depth = 0; dragging(false); dropFiles(e.dataTransfer); });
async function dropFiles(data) {
  // À lire tout de suite : ces objets ne valent que pendant l'évènement.
  const files = [...data.files], links = [...data.items].filter((i) => i.kind === 'file').map((i) => i.getAsFileSystemHandle?.().catch(() => null));
  const handles = await Promise.all(links);
  addFiles(files, files.map((f, i) => (handles[i]?.kind === 'file' && handles[i].name === f.name ? handles[i] : null)));
}

/* ---------- Démarrage ---------- */

/** Efface les gros exports temporaires des visites précédentes, si aucun autre onglet ne s'en sert. */
async function clearScratch() {
  const lock = 'sansfond-exports';
  await navigator.locks.request(lock, { ifAvailable: true }, async (free) => {
    if (free) await (await navigator.storage.getDirectory()).removeEntry('exports', { recursive: true });
  }).catch(() => {});
  navigator.locks.request(lock, { mode: 'shared' }, () => new Promise(() => {}));
}
if (navigator.locks && navigator.storage?.getDirectory) clearScratch();
resume().catch((e) => console.warn('Reprise impossible', e));
navigator.serviceWorker?.register('sw.js').catch((e) => console.warn('Hors ligne indisponible', e));

// Chrome et Edge proposent d'installer le site comme un logiciel.
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  $('install').hidden = false;
  $('install').onclick = () => { $('install').hidden = true; e.prompt(); };
});

(async () => {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  const half = adapter?.features.has('shader-f16');
  $('size-precise').textContent = `Modèle de ${half ? 123 : 192} Mo à charger une fois.`
    + (adapter ? '' : ' Très lent sur ce navigateur, sans accélération graphique.');
  $('size-select').textContent = `Modèle de ${half ? 30 : 41} Mo à charger une fois.`;
  $('size-depth').textContent = `Modèle de ${adapter ? (half ? 50 : 99) : 27} Mo à charger une fois.`;
  $('size-live').textContent = 'Modèle de 0,5 Mo à charger une fois.';
  $('size-fast').textContent = `Modèle de ${adapter ? (half ? 13 : 26) : 7} Mo à charger une fois.`;
})();
