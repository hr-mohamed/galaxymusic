/* Galaxy service worker — offline shell + icon cache (v5.2) */
const VERSION = 'galaxy-v5.2.0';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/galaxy-192.png',
  './icons/galaxy-512.png',
  './icons/galaxy-maskable-512.png',
  './icons/galaxy-180.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Never intercept cross-origin API/media traffic or large binary/APK downloads
  if (url.origin !== location.origin) return;
  if (/\.(apk|zip|mp3|m4a|mp4|webm|ogg|wav|flac)$/i.test(url.pathname) || url.pathname.startsWith('/releases/')) {
    return;
  }

  // Network-first for HTML / navigation so every update lands immediately
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('index.html')) {
    e.respondWith(
      fetch(req)
        .then(r => {
          if (r.ok) {
            const copy = r.clone();
            caches.open(VERSION).then(c => c.put(req, copy));
          }
          return r;
        })
        .catch(() => caches.match(req).then(r => r || caches.match('./index.html')))
    );
    return;
  }

  // Cache-first for static icons & manifest
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok && /\.(png|jpg|jpeg|webp|svg|css|js|webmanifest)$/i.test(url.pathname) && !url.pathname.endsWith('sw.js')) {
        const copy = r.clone();
        caches.open(VERSION).then(c => c.put(req, copy));
      }
      return r;
    }))
  );
});
