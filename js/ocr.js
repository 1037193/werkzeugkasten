// Warteschlange für die Texterkennung. Läuft im Hintergrund, eine Seite nach der anderen.
// Jede Seite wird in Abschnitte (Streifen oder Spalten) zerlegt, die parallel erkannt werden.
import * as db from './db.js';
import { modernize, extractPageNumber, strictNumber } from './modernize.js';
import { inkClusters } from './image.js';
import { within } from './scan-client.js';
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
let paused = false;
export function pause(on) {
  paused = on;
  if (!on) kick().catch((e) => logError('ocr', e));
}

class RecognitionTimeout extends Error {}
async function recognize(worker, image, options, output) {
  try {
    return await within(worker.recognize(image, options, output), 65000,
      'Die Texterkennung für diesen Bildbereich antwortet nicht.');
  } catch (e) {
    if (!String(e.message).includes('antwortet nicht')) throw e;
    throw new RecognitionTimeout(e.message);
  }
}
export const isBusy = () => running || tasks.length > 0 || jobs.size > 0;
const listeners = new Set();

export function onUpdate(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(ev) {
  for (const fn of listeners) {
    try { Promise.resolve(fn(ev)).catch((e) => logError('ocr-event', e)); } catch (e) { logError('ocr-event', e); }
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
      if (paused || jobs.size >= WORKERS) break;
      const queued = (await db.pagesByStatus('queued', { metadataOnly: true })).find((p) => !jobs.has(p.id));
      if (!queued) break;
      const page = await db.getPage(queued.id);
      if (!page || page.status !== 'queued') continue;
      const job = { page, results: [], remaining: 0, t0: performance.now(), canvas: null };
      page.status = 'processing';
      if (!await db.savePage(page, { ifStatus: 'queued', ifRevision: page.revision || 0 })) continue;
      jobs.set(page.id, job);
      try {
        const bitmap = await within(createImageBitmap(page.image), 10000, 'Seitenbild konnte nicht geladen werden.');
        try {
          job.canvas = document.createElement('canvas');
          job.canvas.width = bitmap.width; job.canvas.height = bitmap.height;
          job.canvas.getContext('2d').drawImage(bitmap, 0, 0);
        } finally { bitmap.close?.(); }
      } catch (e) {
        await finish(job, e);
        continue;
      }
      const regions = page.regions && page.regions.length ? page.regions : [null];
      job.remaining = regions.length;
      job.total = regions.length;
      regions.forEach((r, idx) => {
        const { cont, ...rect } = r || {};
        tasks.push({ pageId: page.id, job, idx, rect: r ? rect : null, cont: !!cont });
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
      const { data } = await recognize(w, img, {}, { text: true });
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

// Diagnose für klar gedruckte Zeilen innerhalb des erkannten Textbereichs.
function uncoveredLines(canvas, results) {
  const size = 460;
  const scale = Math.min(1, size / Math.max(canvas.width, canvas.height));
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(canvas.width * scale));
  small.height = Math.max(1, Math.round(canvas.height * scale));
  try {
    const { width, height } = small;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    let missing = 0;
    for (const region of results) {
      const boxes = (region || []).flatMap((p) => p.lines.map((l) => l.box)).filter((b) => b?.length === 4);
      if (boxes.length < 4) continue;
      const left = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b[0])) * scale));
      const right = Math.min(width, Math.ceil(Math.max(...boxes.map((b) => b[2])) * scale));
      const first = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b[1])) * scale));
      const last = Math.min(height, Math.ceil(Math.max(...boxes.map((b) => b[3])) * scale));
      const heights = boxes.map((b) => (b[3] - b[1]) * scale).sort((a, b) => a - b);
      const usual = heights[Math.floor(heights.length / 2)];
      if (right - left < 45 || usual < 2) continue;
      let start = -1;
      for (let y = first; y <= last; y++) {
        let dark = 0;
        if (y < last) for (let x = left; x < right; x++) if (rgba[(y * width + x) * 4] < 128) dark++;
        if (dark >= (right - left) * .065) {
          if (start < 0) start = y;
        } else if (start >= 0) {
          const center = (start + y) / 2;
          const covered = boxes.some((b) => center >= b[1] * scale - usual * .4 && center <= b[3] * scale + usual * .4);
          if (!covered && y - start >= usual * .45 && y - start <= usual * 1.7) missing++;
          start = -1;
        }
      }
    }
    return missing;
  } finally { small.width = 0; small.height = 0; }
}

async function finish(job, error, w = null) {
  const page = job.page;
  let marginNum = null, gaps = 0;
  if (!error && job.canvas && pageQuality(page) !== 'fast') {
    try { gaps = uncoveredLines(job.canvas, job.results); } catch (e) { logError('ocr-zeilen', e); }
  }
  if (!error && w && !page.label) {
    try {
      const { number, ocr } = extractPageNumber({ paras: job.results.flat() });
      if (number == null && !paused) marginNum = await marginPageNumber(w, job.canvas, ocr);
    } catch (e) { if (e instanceof RecognitionTimeout) throw e; logError('seitenzahl-rand', e); }
  }
  if (job.canvas) { job.canvas.width = 0; job.canvas.height = 0; }
  jobs.delete(page.id);
  if (error instanceof RecognitionTimeout && (page.ocrRetries || 0) < 1) {
    page.ocrRetries = (page.ocrRetries || 0) + 1;
    page.status = 'queued';
    await db.savePage(page, { ifStatus: 'processing', ifRevision: page.revision || 0 });
    return;
  }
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
    const { text, uncertain, headings, wmap, warnings } = modernize(ocr, { flow: settings.flow !== false, spell: settings.spell === false ? null : spell, learned: book ? learn.context(book) : null });
    if (gaps) warnings.push(`Mögliche Textlücken: ${gaps}. Bitte mit dem Seitenbild vergleichen.`);
    if (!text.trim() || job.results.some((region) => region && !region.length)) warnings.push('Mindestens ein Bildbereich wurde ohne Text erkannt.');
    Object.assign(page, { ocr, text, uncertain, wmap, warnings, marks: [], edited: false, status: 'done', ms: Math.round(performance.now() - job.t0) });
    const pnum = number != null ? number : marginNum;
    if (pnum != null && !page.label) page.label = String(pnum);
    // Seitenbild nur behalten, wenn gewünscht (für Bildausschnitt beim Korrigieren und neue Erkennung)
    if (settings.keepImages === false) delete page.image;
    page.headings = headings;
    delete page.error;
    delete page.ocrRetries;
  }
  if (!await db.savePage(page, { ifStatus: 'processing', ifRevision: page.revision || 0 })) return;
  await db.touchBook(page.bookId);
  // Gleiche Seitenzahl schon vorhanden? (z. B. versehentlich zweimal fotografiert)
  let duplicateOf = null;
  if (!error && page.label) {
    const other = (await db.listPages(page.bookId, { metadataOnly: true })).find((p) => p.id !== page.id && p.label === page.label);
    if (other) duplicateOf = other.id;
  }
  emit({ type: 'done', pageId: page.id, bookId: page.bookId, status: page.status, duplicateOf, label: page.label });
}

async function workerLoop(pool, index) {
  let w = pool[index];
  for (;;) {
    if (paused) return;
    if (tasks.length < WORKERS) await feed();
    const task = tasks.shift();
    if (!task) return;
    const job = jobs.get(task.pageId);
    if (!job || job !== task.job || job.failed) continue;
    let img = job.canvas;
    try {
      // Bereich selbst ausschneiden (die rectangle-Option von Tesseract.js liefert falsche Ergebnisse)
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
      const quality = pageQuality(job.page);
      const mode = task.rect && quality !== 'fast' ? '6' : '3';
      const opts = { blocks: true, text: false };
      let { data } = await recognize(w, img, { tessedit_pageseg_mode: mode }, opts);
      if (job.failed) continue;
      const first = recognitionScore(data);
      if (quality !== 'fast' && (first.words < 3 || first.conf < (quality === 'quality' ? 87 : 65))) {
        const attempt = await recognize(w, img, { tessedit_pageseg_mode: mode === '3' ? '6' : '3' }, opts);
        const second = recognitionScore(attempt);
        if (second.words >= first.words * 0.9 && second.score > first.score + 3) data = attempt;
      }
      if (job.failed) continue;
      const r = task.rect || { left: 0, top: 0, width: job.canvas.width, height: job.canvas.height };
      const map = { left: r.left, top: r.top, width: r.width, k: task.rect ? task.rect.scale || 1 : 1, pad: task.rect ? 24 : 0 };
      const paras = blocksToOcr(data.blocks, map).paras;
      if (task.cont && paras.length) paras[0].cont = true;
      job.results[task.idx] = paras;
      job.remaining--;
      emit({ type: 'progress', pageId: task.pageId, progress: 1 - job.remaining / job.total });
      if (job.remaining === 0) await finish(job, null, w);
    } catch (e) {
      if (!job.failed) {
        job.failed = true;
        await finish(job, e);
      }
      if (e instanceof RecognitionTimeout) {
        await within(w.terminate(), 2000, 'OCR-Worker konnte nicht beendet werden.').catch(() => {});
        w = pool[index] = await within(createWorker(), 20000, 'OCR-Worker konnte nicht neu gestartet werden.');
      }
    } finally {
      if (img && img !== job.canvas) { img.width = 0; img.height = 0; }
    }
  }
}

function recognitionScore(data) {
  let words = 0, conf = 0;
  for (const b of data.blocks || []) for (const p of b.paragraphs || [])
    for (const l of p.lines || []) for (const w of l.words || []) {
      if (!/\p{L}|\d/u.test(w.text)) continue;
      words++;
      conf += Number(w.confidence) || 0;
    }
  const average = words ? conf / words : 0;
  return { words, conf: average, score: average + Math.min(words, 20) };
}

const pageQuality = (page) => page.ocrQuality || JSON.parse(localStorage.getItem('settings') || '{}').ocrQuality || 'balanced';

// Beim Start: unterbrochene Seiten wieder einreihen
export async function resume() {
  for (const p of await db.pagesByStatus('processing')) {
    p.status = 'queued';
    await db.savePage(p, { ifStatus: 'processing', ifRevision: p.revision || 0 });
  }
  if ((await db.pagesByStatus('queued', { metadataOnly: true })).length) await kick();
}

export async function kick() {
  if (running || paused || document.hidden) return;
  running = true;
  markBusy(true);
  let failed = false;
  try {
    if (!tasks.length && !(await db.pagesByStatus('queued', { metadataOnly: true })).length) return;
    if (paused) return;
    const pool = await within(getPool(), 25000, 'Die Texterkennung konnte nicht gestartet werden.');
    const result = await Promise.allSettled(pool.map((_, i) => workerLoop(pool, i)));
    const failure = result.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
  } catch (e) {
    console.error(e);
    logError('ocr-start', e);
    failed = true;
    const failedPool = poolPromise;
    poolPromise = null;
    failedPool?.then((ws) => ws.forEach((w) => w.terminate().catch(() => {}))).catch(() => {});
    tasks.length = 0;
    for (const job of jobs.values()) if (job.canvas) { job.canvas.width = 0; job.canvas.height = 0; }
    jobs.clear();
    // Engine konnte nicht starten: wartende Seiten als Fehler markieren
    for (const p of [...await db.pagesByStatus('processing'), ...await db.pagesByStatus('queued')]) {
      const previous = p.status;
      p.status = 'error'; p.error = String(e && e.message || e);
      if (!await db.savePage(p, { ifStatus: previous, ifRevision: p.revision || 0 })) continue;
      emit({ type: 'done', pageId: p.id, bookId: p.bookId, status: p.status });
    }
  } finally {
    running = false;
    markBusy(false);
    emit({ type: 'idle' });
    // Falls während des Abschlusses neue Seiten dazukamen
    if (!failed && !paused && !document.hidden && (tasks.length || (await db.pagesByStatus('queued', { metadataOnly: true })).length)) queueMicrotask(() => kick().catch((e) => logError('ocr', e)));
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
