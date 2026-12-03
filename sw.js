// Тилмеч — offline support (v4: never cache the payment server)
const CACHE = 'tilmech-v4';
const CORE = ['/', '/index.html', '/arab.html', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.endsWith('onrender.com') || url.pathname.startsWith('/api/')) return; // payment status: always live
  const isPage = req.mode === 'navigate' || (url.origin === location.origin && (url.pathname === '/' || url.pathname.endsWith('.html')));
  if (isPage) {
    // stale-while-revalidate: show the saved app immediately, fetch the new version for next time
    e.respondWith(caches.open(CACHE).then(async c => {
      const key = (url.pathname === '/' || url.pathname === '') ? '/index.html' : url.pathname;
      const hit = await c.match(key);
      const net = fetch(req, { cache: 'no-cache' }).then(r => { if (r && r.ok && !r.redirected) c.put(key, r.clone()); return r; }).catch(() => null);
      if (hit) { e.waitUntil(net); return hit; }
      return (await net) || new Response('Offline', { status: 503 });
    }));
    return;
  }
  // icons, fonts: cache first, then network and store
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
    if (r && (r.ok || r.type === 'opaque')) { const cp = r.clone(); caches.open(CACHE).then(c => c.put(req, cp)); }
    return r;
  }).catch(() => hit)));
});
