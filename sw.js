// Offline support: app files are served network-first (so updates show up
// immediately) with a cached copy as fallback. Strava and map tiles are never cached.
const CACHE = 'routeroller-v22';
const APP_FILES = [
  './', 'index.html', 'help.html', 'manifest.webmanifest', 'style.css',
  'app.js', 'strava.js', 'route.js', 'trainer.js', 'physics.js', 'recorder.js', 'profile.js', 'ghost.js', 'fit.js', 'units.js', 'road.js', 'road3d.js', 'celebration.js', 'zones.js', 'ftptest.js', 'climbs.json',
  'icon-192.png', 'icon-512.png',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const isApp = url.origin === location.origin || url.hostname === 'cdnjs.cloudflare.com' || url.hostname === 'cdn.jsdelivr.net';
  if (!isApp || url.search.includes('code=')) return; // leave Strava, tiles and OAuth redirects alone
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
