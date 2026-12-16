// Fonctionnement hors ligne. Les fichiers du site sont toujours demandés au réseau d'abord, pour rester à jour ;
// les bibliothèques, dont l'adresse contient la version, ne sont téléchargées qu'une fois.
// Les modèles d'IA sont gardés à part, par transformers.js.

const SITE = 'sansfond-site';
const LIBS = 'sansfond-libs-1'; // à renuméroter quand une bibliothèque change de version
const FILES = [
  './', 'css/style.css', 'manifest.webmanifest', 'icons/icon-192.png',
  ...['app', 'cache', 'compositor', 'crop', 'cut', 'depth', 'estimate', 'pool', 'prores', 'prores.worker', 'screen', 'segment.worker', 'segmenter',
    'select', 'select.worker', 'store', 'timeline', 'touch', 'track', 'video', 'zip', 'zoom'].map((name) => `js/${name}.js`),
];
const NEEDED = [
  'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs',
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    await (await caches.open(SITE)).addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })));
    await (await caches.open(LIBS)).addAll(NEEDED);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith('sansfond-') && name !== SITE && name !== LIBS) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const { request } = e, url = new URL(request.url);
  if (request.method !== 'GET' || request.headers.has('range')) return;
  if (url.origin === location.origin && url.href.startsWith(self.registration.scope)) e.respondWith(fresh(request));
  else if (url.hostname === 'cdn.jsdelivr.net') e.respondWith(once(request));
});

/** Le réseau, ou la copie gardée s'il ne répond pas. */
async function fresh(request) {
  const cache = await caches.open(SITE), kept = await cache.match(request, { ignoreSearch: true });
  const load = async () => {
    const answer = await fetch(request.mode === 'navigate' ? request : new Request(request, { cache: 'no-cache' }));
    if (answer.ok) await cache.put(request, answer.clone());
    return answer;
  };
  if (!kept) return load();
  // Une connexion qui traîne ne doit pas bloquer l'ouverture.
  const late = new Promise((resolve) => { setTimeout(resolve, 4000, kept); });
  return Promise.race([load().catch(() => kept), late]);
}

async function once(request) {
  const cache = await caches.open(LIBS), kept = await cache.match(request);
  if (kept) return kept;
  const answer = await fetch(request);
  if (answer.ok && answer.type !== 'opaque') await cache.put(request, answer.clone()).catch(() => {}); // disque plein : on s'en passe
  return answer;
}
