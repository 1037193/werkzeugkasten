// Warteschlange für die Texterkennung. Läuft im Hintergrund, eine Seite nach der anderen.
// Jede Seite wird in Abschnitte (Streifen oder Spalten) zerlegt, die parallel erkannt werden.
import * as db from './db.js';
import { modernize, extractPageNumber, strictNumber } from './modernize.js';
import { inkClusters } from './image.js';
import { logError } from './log.js';
import * as spell from './spell.js';
import * as learn from './learn.js';

const abs = (p) => new URL(p, document.baseURI).href;
// Absturzschutz: Wird die App während der Erkennung von iOS beendet (z. B. Speichermangel),
// bleibt die Markierung "ocrBusy" stehen. Beim nächsten Start wird dann nur noch ein Rechenkern genutzt.
const crashed = localStorage.getItem('ocrBusy') === '1';
if (crashed) {
  localStorage.setItem('ocrWorkers', '1');
  localStorage.removeItem('ocrBusy');
  logError('ocr', 'App wurde während der Texterkennung beendet – nutze ab jetzt 1 Rechenkern');
}
export let WORKERS = Number(localStorage.getItem('ocrWorkers')) || 2; // iPhone: zwei Hochleistungskerne
export const recoveredFromCrash = crashed;

export function setWorkers(n) {
  localStorage.setItem('ocrWorkers', String(n));
  WORKERS = n;
}

function markBusy(on) {
  if (on && document.visibilityState === 'visible') localStorage.setItem('ocrBusy', '1');
  else localStorage.removeItem('ocrBusy');
}
// Normales Schließen/Wegwechseln ist kein Absturz
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') markBusy(false);
  else { if (running) markBusy(true); kick(); }
});
window.addEventListener('pagehide', () => markBusy(false));

let poolPromise = null;
let running = false;
export const isBusy = () => running || tasks.length > 0 || jobs.size > 0;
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

async function createWorker() {
  if (typeof Tesseract === 'undefined') throw new Error('Texterkennung (tesseract.min.js) wurde nicht geladen');
  const w = await Tesseract.createWorker('deu_latf', 1 /* nur LSTM */, {
    workerPath: abs('vendor/tesseract/worker.min.js'),
    corePath: abs('vendor/tesseract/tesseract-core-simd-lstm.wasm.js'),
    langPath: abs('vendor/tesseract/lang'),
    gzip: false,
    workerBlobURL: false,
  });
  await w.setParameters({ tessedit_pageseg_mode: '3' });
  return w;
}

function getPool() {
  if (!poolPromise) {
    poolPromise = Promise.all(Array.from({ length: WORKERS }, createWorker)).catch((e) => {
      poolPromise = null;
      throw e;
    });
  }
  return poolPromise;
}

// Beim App-Start schon laden, damit die erste Seite nicht warten muss
export function warmUp() {
  getPool().catch((e) => console.warn('Texterkennung konnte nicht geladen werden', e));
}

// Tesseract-Ergebnis → { paras: [{ lines: [{ words: [[text, conf, x0, y0, x1, y1]] }], heading? }] }
// map rechnet Koordinaten des Ausschnitts in Koordinaten des gespeicherten Seitenbilds um.
export function blocksToOcr(blocks, map = null) {
  const paras = [];
  const box = (b) => {
    if (!b) return [];
    if (!map) return [b.x0, b.y0, b.x1, b.y1];
    const f = (v, o) => Math.round(o + (v - map.pad) / map.k);
    return [f(b.x0, map.left), f(b.y0, map.top), f(b.x1, map.left), f(b.y1, map.top)];
  };
  const lineHeights = [];
  for (const b of blocks || []) {
    for (const p of b.paragraphs || []) {
      const lines = [];
      for (const l of p.lines || []) {
        const words = (l.words || []).map((w) => [w.text, Math.round(w.confidence), ...box(w.bbox)]);
        if (!words.length) continue;
        const lb = box(l.bbox);
        lines.push({ words, box: lb });
        if (lb.length) lineHeights.push(lb[3] - lb[1]);
      }
      if (lines.length) paras.push({ lines });
    }
  }
  markHeadings(paras, lineHeights, map);
  return { paras };
}

// Überschrift: Absatz aus einer kurzen Zeile, die mittig steht oder größer gedruckt ist
function markHeadings(paras, heights, map) {
  if (!map || heights.length < 4) return;
  const med = heights.slice().sort((a, b) => a - b)[heights.length >> 1];
  const L = map.left, R = map.left + map.width;
  for (const p of paras) {
    if (p.lines.length !== 1) continue;
    const l = p.lines[0];
    const text = l.words.map((w) => w[0]).join(' ');
    if (!l.box.length || l.words.length > 6 || !/^\p{Lu}/u.test(text) || /[,;:]$/.test(text) || /\d{2,}/.test(text)) continue;
    const conf = l.words.reduce((s, w) => s + w[1], 0) / l.words.length;
    const best = Math.max(...l.words.map((w) => w[1]));
    if (best < 60) continue;
    const gapL = l.box[0] - L, gapR = R - l.box[2], w = R - L;
    const centered = gapL > w * 0.12 && gapR > w * 0.12 && Math.abs(gapL - gapR) < w * 0.2;
    const big = l.box[3] - l.box[1] > med * 1.25;
    // kurze, allein stehende Zeile aus 1–3 Wörtern (z. B. Rezepttitel in einer Spalte), nicht die letzte
    const short = conf >= 60 && l.words.length <= 3 && l.box[2] - l.box[0] < w * 0.45 && p !== paras[paras.length - 1]
      && l.words.every((x) => /\p{L}{2,}/u.test(x[0]));
    if (centered || big || short) p.heading = true;
  }
}

// ---------- Planung ----------
// Jede Seite wird in Aufgaben zerlegt (ganze Seite, Streifen oder Spalten). Alle Rechenkerne holen
// sich laufend die nächste Aufgabe – ist eine Seite nicht teilbar, wird parallel die nächste Seite erkannt.
const jobs = new Map();   // pageId -> { page, canvas, results, remaining, t0 }
const tasks = [];         // { pageId, idx, rect, cont }
let feeding = null;

async function feed() {
  if (feeding) return feeding;
  feeding = (async () => {
    while (tasks.length < WORKERS) {
      const queued = (await db.pagesByStatus('queued')).filter((p) => !jobs.has(p.id));
      const page = queued[0];
      if (!page) break;
      const job = { page, results: [], remaining: 0, t0: performance.now(), canvas: null };
      jobs.set(page.id, job);
      page.status = 'processing';
      await db.savePage(page);
      const bitmap = await createImageBitmap(page.image);
      job.canvas = document.createElement('canvas');
      job.canvas.width = bitmap.width; job.canvas.height = bitmap.height;
      job.canvas.getContext('2d').drawImage(bitmap, 0, 0);
      if (bitmap.close) bitmap.close();
      const regions = page.regions && page.regions.length ? page.regions : [null];
      job.remaining = regions.length;
      job.total = regions.length;
      regions.forEach((r, idx) => {
        const { cont, ...rect } = r || {};
        tasks.push({ pageId: page.id, idx, rect: r ? rect : null, cont: !!cont });
      });
      emit({ type: 'start', pageId: page.id, bookId: page.bookId });
    }
  })().finally(() => { feeding = null; });
  return feeding;
}

// Seitenzahl, die bei der normalen Erkennung übersehen wurde (z. B. eine einzelne
// kleine Ziffer oben rechts): freistehende Zeichengruppen über der ersten und unter
// der letzten Textzeile einzeln als Zeile erkennen. Gibt die Zahl oder null zurück.
export async function marginPageNumber(w, canvas, ocr) {
  const boxes = [];
  for (const p of ocr.paras || []) for (const l of p.lines || []) if (l.box && l.box.length === 4) boxes.push(l.box);
  if (boxes.length < 3 || !canvas) return null;
  const hs = boxes.map((b) => b[3] - b[1]).sort((a, b) => a - b);
  const medH = hs[hs.length >> 1];
  const top = Math.min(...boxes.map((b) => b[1])), bot = Math.max(...boxes.map((b) => b[3]));
  const cands = [
    ...inkClusters(canvas, canvas.height * 0.01, top - medH * 0.25, medH).sort((a, b) => a.top - b.top).slice(0, 3),
    ...inkClusters(canvas, bot + medH * 0.25, canvas.height * 0.99, medH).sort((a, b) => b.top - a.top).slice(0, 3),
  ];
  if (!cands.length) return null;
  const k = Math.min(3, Math.max(1, 40 / medH));
  let best = null;
  await w.setParameters({ tessedit_pageseg_mode: '7' }); // eine einzelne Zeile
  try {
    for (const c of cands) {
      const pad = Math.round(medH * k);
      const img = document.createElement('canvas');
      img.width = Math.round(c.width * k) + 2 * pad; img.height = Math.round(c.height * k) + 2 * pad;
      const ctx = img.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, img.width, img.height);
      ctx.drawImage(canvas, c.left, c.top, c.width, c.height, pad, pad, Math.round(c.width * k), Math.round(c.height * k));
      const { data } = await w.recognize(img, {}, { text: true });
      img.width = 0; img.height = 0;
      const n = strictNumber((data.text || '').trim());
      if (n != null && data.confidence >= 40 && (!best || data.confidence > best.conf)) best = { n, conf: data.confidence };
    }
  } finally {
    await w.setParameters({ tessedit_pageseg_mode: '3' });
  }
  return best ? best.n : null;
}

// Randsuche für bereits erkannte Seiten (mit eigenem, kurzlebigem Erkennungsprozess,
// damit die laufende Erkennung nicht gestört wird). onEach(page, zahl|null)
export async function marginNumbers(pages, onEach) {
  if (!pages.length) return;
  const w = await createWorker();
  try {
    for (const p of pages) {
      let n = null;
      try {
        const bmp = await createImageBitmap(p.image);
        const canvas = document.createElement('canvas');
        canvas.width = bmp.width; canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
        n = await marginPageNumber(w, canvas, p.ocr);
        canvas.width = 0; canvas.height = 0;
      } catch (e) { logError('seitenzahl-rand', e); }
      await onEach(p, n);
    }
  } finally {
    await w.terminate();
  }
}

async function finish(job, error, w = null) {
  const page = job.page;
  let marginNum = null;
  if (!error && w && !page.label) {
    try {
      const { number, ocr } = extractPageNumber({ paras: job.results.flat() });
      if (number == null) marginNum = await marginPageNumber(w, job.canvas, ocr);
    } catch (e) { logError('seitenzahl-rand', e); }
  }
  if (job.canvas) { job.canvas.width = 0; job.canvas.height = 0; }
  jobs.delete(page.id);
  if (error) {
    console.error(error);
    logError('ocr-page', error);
    page.status = 'error';
    page.error = String(error && error.message || error);
  } else {
    const { number, ocr } = extractPageNumber({ paras: job.results.flat() });
    const settings = JSON.parse(localStorage.getItem('settings') || '{}');
    if (settings.spell !== false) await spell.ready().catch((e) => logError('wortliste', e));
    const book = await db.getBook(page.bookId);
    const { text, uncertain, headings, wmap } = modernize(ocr, { flow: settings.flow !== false, spell: settings.spell === false ? null : spell, learned: book ? learn.context(book) : null });
    Object.assign(page, { ocr, text, uncertain, wmap, marks: [], edited: false, status: 'done', ms: Math.round(performance.now() - job.t0) });
    const pnum = number != null ? number : marginNum;
    if (pnum != null && !page.label) page.label = String(pnum);
    // Seitenbild nur behalten, wenn gewünscht (für Bildausschnitt beim Korrigieren und neue Erkennung)
    if (settings.keepImages === false) delete page.image;
    page.headings = headings;
    delete page.error;
  }
  await db.savePage(page);
  await db.touchBook(page.bookId);
  // Gleiche Seitenzahl schon vorhanden? (z. B. versehentlich zweimal fotografiert)
  let duplicateOf = null;
  if (!error && page.label) {
    const other = (await db.listPages(page.bookId)).find((p) => p.id !== page.id && p.label === page.label);
    if (other) duplicateOf = other.id;
  }
  emit({ type: 'done', pageId: page.id, bookId: page.bookId, status: page.status, duplicateOf, label: page.label });
}

async function workerLoop(w) {
  for (;;) {
    if (tasks.length < WORKERS) await feed();
    const task = tasks.shift();
    if (!task) return;
    const job = jobs.get(task.pageId);
    if (!job || job.failed) continue;
    try {
      // Bereich selbst ausschneiden (die rectangle-Option von Tesseract.js liefert falsche Ergebnisse)
      let img = job.canvas;
      if (task.rect) {
        const { left, top, width, height } = task.rect;
        // Maßstab: alle Bereiche auf eine einheitliche Zeilenhöhe bringen
        const k = task.rect.scale || 1;
        const W = Math.round(width * k), H = Math.round(height * k);
        const pad = 24; // weißer Rand verbessert die Erkennung am Ausschnittrand
        img = document.createElement('canvas');
        img.width = W + 2 * pad; img.height = H + 2 * pad;
        const ctx = img.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, img.width, img.height);
        ctx.drawImage(job.canvas, left, top, width, height, pad, pad, W, H);
      }
      const { data } = await w.recognize(img, {}, { blocks: true, text: false });
      if (img !== job.canvas) { img.width = 0; img.height = 0; }
      const r = task.rect || { left: 0, top: 0, width: job.canvas.width, height: job.canvas.height };
      const map = { left: r.left, top: r.top, width: r.width, k: task.rect ? task.rect.scale || 1 : 1, pad: task.rect ? 24 : 0 };
      const paras = blocksToOcr(data.blocks, map).paras;
      if (task.cont && paras.length) paras[0].cont = true;
      job.results[task.idx] = paras;
      job.remaining--;
      emit({ type: 'progress', pageId: task.pageId, progress: 1 - job.remaining / job.total });
      if (job.remaining === 0) await finish(job, null, w);
    } catch (e) {
      job.failed = true;
      await finish(job, e);
    }
  }
}

// Beim Start: unterbrochene Seiten wieder einreihen
export async function resume() {
  for (const p of await db.pagesByStatus('processing')) {
    p.status = 'queued';
    await db.savePage(p);
  }
  if ((await db.pagesByStatus('queued')).length) kick(); else warmUp();
}

export async function kick() {
  if (running) return;
  running = true;
  markBusy(true);
  let failed = false;
  try {
    const pool = await getPool();
    await Promise.all(pool.map(workerLoop));
  } catch (e) {
    console.error(e);
    logError('ocr-start', e);
    failed = true;
    // Engine konnte nicht starten: wartende Seiten als Fehler markieren
    for (const p of await db.pagesByStatus('processing')) {
      jobs.delete(p.id);
      p.status = 'error'; p.error = String(e && e.message || e);
      await db.savePage(p);
      emit({ type: 'done', pageId: p.id, bookId: p.bookId, status: p.status });
    }
  } finally {
    running = false;
    markBusy(false);
    emit({ type: 'idle' });
    // Falls während des Abschlusses neue Seiten dazukamen
    if (!failed && (await db.pagesByStatus('queued')).length) kick();
  }
}

export function progressOf(pageId) {
  const job = jobs.get(pageId);
  return job ? 1 - job.remaining / (job.total || 1) : null;
}

// Für den Selbsttest: einen einsatzbereiten Erkennungs-Worker liefern
export async function testWorker() {
  const pool = await getPool();
  return pool[pool.length - 1];
}
