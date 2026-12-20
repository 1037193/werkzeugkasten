import { scanPhoto } from './scan.js';

self.onmessage = async ({ data }) => {
  try {
    if (typeof OffscreenCanvas !== 'function') throw new Error('OffscreenCanvas fehlt');
    self.postMessage({ result: await scanPhoto(data.photo, data.options) });
  } catch (e) {
    self.postMessage({ error: String(e.message || e) });
  }
};
