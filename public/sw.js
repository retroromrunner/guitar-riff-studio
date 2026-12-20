// Service worker: keeps the app shell available offline after the first load.
// Strategy: network-first for same-origin static files (so updates are picked up
// when online) with cache fallback when the server is unreachable. API calls are
// never cached — offline riff persistence is handled in localStorage by the app.
const CACHE = 'guitar-riff-studio-v2';
const ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/manifest.webmanifest',
  '/icon.svg',
  '/js/app.js',
  '/js/theory.js',
  '/js/timeline.js',
  '/js/synth.js',
  '/js/samples.js',
  '/samples/manifest.json',
  '/js/library.js',
  '/js/midi.js',
  '/js/wav.js',
  '/js/storage.js',
  '/js/transport.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // live server data only

  event.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok && fresh.type === 'basic') {
        const cache = await caches.open(CACHE);
        cache.put(req, fresh.clone());
      }
      return fresh;
    } catch {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await caches.match('/index.html');
        if (shell) return shell;
      }
      return new Response('Offline and not cached', { status: 503, statusText: 'Offline' });
    }
  })());
});
