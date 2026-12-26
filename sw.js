// App-Dateien offline verfügbar halten: zuerst Netz, sonst Kopie
const C = 'hoehenprofil-1', LIB = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/';
const FILES = ['./', 'index.html', 'core.js', 'app.js', 'manifest.webmanifest', 'icon.png', LIB + 'leaflet.js', LIB + 'leaflet.css'];
self.addEventListener('install', e => e.waitUntil(caches.open(C).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n.startsWith('hoehenprofil-') && n !== C).map(n => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = e.request.url;
  if (e.request.method !== 'GET' || !(u.startsWith(self.registration.scope) || u.startsWith(LIB))) return;
  e.respondWith((async () => {
    const c = await caches.open(C), hit = await c.match(e.request, { ignoreSearch: true });
    if (hit && u.startsWith(LIB)) return hit;
    try {
      const r = await fetch(e.request, { signal: AbortSignal.timeout(hit ? 4000 : 30000) });
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch (x) { if (hit) return hit; throw x; }
  })());
});
