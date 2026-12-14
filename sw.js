// Service Worker: macht die App offline nutzbar.
// Bei jeder Änderung an der App VERSION erhöhen, damit das iPhone die neue Version lädt.
const VERSION = 'v1.10.0';
const CACHE = `werkzeugkasten-${VERSION}`;
const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/db.js',
  'js/image.js',
  'js/modernize.js',
  'js/ocr.js',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'vendor/tesseract/tesseract.min.js',
  'vendor/tesseract/worker.min.js',
  'vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  'vendor/tesseract/lang/deu_latf.traineddata',
  'samples/selbsttest.png',
  'js/log.js',
  'js/selftest.js',
  'js/dewarp.js',
  'js/spell.js',
  'js/learn.js',
  'js/docx.js',
  'data/woerter-de.txt',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('werkzeugkasten-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('index.html').then((r) => r || fetch(req));
      return fetch(req);
    }),
  );
});
