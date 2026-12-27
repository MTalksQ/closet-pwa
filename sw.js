// Caches the app shell so the closet opens offline, and keeps the cut-out tool after its first download.
// Google calls always go to the network.
const CACHE = 'closet-v2';
const MODEL_CACHE = 'closet-models-v1';
const MODEL_HOSTS = ['staticimgly.com', 'cdn.jsdelivr.net'];
const SHELL = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== MODEL_CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Cut-out tool files: download once, then serve from the phone.
  if (e.request.method === 'GET' && MODEL_HOSTS.includes(url.hostname)) {
    e.respondWith(caches.open(MODEL_CACHE).then(c => c.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }))));
    return;
  }
  if (url.origin !== self.location.origin || e.request.method !== 'GET') return;
  // Network first for fresh code, cache as fallback when offline.
  e.respondWith(
    fetch(e.request)
      .then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request).then(r => r || caches.match('index.html')))
  );
});
