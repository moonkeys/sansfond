import { Compositor, detectScreen } from './compositor.js';
import { Segmenter, steady } from './segmenter.js';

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
    ['spill', 'Retirer les reflets du fond', 0, 100, 1, 'Enlève la teinte verte sur le sujet'],
  ],
  ai: [
    ['threshold', 'Seuil', 0, 100, 1, 'Plus haut : garde moins de choses'],
    ['hardness', 'Netteté du masque', 0, 100, 1, 'Plus haut : bords plus francs'],
  ],
  edge: [
    ['grow', 'Rétrécir ou élargir', -10, 10, 0.5, 'En pixels'],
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
let media = null;      // { kind, file, name, width, height, bitmap?, video?, url? }
let view = 'result';
let detectedKey = null;
let exporting = null;  // AbortController pendant un export
let picking = false;
let realSize = false;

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
    if (media && !exporting) compositor.render(settings, picking ? 'original' : view);
  });
}

function layout() {
  if (!media) return;
  const dpr = devicePixelRatio || 1;
  let k = 1 / dpr;
  if (!realSize) {
    const box = scroller.parentElement.getBoundingClientRect();
    const used = [...scroller.parentElement.children]
      .filter((el) => el.matches('.bar, .transport:not([hidden])'))
      .reduce((t, el) => t + el.offsetHeight, 0);
    k = Math.min((box.width - 32) / media.width, (box.height - used - 16) / media.height, 1);
  }
  canvas.style.width = `${Math.max(1, media.width * k)}px`;
  canvas.style.height = `${Math.max(1, media.height * k)}px`;
  scroller.classList.toggle('real', realSize);
}
new ResizeObserver(layout).observe(scroller.parentElement);

/* ---------- Traitement IA ---------- */

let aiBusy = false, aiDirty = false;

async function refreshAI() {
  if (!media || settings.mode !== 'ai' || exporting) return;
  if (aiBusy) { aiDirty = true; return; }
  aiBusy = true;
  const target = media, model = settings.model;
  let frame = null;
  try {
    const playing = target.video && !target.video.paused;
    if (!playing) setStatus('Détourage en cours…');
    // On fige l'image analysée pour que le masque tombe toujours sur la bonne image.
    frame = target.bitmap ?? await createImageBitmap(target.video);
    const matte = await segmenter.run(frame, target.width, target.height, model, !!target.video);
    if (media === target && settings.mode === 'ai' && settings.model === model && !exporting) {
      compositor.setSource(frame, target.width, target.height);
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
    if (frame && frame !== target.bitmap) frame.close();
    aiBusy = false;
    const again = aiDirty || media !== target;
    aiDirty = false;
    if (again || (media?.video && !media.video.paused)) refreshAI();
  }
}

/** À appeler dès que l'image source ou la méthode change. */
function refresh() {
  if (!media || exporting) return;
  if (settings.mode === 'ai') { refreshAI(); return; }
  setStatus(null);
  compositor.setSource(media.bitmap ?? media.video, media.width, media.height);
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
  return { kind: 'image', bitmap, width: bitmap.width, height: bitmap.height, reduced: k < 1 };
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
  media = { ...next, file, name: (file.name || 'image').replace(/\.[^.]+$/, '') || 'image' };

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
  $('scale').hidden = media.kind !== 'video';
  const short = Math.min(media.width, media.height);
  $('scale').replaceChildren(
    new Option(`Définition d’origine (${media.width} × ${media.height})`, 1),
    ...[1080, 720, 480].filter((s) => s < short).map((s) => new Option(`${s}p, plus léger`, s / short)),
  );
  main.dataset.kind = media.kind;
  updateFormatNote();
  $('transport').hidden = media.kind !== 'video';
  if (media.kind === 'image') $('export').textContent = 'Télécharger';
  $('change').hidden = false;
  main.dataset.state = 'ready';
  setPicking(false);
  view = 'result';
  setRadio('view', view);
  realSize = false;
  $('zoom').setAttribute('aria-pressed', 'false');
  compositor.setMatte(null);
  compositor.setSource(media.bitmap ?? media.video, media.width, media.height);
  syncControls();
  layout();
  if (media.video) bindVideo(media.video);
  refresh();
  // Pendant le premier calcul IA, on montre l'original plutôt qu'une zone vide.
  if (settings.mode === 'ai') render();
}

/* ---------- Vidéo : lecture ---------- */

const clock = (t) => {
  const tenths = Math.round(t * 10);
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')},${tenths % 10}`;
};
const seconds = (t) => (t < 60 ? `${t.toFixed(1).replace('.', ',')} s` : clock(t));
const MIN_CUT = 0.1;

function updateTime() {
  const v = media?.video;
  if (!v) return;
  $('seek').value = v.currentTime;
  $('time').textContent = `${clock(v.currentTime)} / ${clock(v.duration)}`;
}

/** Change le passage à garder ; les valeurs absentes ne bougent pas. */
function setCut({ start = media.cut.start, end = media.cut.end }, moved) {
  const { duration } = media.video;
  const gap = Math.min(MIN_CUT, duration);
  if (moved === 'start') start = Math.min(start, end - gap);
  else end = Math.max(end, start + gap);
  start = Math.max(0, start);
  end = Math.min(duration, end);
  // Les curseurs avancent par centièmes : les extrémités doivent rester exactes.
  if (duration - end < 0.02) end = duration;
  media.cut = { start, end: Math.max(end, Math.min(duration, start + gap)) };
  syncCut();
}

function syncCut() {
  const { cut: { start, end }, video: { duration } } = media;
  for (const id of ['seek', 'cut-start', 'cut-end']) $(id).max = duration;
  $('cut-start').value = start;
  $('cut-end').value = end;
  $('cut').style.setProperty('--from', start / duration);
  $('cut').style.setProperty('--to', end / duration);
  const whole = start === 0 && end === duration;
  $('cut-text').textContent = whole ? 'Choisissez le passage à garder' : `De ${clock(start)} à ${clock(end)}`;
  $('cut-all').hidden = whole;
  $('export').textContent = `Télécharger ${seconds(end - start)} de vidéo`;
}

function bindVideo(video) {
  const onFrame = () => {
    if (media?.video !== video) return;
    updateTime();
    const { start, end } = media.cut;
    if (!video.paused && !video.seeking && end < video.duration && video.currentTime >= end - 0.02) video.currentTime = start;
    else if (!video.paused && settings.mode === 'chroma') refresh();
    schedule();
  };
  const schedule = () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(onFrame) : requestAnimationFrame(onFrame));
  schedule();
  video.onseeked = () => { if (media?.video === video) { updateTime(); refresh(); } };
  video.onplay = () => { $('play').textContent = 'Pause'; refresh(); };
  video.onpause = () => { $('play').textContent = 'Lire'; if (media?.video === video) refresh(); };
  $('play').textContent = 'Lire';
  $('sound').setAttribute('aria-pressed', 'false');
  syncCut();
  updateTime();
}

$('play').onclick = () => {
  const v = media?.video;
  if (!v || exporting) return;
  if (!v.paused) { v.pause(); return; }
  if (v.currentTime < media.cut.start - 0.05 || v.currentTime >= media.cut.end - 0.05) v.currentTime = media.cut.start;
  v.play().catch((e) => showError(e.message));
};
$('seek').oninput = (e) => { media.video.currentTime = +e.target.value; };
for (const edge of ['start', 'end']) {
  // Faire glisser une borne montre l'image correspondante.
  $(`cut-${edge}`).oninput = (e) => {
    media.video.pause();
    setCut({ [edge]: +e.target.value }, edge);
    media.video.currentTime = edge === 'end' ? Math.max(0, media.cut.end - 0.04) : media.cut.start;
  };
  $(`${edge}-here`).onclick = () => setCut({ [edge]: media.video.currentTime }, edge);
}
$('cut-all').onclick = () => setCut({ start: 0, end: media.video.duration });
$('sound').onclick = () => {
  const v = media?.video;
  if (!v) return;
  v.muted = !v.muted;
  $('sound').setAttribute('aria-pressed', String(!v.muted));
};

/* ---------- Réglages ---------- */

const hex = (rgb) => '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const format = (v) => String(v).replace('.', ',').replace('-', '−');

for (const [group, list] of Object.entries(SLIDERS)) {
  const host = document.querySelector(`[data-sliders="${group}"]`);
  for (const [name, label, min, max, step, hint] of list) {
    const row = document.createElement('label');
    row.title = hint;
    row.innerHTML = `<span>${label}</span><output></output><input type="range" name="${name}" min="${min}" max="${max}" step="${step}">`;
    const input = row.querySelector('input'), out = row.querySelector('output');
    input.oninput = () => { settings[name] = +input.value; out.textContent = format(input.value); render(); };
    input.sync = () => { input.value = settings[name]; out.textContent = format(settings[name]); };
    host.append(row);
  }
}

function syncControls() {
  panel.dataset.mode = settings.mode;
  setRadio('mode', settings.mode);
  setRadio('model', settings.model);
  $('key').value = hex(settings.key);
  $('clean').checked = settings.clean;
  panel.querySelectorAll('.sliders input').forEach((i) => i.sync());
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
  if (!picking || !media) return;
  const box = canvas.getBoundingClientRect();
  const x = ((e.clientX - box.left) / box.width) * media.width;
  const y = ((e.clientY - box.top) / box.height) * media.height;
  const ctx = new OffscreenCanvas(7, 7).getContext('2d');
  ctx.drawImage(media.bitmap ?? media.video, 3 - Math.floor(x), 3 - Math.floor(y));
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
addEventListener('keydown', (e) => { if (e.key === 'Escape' && picking) setPicking(false); });
panel.onsubmit = (e) => e.preventDefault();

/* ---------- Export ---------- */

function updateFormatNote() {
  const f = FORMATS[media.kind].find(([v]) => v === $('format').value);
  $('format-note').textContent = f[2];
}
$('format').onchange = updateFormatNote;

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
  const { file, name, video, cut } = media;
  const scale = +$('scale').value;
  exporting = new AbortController();
  const { signal } = exporting;
  video.pause();
  setStatus(null);
  setPicking(false);
  $('controls').disabled = true;
  $('export-controls').hidden = true;
  $('exporting').hidden = false;
  $('transport').inert = $('change').inert = true;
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
    const options = { file, name, range: cut, scale, renderFrame, onProgress: progress, signal };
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
    $('transport').inert = $('change').inert = false;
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
  $('size-precise').textContent = `Modèle de ${half ? 123 : 192} Mo, téléchargé une seule fois.`
    + (adapter ? '' : ' Très lent sur ce navigateur, sans accélération graphique.');
  $('size-live').textContent = 'Modèle de 0,5 Mo, téléchargé une seule fois.';
  $('size-fast').textContent = `Modèle de ${adapter ? (half ? 13 : 26) : 7} Mo, téléchargé une seule fois.`;
})();
