// Keeps the app itself available offline. Map tiles are handled in app.js.
const SHELL = 'fsm-shell-v42';
const CDN = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.0/dist/';
const OWN = ['./', 'app.js', 'tif.js', 'jpg.js', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'dem/index.json'];
const ROOT = new URL('./', location.href).href;

// 'reload' and 'no-cache' go past the browser's own copy, so a new version is picked up right after it is published
self.addEventListener('install', e => e.waitUntil(caches.open(SHELL)
  .then(c => c.addAll([...OWN.map(f => new Request(f, { cache: 'reload' })), CDN + 'maplibre-gl.js', CDN + 'maplibre-gl.css']))
  .then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('fsm-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = e.request.url.split('#')[0], bare = url.split('?')[0];
  if (url.startsWith(CDN)) {
    e.respondWith(caches.open(SHELL).then(c => c.match(url)).then(r => r || fetch(e.request)));
    return;
  }
  // only this app's own files; elevation tiles are stored by app.js
  if (!bare.startsWith(ROOT) || /\/dem\/\d/.test(bare)) return;
  // the start page is saved once whatever its query string; every other file under its own address
  const key = bare === ROOT || bare === ROOT + 'index.html' ? ROOT : bare;
  e.respondWith((async () => {
    const shell = await caches.open(SHELL), saved = await shell.match(key);
    if (!saved) return fetch(e.request);          // nothing saved: let the browser show the real answer
    // newest when online; the saved copy when offline, slow, or the server answers with an error
    const net = fetch(url, { cache: 'no-cache' }).then(r => {
      if (!r.ok) throw new Error(r.status);
      shell.put(key, r.clone());
      return r;
    }).catch(() => saved);
    return Promise.race([net, new Promise(s => setTimeout(() => s(saved), 2500))]);
  })());
});
