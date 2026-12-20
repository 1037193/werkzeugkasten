import { scanPhoto } from './scan.js';

let worker;
let queue = Promise.resolve();
export const canScanOffThread = () => typeof Worker === 'function' && typeof OffscreenCanvas === 'function';

export function within(promise, ms, message) {
  let timer;
  const expiration = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, expiration]).finally(() => clearTimeout(timer));
}

function inWorker(photo, options) {
  worker ||= new Worker(new URL('./scan-worker.js', import.meta.url), { type: 'module' });
  return within(new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.result);
    worker.onerror = (e) => reject(new Error(e.message || 'Bild-Worker fehlgeschlagen.'));
    worker.postMessage({ photo, options });
  }), options.preview ? 4000 : 45000, 'Die Bildverarbeitung antwortet nicht.').catch((e) => {
    worker?.terminate();
    worker = null;
    throw e;
  });
}

export function processPhoto(photo, options, { allowMainThread = false } = {}) {
  const task = queue.then(() => {
    if (canScanOffThread()) return inWorker(photo, options);
    if (allowMainThread) return scanPhoto(photo, options);
    throw new Error('Bildverarbeitung im Hintergrund ist hier nicht verfügbar. Bitte die Systemkamera verwenden.');
  });
  queue = task.catch(() => {});
  return task;
}
