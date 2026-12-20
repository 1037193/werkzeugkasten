// Selbsttest: prüft auf dem iPhone, ob alles funktioniert, was hier nicht getestet werden kann.
import * as spell from './spell.js';
import * as dewarp from './dewarp.js';
import * as db from './db.js';
import { modernize } from './modernize.js';
import { blocksToOcr, testWorker } from './ocr.js';

const CRITICAL_FILES = [
  'index.html', 'js/app.js', 'js/ocr.js', 'js/image.js', 'js/db.js', 'js/modernize.js', 'js/dewarp.js', 'js/spell.js', 'js/learn.js', 'js/docx.js', 'js/backup.js', 'js/scan.js', 'js/scan-client.js', 'js/scan-worker.js', 'data/woerter-de.txt',
  'vendor/tesseract/tesseract.min.js', 'vendor/tesseract/worker.min.js',
  'vendor/tesseract/tesseract-core-simd-lstm.wasm.js', 'vendor/tesseract/lang/deu_latf.traineddata',
];
// Probebild: Anfang von Grimms „Froschkönig“ (gemeinfrei), gesetzt in UnifrakturMaguntia (SIL OFL 1.1)
const EXPECTED = ['Zeiten', 'Wünschen', 'König', 'Töchter', 'verwunderte'];

export function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

export async function runSelfTest(report) {
  const results = [];
  const add = (ok, name, detail = '') => { results.push({ ok, name, detail }); report(results); };

  // 1. Installation
  add(isStandalone() ? true : 'warn', 'Vom Home-Bildschirm gestartet',
    isStandalone() ? '' : 'In Safari geöffnet: Daten hier sind getrennt von der installierten App und können nach 7 Tagen ohne Nutzung gelöscht werden.');

  // 2. Offline-Dateien
  try {
    if (!('caches' in window) || !navigator.serviceWorker || !navigator.serviceWorker.controller) {
      add('warn', 'Offline-Betrieb', 'Noch nicht aktiv – App einmal schließen und neu öffnen.');
    } else {
      const missing = [];
      for (const f of CRITICAL_FILES) if (!(await caches.match(new URL(f, document.baseURI).href))) missing.push(f);
      add(!missing.length, 'Offline-Betrieb', missing.length ? `Fehlt im Zwischenspeicher: ${missing.join(', ')}` : 'Alle Dateien gespeichert');
    }
  } catch (e) { add(false, 'Offline-Betrieb', e.message); }

  // 3. Speicher
  try {
    let persisted = false;
    if (navigator.storage && navigator.storage.persist) persisted = await navigator.storage.persist();
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    add(persisted ? true : 'warn', 'Dauerhafter Speicher',
      `${persisted ? 'gewährt' : 'nicht bestätigt'}${est ? ` · ${(est.usage / 1048576).toFixed(1)} MB von ${(est.quota / 1073741824).toFixed(1)} GB` : ''}`);
  } catch (e) { add('warn', 'Dauerhafter Speicher', e.message); }

  // 4. Datenbank
  try {
    const id = '__selftest__';
    await db.saveBook({ id, title: 'Selbsttest', createdAt: Date.now() });
    const back = await db.getBook(id);
    await db.deleteBook(id);
    add(back && back.title === 'Selbsttest', 'Datenbank schreiben/lesen');
  } catch (e) { add(false, 'Datenbank schreiben/lesen', e.message); }

  // 5. Texterkennung
  try {
    const t0 = performance.now();
    const w = await testWorker();
    const tLoad = performance.now() - t0;
    const t1 = performance.now();
    const { data } = await w.recognize(new URL('samples/selbsttest.png', document.baseURI).href, {}, { blocks: true, text: false });
    const tRec = performance.now() - t1;
    const { text } = modernize(blocksToOcr(data.blocks));
    const found = EXPECTED.filter((e) => text.includes(e));
    add(found.length >= 4, 'Texterkennung',
      `${found.length}/${EXPECTED.length} Testwörter erkannt · Laden ${(tLoad / 1000).toFixed(1)} s · Erkennen ${(tRec / 1000).toFixed(1)} s`);
  } catch (e) { add(false, 'Texterkennung', e.message); }

  // 6. Wörterbuch und Entkrümmung
  try {
    const t0 = performance.now();
    await spell.ready();
    const r = spell.correctWord('Hammelfleifch', 50);
    add(r.word === 'Hammelfleisch', 'Wörterbuch', `geladen in ${((performance.now() - t0) / 1000).toFixed(1)} s · Probe: „Hammelfleifch“ → „${r.word}“`);
  } catch (e) { add(false, 'Wörterbuch', e.message); }
  try {
    // künstlich gekrümmte Zeilen müssen gerade gerichtet werden
    const w = 1200, h = 900, gray = new Uint8Array(w * h).fill(255);
    const bend = (x) => 40 * ((x - w) / w) ** 2;
    for (let line = 0; line < 14; line++) {
      for (let x = 60; x < w - 60; x++) {
        if (x % 23 > 17) continue; // Wortzwischenräume andeuten
        const y0 = 80 + line * 55 + bend(x);
        for (let y = Math.round(y0); y < y0 + 16; y++) gray[y * w + x] = 0;
      }
    }
    const img = { gray, width: w, height: h };
    const tr = dewarp.traceSegments(img);
    const field = tr && dewarp.fitField(tr, 3);
    const shift = field ? dewarp.applyField([img], field) : 0;
    add(shift > 20 && shift < 60, 'Entkrümmung', field ? `Krümmung erkannt, bis ${Math.round(shift)} px ausgeglichen` : 'keine Zeilen gefunden');
  } catch (e) { add(false, 'Entkrümmung', e.message); }

  // 7. Gerät
  add(true, 'Gerät', `${navigator.userAgent.replace(/^Mozilla\/5\.0 /, '')} · Kerne: ${navigator.hardwareConcurrency || '?'}`);
  return results;
}
