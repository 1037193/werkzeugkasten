// Warteschlange für die Texterkennung. Läuft im Hintergrund, eine Seite nach der anderen.
import * as db from './db.js';
import { modernize } from './modernize.js';

const abs = (p) => new URL(p, document.baseURI).href;

let workerPromise = null;
let running = false;
let current = null;
const listeners = new Set();

export function onUpdate(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(ev) {
  for (const fn of listeners) {
    try { fn(ev); } catch (e) { console.error(e); }
  }
}

export function currentJob() {
  return current;
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const w = await Tesseract.createWorker('deu_latf', 1 /* nur LSTM */, {
        workerPath: abs('vendor/tesseract/worker.min.js'),
        corePath: abs('vendor/tesseract/tesseract-core-simd-lstm.wasm.js'),
        langPath: abs('vendor/tesseract/lang'),
        gzip: true,
        workerBlobURL: false,
        logger: (m) => {
          if (current && !current.regions && m.status === 'recognizing text') {
            current.progress = m.progress;
            emit({ type: 'progress', pageId: current.pageId, progress: m.progress });
          }
        },
      });
      await w.setParameters({ tessedit_pageseg_mode: '3' });
      return w;
    })().catch((e) => {
      workerPromise = null;
      throw e;
    });
  }
  return workerPromise;
}

export function blocksToOcr(blocks) {
  const paras = [];
  for (const b of blocks || []) {
    for (const p of b.paragraphs || []) {
      const lines = [];
      for (const l of p.lines || []) {
        const words = (l.words || []).map((w) => [w.text, Math.round(w.confidence)]);
        if (words.length) lines.push({ words });
      }
      if (lines.length) paras.push({ lines });
    }
  }
  return { paras };
}

// regions: Rechtecke in Lesereihenfolge (zweispaltige Seiten) oder null für die ganze Seite
export async function recognizeBlob(blob, regions) {
  const w = await getWorker();
  if (!regions || !regions.length) {
    const { data } = await w.recognize(blob, {}, { blocks: true, text: false });
    return blocksToOcr(data.blocks);
  }
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width; canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close && bitmap.close();
  const paras = [];
  try {
    for (let i = 0; i < regions.length; i++) {
      const { data } = await w.recognize(canvas, { rectangle: regions[i] }, { blocks: true, text: false });
      paras.push(...blocksToOcr(data.blocks).paras);
      if (current) {
        current.progress = (i + 1) / regions.length;
        emit({ type: 'progress', pageId: current.pageId, progress: current.progress });
      }
    }
  } finally {
    canvas.width = 0; canvas.height = 0;
  }
  return { paras, columns: true };
}

// Beim Start: unterbrochene Seiten wieder einreihen
export async function resume() {
  for (const p of await db.pagesByStatus('processing')) {
    p.status = 'queued';
    await db.savePage(p);
  }
  kick();
}

export async function kick() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const [page] = await db.pagesByStatus('queued');
      if (!page) break;
      current = { pageId: page.id, bookId: page.bookId, progress: 0, regions: !!(page.regions && page.regions.length) };
      page.status = 'processing';
      await db.savePage(page);
      emit({ type: 'start', pageId: page.id, bookId: page.bookId });
      try {
        const ocr = await recognizeBlob(page.image, page.regions);
        const settings = JSON.parse(localStorage.getItem('settings') || '{}');
        const { text, uncertain } = modernize(ocr, { flow: settings.flow !== false });
        page.ocr = ocr;
        page.text = text;
        page.uncertain = uncertain;
        page.edited = false;
        page.status = 'done';
        delete page.image; // Foto wird nach der Erkennung nicht mehr gebraucht
        delete page.error;
      } catch (e) {
        console.error(e);
        page.status = 'error';
        page.error = String(e && e.message || e);
      }
      await db.savePage(page);
      await db.touchBook(page.bookId);
      emit({ type: 'done', pageId: page.id, bookId: page.bookId, status: page.status });
    }
  } finally {
    current = null;
    running = false;
    emit({ type: 'idle' });
  }
}

export async function queueLength() {
  return (await db.pagesByStatus('queued')).length + (current ? 1 : 0);
}
