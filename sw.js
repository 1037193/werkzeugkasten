// Service Worker: macht die App offline nutzbar.
// Bei jeder Änderung an der App VERSION erhöhen, damit das iPhone die neue Version lädt.
const VERSION = 'v1.12.1';
const CACHE = `werkzeugkasten-${VERSION}`;
const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/scan.js',
  'js/scan-client.js',
  'js/scan-worker.js',
  'js/backup.js',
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

async function installRelease() {
  const cache = await caches.open(CACHE);
  await cache.addAll(FILES.map((path) => new Request(new URL(path, self.registration.scope), {
    cache: 'reload',
  })));
  const app = await cache.match(new URL('js/app.js', self.registration.scope));
  const code = await app?.text();
  if (!code?.includes(`export const APP_VERSION = '${VERSION.slice(1)}';`)) {
    await caches.delete(CACHE);
    throw new Error('Das neue App-Paket ist noch nicht vollständig veröffentlicht.');
  }

  // Bis 1.11 zeigte die Oberfläche Updates erst nach controllerchange an.
  // Diese Versionen können einen wartenden Worker noch nicht aktivieren.
  const legacyCaches = (await caches.keys()).filter((key) => /^werkzeugkasten-v1\.(?:[0-9]|1[01])\.\d+$/.test(key));
  const legacyApp = await Promise.all(legacyCaches.map(async (key) => {
    const old = await caches.open(key);
    return Boolean(await old.match(new URL('index.html', self.registration.scope)));
  }));
  if (!self.registration.active || legacyApp.some(Boolean)) await self.skipWaiting();
}

self.addEventListener('install', (e) => {
  e.waitUntil(installRelease());
});

self.addEventListener('message', (e) => {
  if (e.data?.type === 'activate-update') e.waitUntil(self.skipWaiting());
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
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') return cache.match('index.html').then((r) => r || fetch(req));
      return fetch(req);
    }),
  );
});
