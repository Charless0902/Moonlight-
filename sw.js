// Offline support: the whole app (score, code, piano sound) is cached on
// first visit so it works at the piano without a connection.
const VERSION = 'moonlight-v1';
const CORE = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/engine.js',
  'js/audio.js',
  'js/capture-worklet.js',
  'js/piano.js',
  'js/score-view.js',
  'js/keyboard.js',
  'js/store.js',
  'js/stats.js',
  'data/score.json',
  'data/score-2.svg',
  'data/score-3.svg',
  'data/score-4.svg',
  'icons/icon-192.png',
  'icons/apple-touch-icon.png',
];
const PIANO = ['Fs1', 'A1', 'C2', 'Ds2', 'Fs2', 'A2', 'C3', 'Ds3', 'Fs3', 'A3', 'C4', 'Ds4', 'Fs4', 'A4', 'C5', 'Ds5', 'Fs5', 'A5', 'C6', 'Ds6']
  .map((n) => `audio/piano/${n}.mp3`);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(CORE);
    // the piano is nice to have offline, but don't fail the install over it
    await Promise.all(PIANO.map((u) => cache.add(u).catch(() => {})));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) {
      // refresh in the background so updates arrive on the next launch
      event.waitUntil(fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); }).catch(() => {}));
      return hit;
    }
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
      throw err;
    }
  })());
});
