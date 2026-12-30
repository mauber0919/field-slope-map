// Keeps the app itself available offline. Map tiles are handled in app.js.
const SHELL = 'field-shell-v6';
const CDN = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.0/dist/';
const FILES = ['./', 'app.js', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'dem/index.json',
  CDN + 'maplibre-gl.js', CDN + 'maplibre-gl.css'];
self.addEventListener('install', e => e.waitUntil(
  caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('field-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = e.request.url;
  const own = new URL(u).origin === location.origin && !/\/dem\/\d/.test(u);
  if (!own && !u.startsWith(CDN)) return;
  const key = e.request.mode === 'navigate' ? './' : e.request;
  if (u.startsWith(CDN)) { e.respondWith(caches.match(key).then(r => r || fetch(e.request))); return; }
  // own files: newest when online, saved copy when offline or slow
  e.respondWith((async () => {
    const saved = await caches.match(key, { ignoreSearch: true });
    const net = fetch(e.request).then(async r => { if (r.ok) (await caches.open(SHELL)).put(key, r.clone()); return r; });
    if (!saved) return net;
    net.catch(() => {});
    return Promise.race([net.catch(() => saved), new Promise(s => setTimeout(() => s(saved), 2500))]);
  })());
});
