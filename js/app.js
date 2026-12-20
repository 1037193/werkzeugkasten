import * as db from './db.js';
import * as ocr from './ocr.js';
import * as spell from './spell.js';
import * as learn from './learn.js';
import { bookDocx } from './docx.js';
import { bookHtml, makeBackup, readBackup } from './backup.js';
import { contourMotion } from './scan.js';
import { canScanOffThread, processPhoto, within } from './scan-client.js';
import { modernize, extractPageNumber } from './modernize.js';
import { installGlobalHandlers, logError, readLog, clearLog } from './log.js';
import { runSelfTest, isStandalone } from './selftest.js';
import {
  loadImage, rotateCanvas, detectCorners, detectSpread,
  canvasToBlob, releaseCanvas,
} from './image.js';

export const APP_VERSION = '1.12.1';

const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Einstellungen ----------
const settings = Object.assign({ flow: true, markUncertain: true, pageMarkers: false, spell: true, keepImages: true, keepOriginal: false, ocrQuality: 'balanced', liveCamera: true, textSize: 18 },
  JSON.parse(localStorage.getItem('settings') || '{}'));
function saveSettings() { localStorage.setItem('settings', JSON.stringify(settings)); applyTextSize(); }
function applyTextSize() { document.documentElement.style.setProperty('--text-size', `${settings.textSize}px`); }
applyTextSize();
// Solange ein Fenster offen ist, scrollt der Hintergrund nicht mit
let lockedY = null;
new MutationObserver(() => {
  const open = !!document.querySelector('body > .dialog-wrap, body > .sheet-wrap, body > .busy');
  if (open && lockedY == null) {
    lockedY = window.scrollY;
    Object.assign(document.body.style, { position: 'fixed', top: `-${lockedY}px`, left: '0', right: '0' });
  } else if (!open && lockedY != null) {
    Object.assign(document.body.style, { position: '', top: '', left: '', right: '' });
    window.scrollTo(0, lockedY);
    lockedY = null;
  }
}).observe(document.body, { childList: true });

// Sichtbarer Bereich (ohne Tastatur): Dialoge bleiben darin, nichts verschwindet hinter der Tastatur
if (window.visualViewport) {
  const vv = window.visualViewport;
  const upd = () => {
    document.documentElement.style.setProperty('--vv-h', `${vv.height}px`);
    document.documentElement.style.setProperty('--vv-top', `${vv.offsetTop}px`);
  };
  vv.addEventListener('resize', upd);
  vv.addEventListener('scroll', upd);
  upd();
}

// Erkennungsergebnis erneut in Text umwandeln (mit Wörterbuch, falls eingeschaltet)
async function remodernize(ocrResult, book) {
  if (settings.spell) await spell.ready().catch((e) => logError('wortliste', e));
  return modernize(ocrResult, { flow: settings.flow, spell: settings.spell ? spell : null, learned: book ? learn.context(book) : null });
}

const mb = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);


// ---------- Textpositionen (unsichere Wörter, Markierungen, Wortrahmen) ----------
// text[a,b) wurde durch n Zeichen ersetzt: alle Positionsangaben der Seite nachziehen
function spliceSpans(page, a, b, n) {
  const d = n - (b - a);
  const keep = (u) => u[1] <= a || u[0] >= b;
  const mv = (u) => (u[0] >= b ? [u[0] + d, u[1] + d, ...u.slice(2)] : u);
  page.uncertain = (page.uncertain || []).filter(keep).map(mv);
  page.marks = (page.marks || []).filter(keep).map(mv);
  if (page.wmap) {
    const w = page.wmap.slice();
    for (let k = 0; k < w.length; k += 6) {
      const s0 = w[k], e0 = w[k + 1];
      if (e0 <= a && !(e0 === a && s0 === a)) continue;
      if (s0 >= b) { w[k] = s0 + d; w[k + 1] = e0 + d; continue; }
      w[k] = Math.min(s0, a);
      w[k + 1] = e0 >= b ? e0 + d : a + n;
    }
    page.wmap = w;
  }
}

// Unterschied zweier Texte als ein zusammenhängender Bereich: [a, b) im alten Text → n Zeichen
function textDiff(o, t) {
  const m = Math.min(o.length, t.length);
  let p = 0;
  while (p < m && o[p] === t[p]) p++;
  let q = 0;
  while (q < m - p && o[o.length - 1 - q] === t[t.length - 1 - q]) q++;
  return [p, o.length - q, t.length - q - p];
}

// Wortgrenzen um eine Position (Leerzeichen/Zeilenumbruch trennen)
function wordBounds(text, a, b = a) {
  while (a > 0 && !/\s/.test(text[a - 1])) a--;
  while (b < text.length && !/\s/.test(text[b])) b++;
  return [a, b];
}

// Rahmen im Seitenbild für einen Textbereich
function boxesFor(page, a, b) {
  const out = [], w = page.wmap || [];
  for (let k = 0; k < w.length; k += 6) if (w[k] < b && w[k + 1] > a) out.push(w.slice(k + 2, k + 6));
  return out;
}

// Bestätigte/geänderte Wörter nach erneuter Umwandlung wiederfinden
function reanchor(marks, oldText, newText) {
  const out = [];
  for (const m of marks || []) {
    const word = oldText.slice(m[0], m[1]);
    if (!word) continue;
    const guess = Math.round(m[0] * newText.length / Math.max(1, oldText.length));
    let best = -1, from = 0;
    for (;;) {
      const i = newText.indexOf(word, from);
      if (i < 0) break;
      if (best < 0 || Math.abs(i - guess) < Math.abs(best - guess)) best = i;
      from = i + 1;
    }
    if (best >= 0 && Math.abs(best - guess) < 400) out.push([best, best + word.length, m[2]]);
  }
  return out;
}

// Ergebnis einer (erneuten) Umwandlung übernehmen; bestätigte Wörter bleiben erhalten
function setConversion(page, r, { keepMarks = true } = {}) {
  const marks = keepMarks ? reanchor(page.marks, page.text || '', r.text) : [];
  const free = (u) => !marks.some((m) => m[0] < u[1] && u[0] < m[1]);
  Object.assign(page, { text: r.text, uncertain: r.uncertain.filter(free), headings: r.headings, wmap: r.wmap, warnings: r.warnings, marks });
}

// Gelerntes auf andere, unbearbeitete Seiten des Buchs anwenden
async function reapplyBook(book, exceptId, onlyWith = null) {
  let n = 0;
  for (const p of await db.listPages(book.id)) {
    if (p.id === exceptId || p.edited || p.status !== 'done' || !p.ocr) continue;
    if (onlyWith && !onlyWith.some((w) => learn.occurrences([p], w))) continue;
    const r = await remodernize(p.ocr, book);
    if (r.text === p.text && JSON.stringify(r.uncertain) === JSON.stringify(p.uncertain)) continue;
    setConversion(p, r);
    if (await db.savePage(p, { ifRevision: p.revision || 0 })) n++;
  }
  return n;
}

// Nach einer Korrektur: fragen, ob sie auch auf den übrigen Seiten gelten soll
async function offerApply(book, pageId, pairs) {
  if (!pairs.length) return;
  const pages = await db.listPages(book.id);
  const froms = pairs.map(([a]) => a);
  const n = froms.reduce((s, f) => s + learn.occurrences(pages, f, pageId), 0);
  if (!n) { toast('Gemerkt – gilt für neue Seiten dieses Buchs'); return; }
  const what = pairs.length === 1 ? `„${pairs[0][0]}“ → „${pairs[0][1]}“` : `${pairs.length} Korrekturen`;
  const ok = await ask({ title: 'Auch auf anderen Seiten?', message: `${what}: kommt noch ${n === 1 ? 'an 1 Stelle' : `an ${n} Stellen`} in diesem Buch vor. Dort ebenfalls korrigieren? (Seiten, die du von Hand bearbeitet hast, bleiben unverändert.)`,
    buttons: [{ label: 'Nur neue Seiten', value: false }, { label: 'Überall korrigieren', value: true, primary: true }] });
  if (!ok) return;
  const stop = busy('Wird übernommen …');
  try { const k = await reapplyBook(book, pageId, froms); toast(`${k} ${k === 1 ? 'Seite' : 'Seiten'} aktualisiert`); } finally { stop(); }
}

// Wischen nach links zeigt „Löschen“ (wie in iOS-Listen)
function swipeToDelete(list, onDelete) {
  let start = null, cur = null, dx = 0, horiz = null;
  const close = (li) => { if (li) { li.classList.remove('swiped'); li.querySelector('.swipe-body').style.transform = ''; } };
  list.addEventListener('touchstart', (e) => {
    const li = e.target.closest('li[data-swipe]');
    if (cur && cur !== li) close(cur);
    if (!li || e.target.closest('.swipe-del')) { start = null; return; }
    start = { x: e.touches[0].clientX, y: e.touches[0].clientY, open: li.classList.contains('swiped') };
    cur = li; dx = 0; horiz = null;
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    if (!start) return;
    const mx = e.touches[0].clientX - start.x, my = e.touches[0].clientY - start.y;
    if (horiz === null && Math.abs(mx) + Math.abs(my) > 8) horiz = Math.abs(mx) > Math.abs(my);
    if (!horiz) return;
    e.preventDefault();
    cur.classList.add('swiping');
    dx = Math.min(0, Math.max(-120, mx + (start.open ? -88 : 0)));
    const body = cur.querySelector('.swipe-body');
    body.style.transition = 'none';
    body.style.transform = `translateX(${dx}px)`;
  }, { passive: false });
  list.addEventListener('touchend', () => {
    if (!start || !cur) return;
    cur.classList.remove('swiping');
    const body = cur.querySelector('.swipe-body');
    body.style.transition = '';
    if (horiz && dx < -44) { cur.classList.add('swiped'); body.style.transform = 'translateX(-88px)'; }
    else if (horiz || start.open) close(cur);
    start = null;
  });
  // Antippen eines geöffneten Eintrags schließt ihn nur
  list.addEventListener('click', (e) => {
    const del = e.target.closest('.swipe-del');
    if (del) { e.preventDefault(); onDelete(del.closest('li[data-swipe]').dataset.swipe); return; }
    const li = e.target.closest('li.swiped');
    if (li) { e.preventDefault(); close(li); }
  }, true);
}

// ---------- Hilfsfunktionen ----------
let cleanup = [];
function onCleanup(fn) { cleanup.push(fn); }

function layout({ title, back, actions = '', body, cls = '' }) {
  $app.innerHTML = `
    <header class="bar">
      ${back ? `<a class="bar-btn back" href="${back}" aria-label="Zurück">‹</a>` : '<span class="bar-btn"></span>'}
      <h1>${esc(title)}</h1>
      <div class="bar-actions">${actions}</div>
    </header>
    <main class="content ${cls}">${body}</main>`;
  return $app.querySelector('main');
}

// Hinweise stapeln sich übereinander statt sich zu verdecken
function toastHost() {
  let h = document.getElementById('toasts');
  if (!h) { h = document.createElement('div'); h.id = 'toasts'; document.body.appendChild(h); }
  return h;
}

function toast(msg, ms = 2200) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  toastHost().appendChild(t);
  setTimeout(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, ms);
}

// Hinweis mit Aktionsknöpfen
function actionToast(msg, actions, ms = 8000) {
  const t = document.createElement('div');
  t.className = 'toast undo action';
  t.innerHTML = `<span>${esc(msg)}</span>${actions.map((a, i) => `<button data-i="${i}">${esc(a.label)}</button>`).join('')}`;
  toastHost().appendChild(t);
  setTimeout(() => t.classList.add('show'));
  const hide = () => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); };
  const timer = setTimeout(hide, ms);
  t.querySelectorAll('button').forEach((b) => { b.onclick = () => { clearTimeout(timer); hide(); actions[Number(b.dataset.i)].run(); }; });
}

// Hinweis mit „Rückgängig“-Knopf
function undoToast(msg, onUndo, ms = 5000) {
  document.querySelectorAll('.toast.undo').forEach((x) => x.remove());
  const t = document.createElement('div');
  t.className = 'toast undo';
  t.innerHTML = `<span>${esc(msg)}</span><button>Rückgängig</button>`;
  toastHost().appendChild(t);
  setTimeout(() => t.classList.add('show'));
  const hide = () => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); };
  const timer = setTimeout(hide, ms);
  t.querySelector('button').onclick = () => { clearTimeout(timer); hide(); onUndo(); };
}

function busy(msg) {
  const el = document.createElement('div');
  el.className = 'busy';
  el.innerHTML = `<div class="busy-box"><div class="spinner"></div><p>${esc(msg)}</p></div>`;
  document.body.appendChild(el);
  return () => el.remove();
}

function sheet(title, items) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'sheet-wrap';
    el.innerHTML = `<div class="sheet">
      ${title ? `<p class="sheet-title">${esc(title)}</p>` : ''}
      ${items.map((it, i) => `<button class="sheet-item ${it.danger ? 'danger' : ''}" data-i="${i}">${esc(it.label)}</button>`).join('')}
      <button class="sheet-item cancel" data-i="-1">Abbrechen</button></div>`;
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]');
      if (!b && e.target !== el) return;
      el.remove();
      const i = b ? Number(b.dataset.i) : -1;
      resolve(i >= 0 ? items[i].value : null);
    });
    document.body.appendChild(el);
  });
}

// Eigener Dialog mit klar beschrifteten Knöpfen (statt „OK/Abbrechen“ der Systemdialoge)
// Ergebnis: Wert des gewählten Knopfs (bei Eingabefeld: { value, text }) oder null.
function ask({ title, message = '', input = null, media = null, focus = true, compact = false, buttons = [{ label: 'OK', value: true, primary: true }] }) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'dialog-wrap';
    el.innerHTML = `<form class="dialog ${compact ? 'dialog-compact' : ''}" novalidate><div class="dialog-context">
      ${title ? `<h3>${esc(title)}</h3>` : ''}
      ${message ? `<p>${esc(message)}</p>` : ''}</div>
      ${input ? `<input class="dialog-input" value="${esc(input.value || '')}" placeholder="${esc(input.placeholder || '')}"
        ${input.numeric ? 'inputmode="numeric" pattern="[0-9]*"' : ''} enterkeyhint="done" autocomplete="off">` : ''}
      <div class="dialog-buttons ${buttons.length > 2 ? 'stacked' : ''}">
        ${buttons.map((b, i) => `<button type="button" data-i="${i}" class="btn ${b.danger ? 'danger' : ''}">${esc(b.label)}</button>`).join('')}
      </div></form>`;
    const form = el.querySelector('form');
    const field = el.querySelector('.dialog-input');
    // primary: true = immer hervorgehoben; 'same' / 'changed' = nur solange das
    // Eingabefeld unverändert bzw. geändert ist (der hervorgehobene Knopf ist
    // immer der, den man in dieser Lage drücken will)
    const initial = field ? field.value.trim() : '';
    const current = () => {
      const changed = field && field.value.trim() !== initial;
      return buttons.find((b) => b.primary === true || b.primary === (changed ? 'changed' : 'same')) || null;
    };
    const paint = () => {
      const cur = current();
      el.querySelectorAll('.dialog-buttons .btn').forEach((btn) => btn.classList.toggle('primary', buttons[Number(btn.dataset.i)] === cur));
    };
    paint();
    if (field) field.addEventListener('input', paint);
    if (media) form.querySelector('.dialog-context').prepend(media);
    const done = (b) => {
      el.remove();
      if (!b || b.value == null) return resolve(null);
      resolve(field ? { value: b.value, text: field.value.trim() } : b.value);
    };
    form.onsubmit = (e) => { e.preventDefault(); const cur = current(); if (cur) done(cur); };
    el.querySelectorAll('.dialog-buttons .btn').forEach((btn) => { btn.onclick = () => done(buttons[Number(btn.dataset.i)]); });
    el.addEventListener('click', (e) => { if (e.target === el) done(null); });
    document.body.appendChild(el);
    if (field && focus) { field.focus(); field.select(); }
  });
}
const CANCEL = { label: 'Abbrechen', value: null };

function pickFiles({ camera = false, multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (camera) input.capture = 'environment';
    if (multiple) input.multiple = true;
    input.style.display = 'none';
    input.addEventListener('change', () => {
      resolve([...input.files]);
      input.remove();
    });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.appendChild(input);
    input.click();
  });
}

function pageName(p) {
  if (p.label) return `Seite ${p.label}`;
  return p.status === 'done' ? `Ohne Seitenzahl (Scan ${p.order})` : `Neue Seite (Scan ${p.order})`;
}

// Sortierung nach gedruckter Seitenzahl. Seiten ohne Zahl folgen der Seite, die davor gescannt wurde.
function sortPages(pages) {
  const byScan = pages.filter((p) => !p.betterOf).sort((a, b) => a.order - b.order);
  const key = new Map();
  let last = 0;
  byScan.forEach((p, i) => {
    const n = /^\d+$/.test(p.label || '') ? Number(p.label) : NaN;
    if (!Number.isNaN(n)) { last = n; key.set(p.id, n); } else key.set(p.id, last + 0.001 * (i + 1));
  });
  return [...pages].sort((a, b) => key.get(a.id) - key.get(b.id) || a.order - b.order);
}

// Fehlende und doppelte Seitenzahlen
function pageGaps(pages) {
  const nums = pages.map((p) => (/^\d+$/.test(p.label || '') ? Number(p.label) : null)).filter((n) => n != null);
  if (nums.length < 2) return { missing: [], dupes: [] };
  const seen = new Map();
  for (const n of nums) seen.set(n, (seen.get(n) || 0) + 1);
  const min = Math.min(...nums), max = Math.max(...nums);
  const missing = [];
  for (let n = min; n <= max; n++) if (!seen.has(n)) missing.push(n);
  const dupes = [...seen].filter(([, c]) => c > 1).map(([n]) => n);
  return { missing, dupes, min, max };
}

function ranges(nums) {
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(i === j ? `${nums[i]}` : `${nums[i]}–${nums[j]}`);
    i = j;
  }
  return out.join(', ');
}

function snippet(text, n = 90) {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function norm(s) {
  return (s || '').toLowerCase().replace(/ß/g, 'ss').replace(/ſ/g, 's');
}

function statusBadge(p, progress) {
  switch (p.status) {
    case 'queued': return '<span class="badge wait">Wartet</span>';
    case 'processing': return `<span class="badge run">Erkenne … ${progress != null ? Math.round(progress * 100) + ' %' : ''}</span>`;
    case 'error': return '<span class="badge err">Fehler</span>';
    default: {
      const open = (p.uncertain || []).length;
      return open ? `<span class="badge open">${open} offen</span>` : '<span class="badge ok">✓ geprüft</span>';
    }
  }
}
const isChecked = (p) => p.status === 'done' && !(p.uncertain || []).length;

// Kopieren mit Ausweichlösung: Gelingt der direkte Zugriff auf die Zwischenablage nicht
// (Safari erlaubt ihn nur unmittelbar nach einem Tippen), wird der Text markiert angezeigt.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Text kopiert');
  } catch (e) {
    showTextFallback(text, 'Text ist markiert – tippe auf „Kopieren“ im Menü.');
  }
}

function showTextFallback(text, hint) {
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet"><p class="sheet-title">${esc(hint)}</p>
    <textarea class="fallback-text" readonly>${esc(text)}</textarea>
    <button class="sheet-item cancel">Schließen</button></div>`;
  el.querySelector('.cancel').onclick = () => el.remove();
  document.body.appendChild(el);
  const ta = el.querySelector('textarea');
  ta.focus();
  ta.setSelectionRange(0, text.length);
}

async function share({ title, text, asFile, blob = null, ext = 'txt' }) {
  try {
    if (asFile || blob) {
      const file = new File([blob || text], `${title.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`, { type: blob ? blob.type : 'text/plain' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title });
        return;
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return;
    }
    if (navigator.share) {
      await navigator.share({ title, text });
    } else {
      await navigator.clipboard.writeText(text);
      toast('In die Zwischenablage kopiert');
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    logError('share', e);
    showTextFallback(text, 'Teilen hat nicht geklappt – der Text ist markiert und kann kopiert werden.');
  }
}

async function bookText(book, pages) {
  const parts = [book.title, ''];
  for (const p of pages) {
    if (p.status !== 'done') continue;
    if (settings.pageMarkers) parts.push(`[${pageName(p)}]`);
    parts.push(p.text || '', '');
  }
  return parts.join('\n').trim() + '\n';
}

// Bereiche der Überschriften im Text: Absatz, der genau einer erkannten Überschrift entspricht
function headingRanges(text, headings = []) {
  const out = [];
  for (const h of headings || []) {
    if (!h) continue;
    let from = 0;
    for (;;) {
      const i = text.indexOf(h, from);
      if (i < 0) break;
      const end = i + h.length;
      if ((i === 0 || text.slice(Math.max(0, i - 2), i) === '\n\n' || text[i - 1] === '\n') && (end === text.length || text[end] === '\n')) {
        out.push([i, end]);
        break;
      }
      from = i + 1;
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function highlight(text, { uncertain = [], marks = [], query = '', headings = [] } = {}) {
  // Einfüge-Ereignisse: Überschriften umschließen ggf. markierte Wörter
  const ev = [];
  for (const [a, b] of headingRanges(text, headings)) { ev.push([a, 1, '<strong class="hd">']); ev.push([b, -1, '</strong>']); }
  if (settings.markUncertain && uncertain.length && Array.isArray(uncertain[0])) {
    let pos = 0;
    for (const [i, u] of uncertain.entries()) {
      const [a, b] = u;
      if (a < pos || b > text.length) continue;
      const raw = u[2];
      ev.push([a, 2, `<mark class="unsure" data-u="${i}"${raw ? ` data-raw="${esc(raw)}"` : ''}>`]);
      ev.push([b, -2, '</mark>']);
      pos = b;
    }
  }
  if (settings.markUncertain) {
    for (const [a, b, kind] of marks || []) {
      if (b > text.length || a >= b) continue;
      ev.push([a, 2, `<mark class="${kind === 'fix' ? 'fixed' : 'ok'}">`]);
      ev.push([b, -2, '</mark>']);
    }
  }
  // Schließen vor Öffnen; außen (Überschrift) zuerst öffnen, zuletzt schließen
  const rank = { '-2': 0, '-1': 1, 1: 2, 2: 3 };
  ev.sort((x, y) => x[0] - y[0] || rank[x[1]] - rank[y[1]]);
  let html = '', pos = 0;
  for (const [at, , tag] of ev) { html += esc(text.slice(pos, at)) + tag; pos = at; }
  html += esc(text.slice(pos));
  if (query) {
    const q = esc(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    html = html.replace(new RegExp(`(${q})(?![^<]*>)`, 'giu'), '<mark class="hit">$1</mark>');
  }
  return html;
}

// ---------- Ansichten ----------
async function viewHome() {
  const last = localStorage.getItem('lastBook');
  const lastBook = last ? await db.getBook(last) : null;
  const reminder = await backupReminder();
  const main = layout({
    title: 'Werkzeugkasten',
    actions: '<a class="bar-btn" href="#/settings" aria-label="Einstellungen">⚙︎</a>',
    body: `
      ${!isStandalone() && !/^(localhost|127\.)/.test(location.hostname) ? `<div class="notice">
        <b>Bitte als App installieren:</b> Tippe unten auf <b>Teilen</b> → <b>„Zum Home-Bildschirm“</b> und öffne die App
        danach nur noch über das neue Symbol. In Safari gespeicherte Daten sind dort nicht sichtbar und
        können nach 7 Tagen ohne Nutzung gelöscht werden.</div>` : ''}
      ${ocr.recoveredFromCrash ? `<div class="notice">Die App wurde während der Texterkennung von iOS beendet
        (vermutlich Speichermangel). Zur Sicherheit wird jetzt nur noch ein Rechenkern genutzt – einstellbar unter ⚙︎.
        Unterbrochene Seiten werden automatisch fortgesetzt.</div>` : ''}
      ${reminder}
      ${lastBook ? `<a class="btn primary block continue" href="#/book/${lastBook.id}">📖 Weiter mit „${esc(lastBook.title)}“</a>` : ''}
      <div class="tiles">
        <a class="tile" href="#/scanner">
          <span class="tile-icon">📖</span>
          <span class="tile-title">Fraktur-Scanner</span>
          <span class="tile-sub">Bücher fotografieren &amp; Text erkennen</span>
        </a>
        <div class="tile tile-empty">
          <span class="tile-icon">＋</span>
          <span class="tile-title">Weitere Werkzeuge</span>
          <span class="tile-sub">folgen später</span>
        </div>
      </div>`,
  });
  wireBackupReminder(main);
  return main;
}

async function viewScanner() {
  const books = await db.listBooks();
  const pages = await db.allPages();
  const count = {};
  for (const p of pages) count[p.bookId] = (count[p.bookId] || 0) + 1;
  const reminder = await backupReminder();
  const main = layout({
    title: 'Fraktur-Scanner',
    back: '#/',
    actions: '<a class="bar-btn" href="#/search" aria-label="Suchen">⌕</a>',
    body: `
      ${reminder}
      <button class="btn primary block" data-action="new-book">＋ Neues Buch</button>
      ${books.length ? `<ul class="list">${books.map((b) => `
        <li><a href="#/book/${b.id}">
          <span class="li-title">${esc(b.title)}</span>
          <span class="li-sub">${count[b.id] || 0} Seiten · ${new Date(b.updatedAt).toLocaleDateString('de-DE')}</span>
        </a></li>`).join('')}</ul>`
        : '<p class="empty">Noch keine Bücher. Lege ein Buch an und fotografiere die erste Seite.</p>'}`,
  });
  wireBackupReminder(main);
  main.querySelector('[data-action="new-book"]').onclick = async () => {
    const r = await ask({ title: 'Neues Buch', message: 'Wie heißt das Buch?', input: { placeholder: 'z. B. Kochbuch der Großmutter' },
      buttons: [CANCEL, { label: 'Anlegen', value: 'ok', primary: true }] });
    if (!r || !r.text) return;
    const b = await db.createBook(r.text);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    location.hash = `#/book/${b.id}`;
  };
}

async function viewBook(id) {
  const book = await db.getBook(id);
  if (!book) { location.hash = '#/scanner'; return; }
  localStorage.setItem('lastBook', id);
  const main = layout({
    title: book.title,
    back: '#/scanner',
    actions: '<button class="bar-btn" data-action="menu" aria-label="Mehr">⋯</button>',
    body: `
      <div class="btn-row">
        <button class="btn primary" data-action="camera">📷 Seite fotografieren</button>
        <button class="btn" data-action="library">🖼 Aus Fotos</button>
      </div>
      <div class="search-inline"><input type="search" placeholder="In diesem Buch suchen" data-role="filter"></div>
      <div data-role="gaps"></div>
      <a class="btn block review-btn" data-role="review" hidden>🔍 Unsichere Stellen prüfen</a>
      <p class="queue-status" data-role="queue"></p>
      <button class="btn block" data-action="recover-captures" hidden>Offene Aufnahmen</button>
      <ul class="list pages" data-role="pages"></ul>`,
  });

  const $pages = main.querySelector('[data-role="pages"]');
  const $filter = main.querySelector('[data-role="filter"]');
  const $gaps = main.querySelector('[data-role="gaps"]');
  let pages = [];

  async function render() {
    pages = sortPages(await db.listPages(id, { metadataOnly: true }));
    const waiting = pages.filter((p) => p.status === 'queued' || p.status === 'processing').length;
    main.querySelector('[data-role="queue"]').innerHTML = waiting
      ? `<span class="spinner small"></span> ${waiting} ${waiting === 1 ? 'Seite wird' : 'Seiten werden'} erkannt – du kannst währenddessen weiterscannen.` : '';
    const g = pageGaps(pages);
    const done = pages.filter((p) => p.status === 'done');
    const checked = done.filter(isChecked).length;
    const openSpots = done.reduce((s, p) => s + (p.uncertain || []).length, 0);
    const $rev = main.querySelector('[data-role="review"]');
    $rev.hidden = !openSpots;
    $rev.href = `#/review/${id}`;
    $rev.textContent = `🔍 ${openSpots} unsichere ${openSpots === 1 ? 'Stelle' : 'Stellen'} prüfen`;
    const prog = done.length ? `<div class="progress" title="geprüft"><span style="width:${Math.round(100 * checked / done.length)}%"></span></div>
        <small>${checked} von ${done.length} Seiten geprüft</small>` : '';
    $gaps.innerHTML = g.min != null || done.length ? `<div class="gaps">
        ${g.min != null ? `<b>Seiten ${g.min}–${g.max}</b> · ` : ''}${pages.length} gescannt
        ${g.min == null ? '' : g.missing.length ? `<br>Es fehlen noch: ${esc(ranges(g.missing))}` : '<br>Keine Lücken ✓'}
        ${g.dupes.length ? `<br><span class="warn">Doppelt: ${esc(ranges(g.dupes))}</span>` : ''}
        ${prog}
      </div>` : '';
    const q = norm($filter.value.trim());
    const shown = q ? pages.filter((p) => norm(p.text).includes(q)) : pages;
    if (!pages.length) {
      $pages.innerHTML = `<li class="howto"><b>So geht's</b><ol>
        <li>Buch flach hinlegen, für gutes Licht sorgen (kein Schatten vom Handy).</li>
        <li><b>📷 Seite fotografieren</b> – eine Seite pro Foto, möglichst von oben.</li>
        <li>Ecken prüfen, dann <b>✓ Nächste Seite</b>. Die Kamera öffnet sich sofort wieder.</li>
        <li>Der Text wird im Hintergrund erkannt. Gelbe Wörter antippen und korrigieren.</li>
      </ol><small>Du kannst jederzeit aufhören und an einem anderen Tag weitermachen – fehlende Seiten zeigt die App an.</small></li>`;
      return;
    }
    $pages.innerHTML = shown.map((p) => `
      <li data-page="${p.id}" data-swipe="${p.id}" class="swipe"><button class="swipe-del" aria-label="Löschen">Löschen</button>
        <a class="swipe-body" href="#/page/${p.id}${q ? `?q=${encodeURIComponent($filter.value.trim())}` : ''}">
        <span class="li-title">${esc(pageName(p))} ${statusBadge(p, ocr.progressOf(p.id))}</span>
        <span class="li-sub">${p.status === 'done' ? esc(snippet(p.text)) || '<i>kein Text erkannt</i>' : p.status === 'error' ? esc(p.error || '') : '&nbsp;'}</span>
      </a></li>`).join('') || '<li class="empty">Keine Treffer.</li>';
    if (!localStorage.getItem('swipeHint') && pages.length >= 2) {
      $pages.insertAdjacentHTML('beforebegin', '<p class="muted small-hint" data-role="hint">Tipp: Seite nach links wischen zum Löschen.</p>');
      localStorage.setItem('swipeHint', '1');
    }
  }
  const recovery = main.querySelector('[data-action="recover-captures"]');
  const refreshRecovery = async () => { recovery.hidden = !(await db.listCaptures(id)).length; };
  recovery.onclick = () => recoverCaptures(id);
  window.addEventListener('capture-state', refreshRecovery);
  onCleanup(() => window.removeEventListener('capture-state', refreshRecovery));
  await Promise.all([render(), refreshRecovery()]);
  $filter.oninput = render;
  swipeToDelete($pages, async (pageId) => {
    const p = await db.getPage(pageId);
    if (!p) return;
    await db.deletePage(pageId);
    await render();
    undoToast(`${pageName(p)} gelöscht`, async () => { await db.savePage(p); if (p.status === 'queued') ocr.kick(); await render(); });
  });

  onCleanup(ocr.onUpdate((ev) => {
    if (ev.type === 'progress') {
      const li = $pages.querySelector(`[data-page="${ev.pageId}"] .badge`);
      if (li) li.textContent = `Erkenne … ${Math.round(ev.progress * 100)} %`;
    } else if (ev.bookId === id || ev.type === 'idle') {
      render();
    }
  }));

  main.querySelector('[data-action="camera"]').onclick = async () => {
    if (settings.liveCamera && liveCameraAvailable() && canScanOffThread()) { location.hash = `#/camera/${id}`; return; }
    const files = await pickFiles({ camera: true });
    if (files.length) startCrop(id, files, true);
  };
  main.querySelector('[data-action="library"]').onclick = async () => {
    const files = await pickFiles({ multiple: true });
    if (files.length) startCrop(id, files, false);
  };
  $app.querySelector('[data-action="menu"]').onclick = async () => {
    // Text vorab zusammenstellen: Teilen/Kopieren muss direkt nach dem Tippen passieren (Safari)
    const allP = sortPages(await db.listPages(id));
    const text = await bookText(book, allP);
    const withImg = allP.filter((p) => p.status === 'done' && p.image);
    const imgBytes = withImg.reduce((s, p) => s + (p.image.size || 0), 0);
    const choice = await sheet(book.title, [
      { label: 'Ganzes Buch teilen (Notizen, Pages …)', value: 'share' },
      { label: 'Als Word-Datei für Pages (mit Überschriften)', value: 'docx' },
      { label: 'Als Textdatei teilen / sichern', value: 'file' },
      { label: 'Als HTML-Datei teilen', value: 'html' },
      { label: 'Drucken / als PDF sichern', value: 'print' },
      { label: 'OCR-Buchprofil', value: 'profile' },
      { label: 'Text kopieren', value: 'copy' },
      { label: settings.pageMarkers ? 'Seitenangaben im Export: an' : 'Seitenangaben im Export: aus', value: 'markers' },
      { label: `Gelernte Korrekturen (${learn.count(book)})`, value: 'learned' },
      ...(allP.some((p) => !p.label && p.status === 'done') ? [{ label: `Seitenzahlen suchen (${allP.filter((p) => !p.label && p.status === 'done').length} ohne Zahl)`, value: 'pnum' }] : []),
      ...(imgBytes ? [{ label: `Speicher freigeben (Seitenbilder: ${mb(imgBytes)})`, value: 'dropImages' }] : []),
      { label: 'Umbenennen', value: 'rename' },
      { label: 'Buch löschen', value: 'delete', danger: true },
    ]);
    if (!choice) return;
    if (choice === 'markers') {
      settings.pageMarkers = !settings.pageMarkers; saveSettings();
      toast(settings.pageMarkers ? 'Seitenangaben werden mit exportiert' : 'Export ohne Seitenangaben');
      return;
    }
    if (choice === 'learned') { location.hash = `#/learned/${id}`; return; }
    if (choice === 'pnum') {
      const n = await findMissingPageNumbers(id);
      toast(n ? `${n} ${n === 1 ? 'Seitenzahl' : 'Seitenzahlen'} gefunden` : 'Keine weiteren Seitenzahlen gefunden – bitte von Hand eintragen (Seite → ⋯ → Seitenzahl ändern)', 3500);
      route();
      return;
    }
    if (choice === 'dropImages') {
      const checked = withImg.filter(isChecked);
      const cBytes = checked.reduce((s, p) => s + (p.image.size || 0), 0);
      const which = await sheet(`Seitenbilder: ${withImg.length} ${withImg.length === 1 ? 'Seite' : 'Seiten'}, ${mb(imgBytes)}`, [
        ...(checked.length ? [{ label: `Bilder geprüfter Seiten löschen (${checked.length} · ${mb(cBytes)})`, value: 'checked' }] : []),
        { label: `Alle Seitenbilder löschen (${mb(imgBytes)})`, value: 'all', danger: true },
      ]);
      if (!which) return;
      const list = which === 'checked' ? checked : withImg;
      if (!(await ask({ title: which === 'checked' ? 'Bilder geprüfter Seiten löschen?' : 'Alle Seitenbilder löschen?',
        message: `${list.length} ${list.length === 1 ? 'Bild' : 'Bilder'}, ${mb(list.reduce((s, p) => s + (p.image.size || 0), 0))}. Der Text bleibt erhalten. Ohne Bild gibt es keinen Bildausschnitt und kein Seitenbild mehr, und die Seite kann nicht neu erkannt werden.`,
        buttons: [CANCEL, { label: 'Löschen', value: true, danger: true }] }))) return;
      for (const p of list) { const f = await db.getPage(p.id); if (f && f.image) { delete f.image; delete f.original; await db.savePage(f, { ifRevision: f.revision || 0 }); } }
      toast(`${list.length} ${list.length === 1 ? 'Seitenbild' : 'Seitenbilder'} gelöscht`);
      return;
    }
    if (choice === 'rename') {
      const r = await ask({ title: 'Buch umbenennen', input: { value: book.title }, buttons: [CANCEL, { label: 'Speichern', value: 'ok', primary: true }] });
      if (r && r.text) { book.title = r.text; await db.saveBook(book); route(); }
      return;
    }
    if (choice === 'delete') {
      if (await ask({ title: 'Buch löschen?', message: `„${book.title}“ wird mit allen Seiten gelöscht. Das kann nicht rückgängig gemacht werden.`,
        buttons: [CANCEL, { label: 'Löschen', value: true, danger: true }] })) {
        await db.deleteBook(id);
        location.hash = '#/scanner';
      }
      return;
    }
    if (choice === 'profile') {
      const profile = await sheet('OCR-Buchprofil', [
        { label: 'Automatisch (Fließtext und Spalten)', value: 'auto' },
        { label: 'Fließtext (keine automatische Spaltentrennung)', value: 'prose' },
        { label: 'Kochbuch und Glossar', value: 'cookbook' },
      ]);
      if (profile) { book.ocrProfile = profile; await db.saveBook(book); }
      return;
    }
    if (choice === 'html' || choice === 'print') {
      const pages = allP.filter((p) => p.status === 'done').map((p) => ({
        name: settings.pageMarkers ? pageName(p) : '', text: p.text, headings: p.headings,
      }));
      if (choice === 'html') share({ title: book.title, blob: new Blob([bookHtml(book.title, pages)], { type: 'text/html' }), ext: 'html' });
      else {
        document.querySelectorAll('.print-book').forEach((el) => el.remove());
        const panel = document.createElement('article');
        panel.className = 'print-book';
        const clean = new DOMParser().parseFromString(bookHtml(book.title, pages), 'text/html');
        panel.append(...clean.body.children);
        document.body.appendChild(panel);
        const remove = () => panel.remove();
        window.addEventListener('afterprint', remove, { once: true });
        window.print();
      }
      return;
    }
    if (choice === 'docx') {
      const blob = bookDocx(book.title, allP.filter((p) => p.status === 'done').map((p) => ({ name: pageName(p), text: p.text, headings: p.headings })), { pageMarkers: settings.pageMarkers });
      share({ title: book.title, blob, ext: 'docx' });
    } else if (choice === 'copy') {
      copyText(text);
    } else {
      share({ title: book.title, text, asFile: choice === 'file' });
    }
  };
}

// ---------- Seitenzahlen nachträglich suchen ----------
// Für Seiten ohne Seitenzahl (z. B. Zahl in der Kopfzeile, die ältere Versionen nicht erkannten).
// Unbearbeitete Seiten verlieren dabei auch die Kopfzeile im Text.
async function findMissingPageNumbers(bookId = null) {
  let found = 0;
  const books = new Map((await db.listBooks()).map((b) => [b.id, b]));
  const rest = []; // ohne Zahl im erkannten Text: freistehende Zahl am Rand im Seitenbild suchen
  for (const p of await db.allPages()) {
    if ((bookId && p.bookId !== bookId) || p.label || p.status !== 'done' || !p.ocr || p.betterOf) continue;
    const r = extractPageNumber(p.ocr);
    if (r.number == null) { if (p.image) rest.push(p.id); continue; }
    p.label = String(r.number);
    if (!p.edited) {
      p.ocr = r.ocr;
      setConversion(p, await remodernize(p.ocr, books.get(p.bookId)));
    }
    await db.savePage(p, { keepTime: true });
    found++;
  }
  if (rest.length) {
    while (ocr.isBusy()) await new Promise((r) => setTimeout(r, 2000)); // laufende Erkennung abwarten
    const pages = (await Promise.all(rest.map((id) => db.getPage(id)))).filter((p) => p && !p.label && p.image);
    await ocr.marginNumbers(pages, async (p, n) => {
      if (n == null) return;
      const f = await db.getPage(p.id);
      if (!f || f.label) return;
      f.label = String(n);
      await db.savePage(f, { keepTime: true });
      found++;
    });
  }
  return found;
}

// ---------- Fehlerprotokoll ----------
function viewLog() {
  const log = readLog();
  const text = log.length
    ? log.map((l) => `${l.t} [${l.where}] ${l.msg}${l.stack ? '\n   ' + l.stack : ''}`).join('\n\n')
    : 'Keine Fehler protokolliert.';
  const main = layout({ title: 'Fehlerprotokoll', back: '#/settings', body: `
    <div class="btn-row"><button class="btn" data-action="copy">Kopieren</button><button class="btn" data-action="clear">Leeren</button></div>
    <pre class="log-text">${esc(text)}</pre>` });
  main.querySelector('[data-action="copy"]').onclick = () => copyText(`Werkzeugkasten ${APP_VERSION}\n${navigator.userAgent}\n\n${text}`);
  main.querySelector('[data-action="clear"]').onclick = () => { clearLog(); route(); };
}

// ---------- Datensicherung ----------
async function runBackup() {
  const mode = await sheet('Datensicherung erstellen', [
    { label: 'Komplettsicherung als ZIP (mit gespeicherten Bildern)', value: 'full' },
    { label: 'Schnellsicherung als ZIP (Texte und Korrekturen)', value: 'quick' },
    { label: 'Altes JSON-Format (ohne Bilder)', value: 'json' },
  ]);
  if (!mode) return;
  const stop = busy('Sicherung wird erstellt …');
  try {
    const blob = mode === 'json' ? new Blob([JSON.stringify(await db.exportAll())], { type: 'application/json' })
      : await makeBackup(await db.snapshot({ includeImages: mode === 'full' }),
        { settings: { ...settings, ocrWorkers: ocr.WORKERS }, evidence: mode === 'full' });
    stop();
    if (!await ask({ title: 'Sicherung bereit', message: `${mb(blob.size)} · Im Teilen-Menü „In Dateien sichern“ auswählen.`,
      buttons: [CANCEL, { label: 'Datei teilen / speichern', value: true, primary: true }] })) return;
    const file = new File([blob], `Werkzeugkasten-Sicherung-${new Date().toISOString().slice(0, 10)}.${mode === 'json' ? 'json' : 'zip'}`, { type: blob.type });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: file.name });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = file.name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    localStorage.setItem('lastBackup', String(Date.now()));
  } catch (e) {
    if (e.name !== 'AbortError') {
      logError('backup', e);
      stop();
      await ask({ title: 'Sicherung fehlgeschlagen', message: String(e.message || e) });
    }
  } finally { stop(); }
}

async function restoreBackup(file) {
  const stop = busy('Sicherung wird geprüft …');
  try {
    const data = await readBackup(file);
    stop();
    const all = await sheet('Wiederherstellung', [
      { label: `Alle Bücher (${data.books.length})`, value: 'all' },
      { label: 'Einzelnes Buch auswählen', value: 'one' },
    ]);
    if (!all) return;
    const id = all === 'one' ? await sheet('Buch auswählen', data.books.map((b) => ({ label: b.title, value: b.id }))) : null;
    if (all === 'one' && !id) return;
    const selected = id ? data.pages.filter((p) => p.bookId === id) : data.pages;
    const count = selected.filter((p) => p.image).length;
    const pending = (data.captures || []).filter((c) => !id || c.bookId === id).length;
    if (!await ask({ title: 'Sicherung übernehmen?', message: `${selected.length} Seiten · ${count} Seitenbilder · ${pending} offene Aufnahmen. Neuere lokale Seiten und vorhandene Bilder haben Vorrang.`,
      buttons: [CANCEL, { label: 'Zusammenführen', value: true, primary: true }] })) return;
    const saving = busy('Sicherung wird übernommen …');
    let stats;
    try { stats = await db.importAll(data, { bookIds: id ? [id] : null }); } finally { saving(); }
    if (!id && data.settings && await ask({ title: 'Auch die App-Einstellungen übernehmen?',
      buttons: [CANCEL, { label: 'Übernehmen', value: true, primary: true }] })) {
      for (const key of Object.keys(settings)) {
        const value = data.settings[key];
        if (typeof value !== typeof settings[key]) continue;
        if (typeof value === 'boolean' || (key === 'textSize' && [15, 18, 21, 25].includes(value)) ||
            (key === 'ocrQuality' && ['fast', 'balanced', 'quality'].includes(value))) settings[key] = value;
      }
      if ([1, 2].includes(data.settings.ocrWorkers)) ocr.setWorkers(data.settings.ocrWorkers);
      saveSettings();
    }
    toast(`${stats.imported} Seiten übernommen · ${stats.kept} vorhandene behalten`);
    ocr.kick().catch((e) => logError('ocr', e));
    route();
  } catch (e) {
    stop();
    logError('restore', e);
    await ask({ title: 'Wiederherstellen fehlgeschlagen', message: String(e.message || e) });
  } finally { stop(); }
}

// Erinnerung, wenn ungesicherte Seiten zusammenkommen
async function backupReminder() {
  const pages = (await db.allPages({ metadataOnly: true })).filter((p) => p.status === 'done' && !p.betterOf);
  if (!pages.length) return '';
  const last = Number(localStorage.getItem('lastBackup') || 0);
  if (Number(localStorage.getItem('backupSnooze') || 0) > Date.now()) return '';
  const fresh = pages.filter((p) => (p.updatedAt || 0) > last).length;
  const days = last ? Math.floor((Date.now() - last) / 86400000) : 0;
  const due = last ? fresh > 0 && (days >= 14 || fresh >= 50) : pages.length >= 10;
  if (!due) return '';
  return `<div class="notice backup-note" data-role="backup-note">
    <b>💾 Sicherung empfohlen</b><br>
    ${fresh} ${fresh === 1 ? 'Seite ist' : 'Seiten sind'} noch nicht gesichert${last ? ` – letzte Sicherung vor ${days} ${days === 1 ? 'Tag' : 'Tagen'}` : ' – es gibt noch keine Sicherung'}.
    Die Daten liegen nur auf diesem iPhone.
    <div class="btn-row"><button class="btn" data-action="backup-later">Später</button><button class="btn primary" data-action="backup-now">Jetzt sichern</button></div>
  </div>`;
}
function wireBackupReminder(main) {
  const note = main.querySelector('[data-role="backup-note"]');
  if (!note) return;
  note.querySelector('[data-action="backup-now"]').onclick = async () => { await runBackup(); route(); };
  note.querySelector('[data-action="backup-later"]').onclick = () => { localStorage.setItem('backupSnooze', String(Date.now() + 3 * 86400000)); note.remove(); };
}

// ---------- Mehrere Fotos einer Seite: das bessere Ergebnis behalten ----------
const unsureOf = (p) => (p.uncertain || []).length;
// Bewertung: sicher erkannte Wörter zählen, unsichere doppelt abziehen
function pageScore(p) {
  const words = (p.text || '').split(/\s+/).filter(Boolean).length;
  return words - 3 * unsureOf(p);
}

// Ergebnis von „neu“ in die Seite „alt“ übernehmen (Seite, Position und Seitenzahl bleiben)
async function adoptResult(oldP, newP) {
  const before = { ...oldP };
  for (const k of ['ocr', 'text', 'uncertain', 'headings', 'wmap', 'image', 'imgPacked', 'regions', 'ms']) {
    if (newP[k] === undefined) delete oldP[k]; else oldP[k] = newP[k];
  }
  Object.assign(oldP, { marks: [], edited: false, status: 'done' });
  if (!oldP.label && newP.label) oldP.label = newP.label;
  delete oldP.betterOf;
  await db.savePage(oldP);
  await db.deletePage(newP.id);
  bitmaps.delete(oldP.id);
  return async () => { await db.savePage(before); await db.savePage(newP); bitmaps.delete(oldP.id); };
}

// Neues Foto (newP) gegen vorhandene Seite (oldP) abwägen
async function keepBetter(newP, oldP) {
  const a = pageScore(newP), b = pageScore(oldP);
  const rerender = () => { if (location.hash.includes(oldP.id) || location.hash.startsWith('#/book/')) route(); };
  if (a <= b) {
    await db.deletePage(newP.id);
    toast(`Bisheriges Ergebnis ist besser (${unsureOf(oldP)} statt ${unsureOf(newP)} unsichere Stellen) – bleibt.`, 3500);
    rerender();
    return false;
  }
  if (oldP.edited || (oldP.marks || []).length) {
    const ok = await ask({ title: 'Neues Foto ist besser',
      message: `${unsureOf(newP)} statt ${unsureOf(oldP)} unsichere Stellen. Übernehmen? Deine Korrekturen auf dieser Seite gehen dabei verloren.`,
      buttons: [{ label: 'Bisheriges behalten', value: false }, { label: 'Übernehmen', value: true, primary: true }] });
    if (!ok) { await db.deletePage(newP.id); rerender(); return false; }
  }
  const nu = unsureOf(newP), ou = unsureOf(oldP);
  const undo = await adoptResult(oldP, newP);
  undoToast(`Neues Foto übernommen: ${nu} statt ${ou} unsichere Stellen`, async () => { await undo(); route(); });
  rerender();
  return true;
}

// Zweitfoto fertig erkannt -> entscheiden
async function resolveCandidate(cand) {
  const target = await db.getPage(cand.betterOf);
  if (!target) { delete cand.betterOf; await db.savePage(cand); return; }
  if (cand.status === 'error') { await db.deletePage(cand.id); toast('Das zweite Foto konnte nicht erkannt werden.'); return; }
  await keepBetter(cand, target);
}

// Noch ein Foto einer Seite aufnehmen
async function anotherPhoto(page) {
  const how = await sheet('Noch ein Foto dieser Seite – das bessere Ergebnis wird behalten', [
    { label: '📷 Foto aufnehmen', value: 'camera' },
    { label: '🖼 Aus Fotos wählen', value: 'library' },
  ]);
  if (!how) return;
  const files = await pickFiles({ camera: how === 'camera' });
  if (files.length) startCrop(page.bookId, files.slice(0, 1), false, { betterOf: page.id, returnTo: `#/page/${page.id}` });
}

// ---------- Aufnahme lokal sichern und verarbeiten ----------
let captureWork = 0;
const scanOptions = (book, extra = {}) => ({
  quality: settings.ocrQuality, keepOriginal: settings.keepOriginal,
  profile: book.ocrProfile || 'auto', ...extra,
});

async function saveScans(bookId, pages, captureId) {
  let saved;
  try {
    saved = await db.commitScans(bookId, pages, captureId);
  } catch (e) {
    // Einmal bei vorübergehendem Transaktionsfehler wiederholen. Quotenfehler an die Oberfläche geben.
    if (!['AbortError', 'UnknownError'].includes(e.name)) throw e;
    logError('scan-retry', e);
    saved = await db.commitScans(bookId, pages, captureId);
  }
  ocr.kick().catch((e) => logError('ocr', e));
  return saved;
}

async function recoverCaptures(bookId) {
  const captures = await db.listCaptures(bookId);
  const items = captures.map((c, i) => ({ label: `Foto ${i + 1} · ${new Date(c.createdAt).toLocaleString('de-DE')}`, value: c.id }));
  const id = await sheet('Offene Aufnahmen', items);
  if (!id) return;
  const c = await db.getCapture(id);
  if (!c) return;
  const action = await sheet('Aufnahme', [{ label: 'Zuschneiden und übernehmen', value: 'use' },
    { label: 'Aufnahme verwerfen', value: 'delete', danger: true }]);
  if (action === 'use') startCrop(bookId, [new Blob([c.bytes], { type: c.type })], false,
    { captureId: id, options: c.options, returnTo: `#/book/${bookId}` });
  if (action === 'delete' && await ask({ title: 'Offene Aufnahme verwerfen?', buttons: [CANCEL, { label: 'Verwerfen', value: true, danger: true }] })) {
    await db.deleteCapture(id); route();
  }
}

// ---------- Zuschneiden ----------
let cropState = null;

function startCrop(bookId, files, fromCamera, extra = {}) {
  cropState = { bookId, files, index: 0, fromCamera, added: 0, ...extra };
  if (location.hash === '#/crop') route(); else location.hash = '#/crop';
}

async function viewCrop() {
  if (!cropState) { history.back(); return; }
  const st = cropState;
  const file = st.files[st.index];
  const total = st.files.length;
  const main = layout({
    title: st.betterOf ? 'Zweites Foto zuschneiden' : total > 1 ? `Seite zuschneiden (${st.index + 1}/${total})` : 'Seite zuschneiden',
    back: st.returnTo || `#/book/${st.bookId}`,
    cls: 'crop',
    body: `
      <div class="crop-stage" data-role="stage">
        <canvas data-role="img"></canvas>
        <svg data-role="svg"></svg>
        <canvas class="loupe" data-role="loupe" width="130" height="130"></canvas>
      </div>
      <p class="hint" data-role="hint">Ziehe die Ecken auf die Ecken der Buchseite.</p>
      <div class="btn-row crop-tools">
        <button class="btn" data-action="rotate">↻ Drehen</button>
        <button class="btn" data-action="spread"${st.betterOf ? ' hidden' : ''}>📖 Doppelseite</button>
        <button class="btn" data-action="auto">Automatisch</button>
        <button class="btn" data-action="full">Ganzes Bild</button>
      </div>
      <div class="btn-row">
        ${total > 1 ? '<button class="btn" data-action="skip">Überspringen</button>' : ''}
        ${st.fromCamera && total === 1 && !st.returnTo
          ? `<button class="btn" data-action="ok">✓ Fertig</button>
             <button class="btn primary wide" data-action="ok-next">✓ Nächste Seite 📷</button>`
          : '<button class="btn primary" data-action="ok">Übernehmen</button>'}
      </div>`,
  });

  const done = busy('Foto wird geladen …');
  let source;
  try {
    source = file instanceof HTMLCanvasElement ? file : await loadImage(file);
  } catch (e) {
    done();
    toast('Foto konnte nicht geladen werden');
    return nextCrop();
  }
  done();
  // Doppelseiten-Modus wird pro Buch gemerkt
  const spreadKey = `spread:${st.bookId}`;
  let spread = !st.betterOf && (st.options?.spread ?? (localStorage.getItem(spreadKey) === '1'));
  let rotated = false;
  const detect = () => (spread ? detectSpread(source) : [detectCorners(source)]);
  let quads = detect();

  const stage = main.querySelector('[data-role="stage"]');
  const imgC = main.querySelector('[data-role="img"]');
  const svg = main.querySelector('[data-role="svg"]');
  const loupe = main.querySelector('[data-role="loupe"]');
  let dispW = 0, dispH = 0;

  function fit() {
    const maxW = stage.clientWidth;
    const maxH = stage.clientHeight;
    const s = Math.min(maxW / source.width, maxH / source.height);
    dispW = Math.round(source.width * s);
    dispH = Math.round(source.height * s);
    const dpr = window.devicePixelRatio || 1;
    imgC.width = dispW * dpr; imgC.height = dispH * dpr;
    imgC.style.width = dispW + 'px'; imgC.style.height = dispH + 'px';
    const left = (maxW - dispW) / 2, top = (maxH - dispH) / 2;
    for (const el of [imgC, svg]) { el.style.left = left + 'px'; el.style.top = top + 'px'; }
    svg.setAttribute('width', dispW); svg.setAttribute('height', dispH);
    svg.style.width = dispW + 'px'; svg.style.height = dispH + 'px';
    imgC.getContext('2d').drawImage(source, 0, 0, imgC.width, imgC.height);
    drawQuad();
  }

  function drawQuad() {
    svg.innerHTML = quads.map((corners, q) => {
      const pts = corners.map(([x, y]) => [x * dispW, y * dispH]);
      const c = pts.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
      return `<polygon points="${pts.map((p) => p.join(',')).join(' ')}" class="quad"/>
        ${quads.length > 1 ? `<text x="${c[0]}" y="${c[1]}" class="quad-label">${q + 1}</text>` : ''}
        ${pts.map((p, i) => `<circle cx="${p[0]}" cy="${p[1]}" r="14" class="handle" data-i="${q * 4 + i}"/>`).join('')}`;
    }).join('');
    main.querySelector('[data-role="hint"]').textContent = quads.length > 1
      ? 'Doppelseite: Ziehe die Ecken beider Seiten zurecht. Seite 1 ist die linke.'
      : 'Ziehe die Ecken auf die Ecken der Buchseite.';
    main.querySelector('[data-action="spread"]').classList.toggle('active', quads.length > 1);
  }
  const cornerAt = (i) => quads[i >> 2][i & 3];
  const setCorner = (i, v) => { quads[i >> 2][i & 3] = v; };

  function showLoupe(i) {
    const [nx, ny] = cornerAt(i);
    const sx = nx * source.width, sy = ny * source.height;
    const ctx = loupe.getContext('2d');
    const size = 55 * (source.width / dispW); // Ausschnitt ≈ 55 Bildschirmpunkte, 2,4-fach vergrößert
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, 130, 130);
    ctx.drawImage(source, sx - size / 2, sy - size / 2, size, size, 0, 0, 130, 130);
    ctx.strokeStyle = '#ff3b30'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(65, 50); ctx.lineTo(65, 80); ctx.moveTo(50, 65); ctx.lineTo(80, 65); ctx.stroke();
    const rect = svg.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const px = rect.left - stageRect.left + nx * dispW;
    const py = rect.top - stageRect.top + ny * dispH;
    loupe.style.left = Math.min(stage.clientWidth - 140, Math.max(10, px - 65)) + 'px';
    loupe.style.top = (py > 170 ? py - 160 : py + 30) + 'px';
    loupe.style.display = 'block';
  }

  let drag = -1;
  svg.addEventListener('pointerdown', (e) => {
    const h = e.target.closest('.handle');
    if (h) {
      drag = Number(h.dataset.i);
    } else {
      // nächstgelegene Ecke greifen
      const r = svg.getBoundingClientRect();
      const x = (e.clientX - r.left) / dispW, y = (e.clientY - r.top) / dispH;
      let best = 0, bd = Infinity;
      quads.flat().forEach(([cx, cy], i) => { const d = Math.hypot(cx - x, cy - y); if (d < bd) { bd = d; best = i; } });
      if (bd > 0.25) return;
      drag = best;
    }
    svg.setPointerCapture(e.pointerId);
    showLoupe(drag);
    e.preventDefault();
  });
  svg.addEventListener('pointermove', (e) => {
    if (drag < 0) return;
    const r = svg.getBoundingClientRect();
    setCorner(drag, [
      Math.min(1, Math.max(0, (e.clientX - r.left) / dispW)),
      Math.min(1, Math.max(0, (e.clientY - r.top) / dispH)),
    ]);
    drawQuad();
    showLoupe(drag);
  });
  const end = () => { drag = -1; loupe.style.display = 'none'; };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);

  const onResize = () => fit();
  window.addEventListener('resize', onResize);
  onCleanup(() => window.removeEventListener('resize', onResize));
  fit();

  main.querySelector('[data-action="rotate"]').onclick = () => {
    const r = rotateCanvas(source, true);
    releaseCanvas(source);
    source = r;
    rotated = true;
    quads = detect();
    fit();
  };
  main.querySelector('[data-action="spread"]').onclick = () => {
    spread = !spread;
    localStorage.setItem(spreadKey, spread ? '1' : '0');
    quads = detect();
    drawQuad();
    toast(spread ? 'Doppelseite: beide Seiten werden getrennt erkannt' : 'Einzelseite');
  };
  main.querySelector('[data-action="auto"]').onclick = () => { quads = detect(); drawQuad(); };
  main.querySelector('[data-action="full"]').onclick = () => {
    quads = spread ? [[[0, 0], [0.5, 0], [0.5, 1], [0, 1]], [[0.5, 0], [1, 0], [1, 1], [0.5, 1]]] : [[[0, 0], [1, 0], [1, 1], [0, 1]]];
    drawQuad();
  };
  const skip = main.querySelector('[data-action="skip"]');
  if (skip) skip.onclick = () => { releaseCanvas(source); nextCrop(); };

  let processing = false;
  onCleanup(() => { releaseCanvas(source); releaseCanvas(imgC); releaseCanvas(loupe); });
  async function submit(next) {
    if (processing) return;
    processing = true;
    captureWork++;
    const active = () => main.isConnected && cropState === st;
    const stop = busy('Seite wird aufbereitet …');
    try {
      const book = await db.getBook(st.bookId);
      const photo = !rotated && file instanceof Blob ? file : await canvasToBlob(source);
      const opts = scanOptions(book, { ...st.options, quads, spread, betterOf: st.betterOf });
      if (!st.captureId) {
        st.captureId = await db.saveCapture(st.bookId, photo, opts);
        window.dispatchEvent(new Event('capture-state'));
      }
      let result = await processPhoto(photo, opts, { allowMainThread: true });
      if (result.review === 'blur') {
        stop();
        if (!active()) return;
        const keep = await ask({ title: 'Foto unscharf', message: 'Dünne Zeichen können fehlen.',
          buttons: [CANCEL, { label: 'Trotzdem übernehmen', value: true }] });
        if (!keep) return;
        result = await processPhoto(photo, { ...opts, allowBlur: true }, { allowMainThread: true });
      }
      st.added += await saveScans(st.bookId, result.pages, st.captureId);
      st.captureId = null;
      if (!active()) return;
      if (st.returnTo) {
        if (st.returnTo.startsWith('#/camera/') && camSession?.bookId === st.bookId) camSession.count += result.pages.length;
        cropState = null;
        location.hash = st.returnTo;
      } else if (next) location.hash = '#/next';
      else if (st.fromCamera) { cropState = null; location.hash = `#/book/${st.bookId}`; }
      else nextCrop();
    } catch (e) {
      logError('crop', e);
      toast('Aufnahme konnte nicht übernommen werden: ' + (e.message || e));
    } finally {
      stop();
      captureWork--;
      processing = false;
      window.dispatchEvent(new Event('capture-state'));
    }
  }
  main.querySelector('[data-action="ok"]').onclick = () => submit(false);
  const okNext = main.querySelector('[data-action="ok-next"]');
  if (okNext) okNext.onclick = () => submit(true);
}

function nextCrop() {
  const st = cropState;
  st.index++;
  if (st.index < st.files.length) { route(); return; }
  if (st.fromCamera) { location.hash = '#/next'; return; }
  cropState = null;
  location.hash = `#/book/${st.bookId}`;
}

async function viewNext() {
  const st = cropState;
  if (!st) { location.hash = '#/scanner'; return; }
  const retake = st.retake;
  st.retake = false;
  const main = layout({
    title: retake ? 'Foto verworfen' : 'Seite hinzugefügt',
    back: `#/book/${st.bookId}`,
    body: `
      <div class="center">
        ${retake ? `<p class="big warn">↺</p>
        <p>Tipp: Handy ruhig halten, auf den Text tippen zum Scharfstellen, für gutes Licht sorgen.</p>
        <button class="btn primary block" data-action="again">📷 Seite neu fotografieren</button>` : `<p class="big">✓</p>
        <p>Die Seite wird im Hintergrund erkannt.<br>Du kannst gleich weiterscannen.</p>
        <button class="btn primary block" data-action="again">📷 Nächste Seite fotografieren</button>`}
        <a class="btn block" href="#/book/${st.bookId}">Fertig</a>
      </div>`,
  });
  main.querySelector('[data-action="again"]').onclick = async () => {
    const files = await pickFiles({ camera: true });
    if (files.length) startCrop(st.bookId, files, true);
  };
}

// ---------- Serienmodus: Kamera in der App ----------
let camSession = null; // zählt die Seiten einer Kamerarunde (auch über das Zuschneiden hinweg)
const liveCameraAvailable = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

async function viewCamera(bookId) {
  const hash = location.hash;
  const book = await db.getBook(bookId);
  if (location.hash !== hash) return;
  if (!book) { location.hash = '#/scanner'; return; }
  const spreadKey = `spread:${bookId}`;
  let spread = localStorage.getItem(spreadKey) === '1';
  if (!camSession || camSession.bookId !== bookId) camSession = { bookId, count: 0 };
  const session = camSession;
  $app.innerHTML = `<div class="cam">
      <video playsinline muted autoplay></video>
      <svg class="cam-overlay" aria-hidden="true"></svg>
      <div class="cam-top">
        <a class="cam-btn" href="#/book/${bookId}">Fertig</a>
        <span class="cam-count" aria-live="polite"></span>
        <button class="cam-btn ${spread ? 'active' : ''}" data-action="spread">Doppelseite</button>
      </div>
      <p class="cam-hint" aria-live="polite">Kamera startet …</p>
      <div class="cam-bottom">
        <button class="cam-btn" data-action="system">Systemkamera</button>
        <button class="shutter" data-action="shoot" disabled aria-label="Auslösen"></button>
        <button class="cam-btn" data-action="retry" hidden>Neu starten</button>
      </div>
    </div>`;
  const camera = $app.firstElementChild;
  const $ = (sel) => camera.querySelector(sel);
  const video = $('video'), overlay = $('svg'), hint = $('.cam-hint'), shoot = $('[data-action="shoot"]');
  const spreadBtn = $('[data-action="spread"]'), retry = $('[data-action="retry"]');
  let stream, timer, stopped = false, capturing = false, previewing = false;
  let previous, matches = 0, lastFrame = 0, frameTime = -1;
  const status = (working = false) => {
    $('.cam-count').textContent = `${session.count} gespeichert${working ? ' · 1 in Arbeit' : ''}`;
  };
  status();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    stream?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  };
  onCleanup(stop);
  document.body.classList.add('cam-open');
  ocr.pause(true);
  onCleanup(() => { document.body.classList.remove('cam-open'); ocr.pause(false); });
  $('.cam-top a').onclick = () => { stop(); camSession = null; };
  retry.onclick = () => { stop(); route(); };
  $('[data-action="system"]').onclick = async () => {
    stop();
    const files = await pickFiles({ camera: true });
    if (location.hash !== hash) return;
    if (files.length) startCrop(bookId, files, true); else location.hash = `#/book/${bookId}`;
  };

  function failed(e) {
    stop();
    shoot.disabled = true;
    retry.hidden = false;
    overlay.innerHTML = '';
    hint.textContent = 'Kamera unterbrochen. Neu starten oder Systemkamera verwenden.';
    logError('kamera', e);
  }
  try {
    const open = navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 } },
    }).then((s) => {
      if (stopped) s.getTracks().forEach((t) => t.stop());
      else stream = s;
      return s;
    });
    await within(open, 12000, 'Kamera antwortet beim Start nicht.');
    if (stopped) return;
    video.srcObject = stream;
    await within(video.play(), 8000, 'Kein Kamerabild.');
    if (stopped) return;
    stream.getVideoTracks().forEach((t) => t.addEventListener('ended', () => {
      if (!stopped) failed(new Error('Kamerastream beendet.'));
    }, { once: true }));
  } catch (e) {
    if (!stopped) failed(e);
    return;
  }

  const grab = async (side, quality) => {
    const k = Math.min(1, side / Math.max(video.videoWidth, video.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
    try {
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
      return await within(canvasToBlob(c, 'image/jpeg', quality), 5000, 'Kamerabild konnte nicht gesichert werden.');
    } finally { releaseCanvas(c); }
  };
  function draw(quads, good) {
    // contain zeigt das vollständige Aufnahmebild. Der Rahmen nutzt denselben Ausschnitt.
    const vw = video.videoWidth, vh = video.videoHeight, w = video.clientWidth, h = video.clientHeight;
    const k = Math.min(w / vw, h / vh);
    overlay.setAttribute('viewBox', `0 0 ${w} ${h}`);
    overlay.innerHTML = quads.map((q) => {
      const points = q.map(([x, y]) => `${x * vw * k + (w - vw * k) / 2},${y * vh * k + (h - vh * k) / 2}`);
      return `<polygon class="${good ? 'live-ok' : 'live-bad'}" points="${points.join(' ')}"/>`;
    }).join('');
  }

  spreadBtn.onclick = () => {
    spread = !spread;
    previous = null; matches = 0; draw([], false);
    localStorage.setItem(spreadKey, spread ? '1' : '0');
    spreadBtn.classList.toggle('active', spread);
    spreadBtn.setAttribute('aria-pressed', String(spread));
  };
  lastFrame = performance.now();
  timer = setInterval(async () => {
    if (stopped) return;
    if (document.hidden) { lastFrame = performance.now(); return; }
    if (video.currentTime !== frameTime) { frameTime = video.currentTime; lastFrame = performance.now(); }
    if (!capturing && performance.now() - lastFrame > 5000) return failed(new Error('Kamerabild liefert keine neuen Frames.'));
    if (capturing || previewing || !video.videoWidth) return;
    previewing = true;
    const mode = spread;
    try {
      const { quads, reliable } = await processPhoto(await grab(440, 0.75), { preview: true, spread: mode });
      if (stopped || capturing || spread !== mode) return;
      const stable = contourMotion(previous, quads) < 0.022;
      matches = reliable ? (stable ? matches + 1 : 1) : 0;
      const drawn = stable ? quads.map((q, j) => q.map((p, i) => p.map((v, k) => (v + previous[j][i][k]) / 2))) : quads;
      previous = quads;
      draw(drawn, matches >= 2);
      hint.textContent = matches >= 2 ? 'Seitenränder erkannt.' : 'Seite ganz ins Bild halten. Ecken bei Bedarf prüfen.';
    } catch (e) {
      if (!stopped && !capturing) { matches = 0; previous = null; draw([], false); failed(e); }
    } finally { previewing = false; }
  }, 450);

  shoot.disabled = false;
  hint.textContent = 'Seite ganz ins Bild halten.';
  shoot.onclick = async () => {
    if (capturing || stopped || !video.videoWidth) return;
    capturing = true;
    captureWork++;
    shoot.disabled = true;
    spreadBtn.disabled = true;
    const opts = scanOptions(book, { spread });
    let captureId;
    const started = performance.now();
    status(true);
    draw([], false);
    hint.textContent = 'Foto wird gespeichert …';
    try {
      const photo = await grab(3200, 0.94);
      captureId = await db.saveCapture(bookId, photo, opts);
      hint.textContent = 'Seite wird aufbereitet …';
      const result = await processPhoto(photo, opts);
      if (result.review) {
        if (!stopped && location.hash === hash) {
          if (result.review === 'blur') toast('Foto möglicherweise unscharf.');
          startCrop(bookId, [photo], true, { captureId, options: opts, returnTo: hash });
        }
        return;
      }
      session.count += await saveScans(bookId, result.pages, captureId);
      if (!stopped) status();
    } catch (e) {
      logError('kamera-aufnahme', `${video.videoWidth}×${video.videoHeight}, ${session.count} Seiten gespeichert, ${Math.round(performance.now() - started)} ms: ${e.message || e}`);
      toast(captureId ? 'Foto gesichert. Unter „Offene Aufnahmen“ erneut versuchen.' : 'Foto konnte nicht gespeichert werden.');
    } finally {
      captureWork--;
      capturing = false;
      matches = 0; previous = null;
      if (!stopped) { shoot.disabled = false; spreadBtn.disabled = false; status(); }
      window.dispatchEvent(new Event('capture-state'));
    }
  };
}

// ---------- Wortkorrektur (Seite und Prüfmodus) ----------
const bitmaps = new Map(); // pageId -> Promise<ImageBitmap>
function pageBitmap(page) {
  if (!page.image) return null;
  if (!bitmaps.has(page.id)) {
    if (bitmaps.size > 3) { const [k, v] = bitmaps.entries().next().value; v.then((b) => b.close && b.close()).catch(() => {}); bitmaps.delete(k); }
    bitmaps.set(page.id, createImageBitmap(page.image));
  }
  return bitmaps.get(page.id);
}

// Ausschnitt rund um ein Wort (bei Silbentrennung beide Zeilenstücke untereinander).
// wide = ganze Zeile statt enger Umgebung.
async function wordCrop(page, boxes, wide = false) {
  if (!boxes || !boxes.length || !page.image) return null;
  let bmp;
  try { bmp = await pageBitmap(page); } catch { return null; }
  if (!bmp) return null;
  const parts = boxes.map(([x0, y0, x1, y1]) => {
    const h = Math.max(12, y1 - y0);
    const side = wide ? bmp.width : h * 2.2;
    const sx = Math.max(0, Math.round(x0 - side)), ex = Math.min(bmp.width, Math.round(x1 + side));
    const sy = Math.max(0, Math.round(y0 - h * (wide ? 1.2 : 0.6))), ey = Math.min(bmp.height, Math.round(y1 + h * (wide ? 1.2 : 0.6)));
    return { sx, sy, w: ex - sx, h: ey - sy, box: [x0, y0, x1, y1] };
  });
  const W = Math.max(...parts.map((p) => p.w)), gap = 8;
  const c = document.createElement('canvas');
  c.width = W; c.height = parts.reduce((s, p) => s + p.h, 0) + gap * (parts.length - 1);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  let y = 0;
  for (const p of parts) {
    ctx.drawImage(bmp, p.sx, p.sy, p.w, p.h, 0, y, p.w, p.h);
    ctx.fillStyle = 'rgba(255, 200, 0, 0.35)';
    ctx.fillRect(p.box[0] - p.sx - 3, p.box[1] - p.sy - 3 + y, p.box[2] - p.box[0] + 6, p.box[3] - p.box[1] + 6);
    y += p.h + gap;
  }
  c.className = 'word-crop' + (wide ? ' wide' : '');
  return c;
}

// Ausschnitt mit Umschalter „mehr/weniger Umgebung“
async function cropMedia(page, boxes) {
  const narrow = await wordCrop(page, boxes);
  if (!narrow) return null;
  const box = document.createElement('div');
  box.className = 'crop-box';
  const hint = document.createElement('div');
  hint.className = 'crop-hint';
  let wide = null, isWide = false;
  const show = () => {
    box.replaceChildren(isWide ? wide : narrow, hint);
    hint.textContent = isWide ? 'Tippen: Wort vergrößern' : 'Tippen: ganze Zeile zeigen';
  };
  box.onclick = async () => {
    if (!wide) wide = await wordCrop(page, boxes, true);
    if (!wide) return;
    isWide = !isWide;
    show();
  };
  show();
  return box;
}

// Wort auf der Seite: { a, b, raw, boxes, u } – u = Index in page.uncertain oder -1
function uncertainSpan(page, i) {
  const u = page.uncertain[i];
  return { a: u[0], b: u[1], raw: u[2] || '', boxes: u[3] && u[3].length ? u[3] : boxesFor(page, u[0], u[1]), u: i };
}
function wordSpanAt(page, off) {
  const t = page.text || '';
  const i = (page.uncertain || []).findIndex((u) => u[0] <= off && off <= u[1]);
  if (i >= 0) return uncertainSpan(page, i);
  const [a, b] = wordBounds(t, off);
  if (a >= b) return null;
  return { a, b, raw: '', boxes: boxesFor(page, a, b), u: -1 };
}

// Dialog für ein Wort. Ergebnis: { value: 'keep'|'fix'|'skip', text } oder null
async function wordDialog(page, span, { review = false, progress = '' } = {}) {
  const { a, b } = span;
  const t = page.text;
  const before = t.slice(Math.max(0, a - 40), a).replace(/\s+/g, ' ');
  const after = t.slice(b, b + 40).replace(/\s+/g, ' ');
  const media = await cropMedia(page, span.boxes);
  const unsure = span.u >= 0;
  const currentWord = t.slice(a, b);
  const fraction = spell.fixFraction(currentWord);
  const suggestion = fraction?.t || (span.raw && span.raw !== currentWord ? span.raw : '');
  const buttons = review
    ? [{ label: 'Passt so', value: 'keep', primary: 'same' }, { label: 'Übernehmen', value: 'fix', primary: 'changed' }, { label: 'Überspringen', value: 'skip' }]
    : unsure ? [{ label: 'Passt so', value: 'keep', primary: 'same' }, { label: 'Übernehmen', value: 'fix', primary: 'changed' }]
      : [{ ...CANCEL, primary: 'same' }, { label: 'Übernehmen', value: 'fix', primary: 'changed' }];
  if (suggestion && suggestion !== currentWord) buttons.push({
    label: fraction ? `Vorschlag: ${suggestion}` : `OCR-Fassung: ${suggestion}`, value: 'suggest',
  });
  const result = await ask({ title: progress || (unsure ? 'Unsicheres Wort' : 'Wort korrigieren'), media, focus: false, compact: true,
    message: `…${before}[ ${currentWord} ]${after}…`, input: { value: currentWord }, buttons });
  return result?.value === 'suggest' ? { value: 'fix', text: suggestion } : result;
}

// Wort korrigieren bzw. bestätigen, daraus lernen, Rückgängig anbieten. true = geändert
async function correctWord(page, book, spanOrIndex, opts = {}) {
  const span = typeof spanOrIndex === 'number' ? uncertainSpan(page, spanOrIndex) : spanOrIndex;
  const r = await wordDialog(page, span, opts);
  if (!r || r.value === 'skip') return r && r.value === 'skip' ? 'skip' : false;
  if (r.value === 'fix' && !r.text) return false;
  if (r.value === 'fix' && r.text === page.text.slice(span.a, span.b)) r.value = 'keep'; // unverändert = bestätigt
  await applyWord(page, book, span, r.value === 'keep' ? null : r.text, { offer: !opts.review });
  return true;
}

async function applyWord(page, book, span, newWord, { offer = true } = {}) {
  const { a, b, raw } = span;
  const t = page.text;
  const shown = t.slice(a, b);
  const word = newWord == null ? shown : newWord;
  if (span.u < 0 && word === shown) return;
  const undoPage = { text: page.text, uncertain: page.uncertain, marks: page.marks, wmap: page.wmap, edited: page.edited };
  if (book) Object.assign(book, await db.getBook(book.id)); // aktuellen Stand holen
  const undoLearned = book ? JSON.stringify(book.learned || {}) : null;
  if (span.u >= 0) page.uncertain = page.uncertain.filter((_, k) => k !== span.u);
  page.text = t.slice(0, a) + word + t.slice(b);
  spliceSpans(page, a, b, word.length);
  page.marks = [...page.marks, [a, a + word.length, word === shown ? 'ok' : 'fix']].sort((x, y) => x[0] - y[0]);
  if (word !== shown) page.edited = true;
  await db.savePage(page);
  undoToast(word === shown ? `✓ „${shown}“ bestätigt` : `„${shown}“ → „${word}“`, async () => {
    Object.assign(page, undoPage);
    await db.savePage(page);
    if (book) { book.learned = JSON.parse(undoLearned); await db.saveBook(book); }
    window.dispatchEvent(new CustomEvent('page-undo', { detail: page.id }));
  });
  // Aus der Korrektur lernen (pro Buch)
  if (!book) return;
  let pairs = [];
  if (word === shown) {
    learn.recordWord(book, shown);
    await db.saveBook(book);
    reapplyBook(book, page.id, [learn.splitToken(shown).core]).catch((e) => logError('lernen', e));
  } else {
    const from = learn.splitToken(raw || shown).core;
    const to = learn.splitToken(word).core;
    // Ein häufiges, gültiges Wort nicht buchweit ersetzen (das wäre meist falsch) – nur das neue Wort merken
    if (!raw && spell.isReady() && spell.frequency(from) < 4.5) learn.recordWord(book, to);
    else if (learn.recordFix(book, from, to)) pairs = [[from, to]];
    // auch das angezeigte Wort merken, falls die Wörterbuch-Korrektur es schon verändert hatte
    const sc = learn.splitToken(shown).core;
    if (raw && sc !== from && spell.isReady() && !spell.correctWord(sc, 95).known) learn.recordFix(book, sc, to);
    await db.saveBook(book);
    if (offer) await offerApply(book, page.id, pairs);
    else if (pairs.length) reapplyBook(book, page.id, pairs.map(([f]) => f)).catch((e) => logError('lernen', e));
  }
}

// Zeichenposition im Text eines Elements an einem Bildschirmpunkt
function textOffsetAt(root, x, y) {
  let node, off;
  if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    if (!r) return -1;
    node = r.startContainer; off = r.startOffset;
  } else if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    if (!p) return -1;
    node = p.offsetNode; off = p.offset;
  } else return -1;
  if (!root.contains(node)) return -1;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let pos = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === node) return pos + off;
    pos += n.nodeValue.length;
  }
  return -1;
}

// Seitenbild über dem Text: zoombar, folgt der Leseposition
function pagePane(page) {
  const el = document.createElement('div');
  el.className = 'pane';
  el.innerHTML = `<div class="pane-scroll"><div class="pane-inner"><img alt="Seitenbild"><div class="pane-hl" hidden></div></div></div>
    <div class="pane-tools"><button class="pane-btn" data-z="-1" aria-label="Verkleinern">−</button><button class="pane-btn" data-z="1" aria-label="Vergrößern">+</button></div>`;
  const sc = el.querySelector('.pane-scroll'), inner = el.querySelector('.pane-inner');
  const img = el.querySelector('img'), hl = el.querySelector('.pane-hl');
  const url = URL.createObjectURL(page.image);
  img.src = url;
  const ZOOMS = [1, 1.5, 2, 3];
  let zi = Number(localStorage.getItem('paneZoom') || 1);
  if (!(zi in ZOOMS)) zi = 1;
  let last = null;
  const scale = () => (img.naturalWidth ? img.clientWidth / img.naturalWidth : 0);
  const applyZoom = () => { inner.style.width = `${ZOOMS[zi] * 100}%`; if (last) requestAnimationFrame(() => show(last, true)); };
  el.querySelectorAll('[data-z]').forEach((b) => {
    b.onclick = () => { zi = Math.max(0, Math.min(ZOOMS.length - 1, zi + Number(b.dataset.z))); localStorage.setItem('paneZoom', zi); applyZoom(); };
  });
  // Zeile zur Textposition hervorheben und in den sichtbaren Bereich holen
  const show = (box, jump = false) => {
    last = box;
    const k = scale();
    if (!k || !box) return;
    const [x0, y0, x1, y1] = box;
    hl.hidden = false;
    Object.assign(hl.style, { left: `${x0 * k - 4}px`, top: `${y0 * k - 3}px`, width: `${(x1 - x0) * k + 8}px`, height: `${(y1 - y0) * k + 6}px` });
    const top = y0 * k - sc.clientHeight * 0.3;
    const left = ZOOMS[zi] > 1 ? Math.max(0, x0 * k - 24) : 0;
    sc.scrollTo({ top, left, behavior: jump ? 'auto' : 'smooth' });
  };
  img.onload = applyZoom;
  return {
    el,
    // Position im Text -> Wort im Bild
    syncTo(off) {
      const w = page.wmap || [];
      let best = -1;
      for (let k = 0; k < w.length; k += 6) { if (w[k] <= off) best = k; else break; }
      if (best < 0 && w.length) best = 0;
      if (best < 0) return;
      // ganze Zeile: alle Wörter auf derselben Höhe in der Nähe
      let [x0, y0, x1, y1] = w.slice(best + 2, best + 6);
      const cy = (y0 + y1) / 2, h = y1 - y0;
      for (let k = Math.max(0, best - 120); k < Math.min(w.length, best + 126); k += 6) {
        const m = (w[k + 3] + w[k + 5]) / 2;
        if (Math.abs(m - cy) < h * 0.5 && Math.abs(w[k] - w[best]) < 200) {
          x0 = Math.min(x0, w[k + 2]); x1 = Math.max(x1, w[k + 4]); y0 = Math.min(y0, w[k + 3]); y1 = Math.max(y1, w[k + 5]);
        }
      }
      show([x0, y0, x1, y1]);
    },
    destroy() { URL.revokeObjectURL(url); },
  };
}

// ---------- Einzelne Seite ----------
async function viewPage(id, params) {
  const page = await db.getPage(id);
  if (!page) { location.hash = '#/scanner'; return; }
  const book = await db.getBook(page.bookId);
  const pages = sortPages(await db.listPages(page.bookId, { metadataOnly: true }));
  const idx = pages.findIndex((p) => p.id === id);
  const prev = pages[idx - 1], next = pages[idx + 1];
  const query = params.get('q') || '';
  // ältere Seiten: Wortrahmen nachträglich bestimmen (nur wenn der Text unverändert ist)
  if (!page.wmap && page.ocr && !page.edited && page.status === 'done') {
    try { const r = await remodernize(page.ocr, book); if (r.text === page.text) { page.wmap = r.wmap; await db.savePage(page); } } catch (e) { logError('seite', e); }
  }

  const main = layout({
    title: pageName(page),
    back: `#/book/${page.bookId}`,
    actions: '<button class="bar-btn text-btn" data-action="done" hidden>Fertig</button><button class="bar-btn" data-action="menu" aria-label="Mehr">⋯</button>',
    cls: 'page-view',
    body: `
      <div class="pager">
        ${prev ? `<a class="btn small" href="#/page/${prev.id}">‹ ${esc(pageName(prev))}</a>` : '<span></span>'}
        <span class="pager-book">${esc(book ? book.title : '')}</span>
        ${next ? `<a class="btn small" href="#/page/${next.id}">${esc(pageName(next))} ›</a>` : '<span></span>'}
      </div>
      ${page.image ? `<div class="seg" role="tablist">
        <button data-split="0" class="${settings.pageSplit ? '' : 'on'}">Nur Text</button>
        <button data-split="1" class="${settings.pageSplit ? 'on' : ''}">Text + Seitenbild</button>
      </div>` : ''}
      <div data-role="body"></div>`,
  });
  const $body = main.querySelector('[data-role="body"]');
  const $done = $app.querySelector('[data-action="done"]');
  const $menu = $app.querySelector('[data-action="menu"]');
  let editing = false;
  let pane = null;
  // Höhe der Kopfzeile für das klebende Seitenbild
  main.style.setProperty('--bar-h', `${$app.querySelector('.bar').offsetHeight}px`);

  const setPane = (on) => {
    if (pane) { pane.destroy(); pane.el.remove(); pane = null; }
    if (on && page.image) { pane = pagePane(page); main.insertBefore(pane.el, $body); }
    main.classList.toggle('split', !!pane);
    requestAnimationFrame(syncFromScroll);
  };
  main.querySelectorAll('[data-split]').forEach((b) => {
    b.onclick = () => {
      settings.pageSplit = b.dataset.split === '1'; saveSettings();
      main.querySelectorAll('[data-split]').forEach((x) => x.classList.toggle('on', x === b));
      setPane(settings.pageSplit);
    };
  });
  onCleanup(() => { if (pane) pane.destroy(); });

  // Leseposition -> Seitenbild
  function syncFromScroll() {
    if (!pane || editing) return;
    const art = $body.querySelector('[data-role="text"]');
    if (!art) return;
    const r = art.getBoundingClientRect(), pr = pane.el.getBoundingClientRect();
    const y = Math.min(window.innerHeight - 90, Math.max(r.top + 12, pr.bottom + 16));
    const off = textOffsetAt(art, r.left + 24, y);
    if (off >= 0) pane.syncTo(off);
  }
  let raf = 0;
  const onScroll = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; syncFromScroll(); }); };
  window.addEventListener('scroll', onScroll, { passive: true });
  onCleanup(() => window.removeEventListener('scroll', onScroll));

  function legendHtml() {
    if (!settings.markUncertain) return '';
    const n = (page.uncertain || []).length;
    const ok = (page.marks || []).filter((m) => m[2] === 'ok').length;
    const fx = (page.marks || []).filter((m) => m[2] === 'fix').length;
    const parts = [];
    if (n) parts.push(`<mark class="unsure">${n} unsicher</mark>`);
    if (ok) parts.push(`<mark class="ok">${ok} bestätigt</mark>`);
    if (fx) parts.push(`<mark class="fixed">${fx} geändert</mark>`);
    return `<p class="legend">${parts.join(' ')}${parts.length ? ' · ' : ''}Wort antippen zum Korrigieren.${n ? ` <a href="#/review/${page.bookId}?page=${page.id}">Nacheinander prüfen ›</a>` : ''}</p>`;
  }

  function renderRead() {
    editing = false;
    $done.hidden = true; $menu.hidden = false;
    main.classList.remove('editing');
    if (page.status === 'queued' || page.status === 'processing') {
      const pr = Math.round((ocr.progressOf(id) || 0) * 100);
      $body.innerHTML = `<div class="center"><div class="spinner"></div><p>${page.status === 'queued' ? 'Wartet auf die Texterkennung …' : `Text wird erkannt … ${pr} %`}</p></div>`;
      return;
    }
    if (page.status === 'error') {
      $body.innerHTML = `<div class="center"><p>Die Erkennung ist fehlgeschlagen.</p><p class="muted">${esc(page.error || '')}</p>
        ${page.image ? '<button class="btn primary" data-action="retry">Erneut versuchen</button>' : ''}</div>`;
      const r = $body.querySelector('[data-action="retry"]');
      if (r) r.onclick = async () => { page.status = 'queued'; delete page.ocrRetries; await db.savePage(page); ocr.kick(); renderRead(); };
      return;
    }
    $body.innerHTML = `
      ${legendHtml()}
      <article class="text" data-role="text">${highlight(page.text || '', { uncertain: page.uncertain || [], marks: page.marks || [], query, headings: page.headings }) || '<i class="muted">Kein Text erkannt.</i>'}</article>
      <div class="btn-row sticky-bottom">
        <button class="btn" data-action="share">Teilen</button>
        <button class="btn primary" data-action="edit">Bearbeiten</button>
      </div>`;
    $body.querySelector('[data-action="edit"]').onclick = renderEdit;
    // Wort antippen -> korrigieren (mit Bildausschnitt, falls vorhanden)
    const art = $body.querySelector('[data-role="text"]');
    art.onclick = async (e) => {
      if (!page.text) return;
      if (String(window.getSelection() || '')) return; // Text wird gerade markiert
      const m = e.target.closest('mark.unsure');
      let span = null;
      if (m) span = uncertainSpan(page, Number(m.dataset.u));
      else {
        const off = textOffsetAt(art, e.clientX, e.clientY);
        if (off < 0) return;
        span = wordSpanAt(page, Math.min(off, page.text.length - 1));
      }
      if (!span) return;
      if (pane) pane.syncTo(span.a);
      const done = await correctWord(page, book, span);
      if (!done) return;
      const y = window.scrollY;
      renderRead();
      window.scrollTo(0, y);
    };
    $body.querySelector('[data-action="share"]').onclick = () =>
      share({ title: `${book ? book.title + ' – ' : ''}${pageName(page)}`, text: page.text || '' });
    if (query) {
      const hit = $body.querySelector('mark.hit');
      if (hit) hit.scrollIntoView({ block: 'center' });
    }
    requestAnimationFrame(syncFromScroll);
  }

  function renderEdit() {
    const art = $body.querySelector('[data-role="text"]');
    const rect = art?.getBoundingClientRect();
    const top = pane ? pane.el.getBoundingClientRect().bottom + 12 : 96;
    const start = rect && rect.top < top
      ? Math.max(0, textOffsetAt(art, rect.left + 12, Math.min(rect.bottom - 1, top))) : 0;
    editing = true;
    $done.hidden = false; $menu.hidden = true;
    main.classList.add('editing');
    $body.innerHTML = `
      <label class="legend" for="page-editor">Mit „Fertig“ zur Lesefassung zurückkehren.</label>
      <textarea id="page-editor" class="editor" data-role="editor" spellcheck="true" lang="de" autocapitalize="sentences">${esc(page.text || '')}</textarea>`;
    const ta = $body.querySelector('[data-role="editor"]');
    ta.setSelectionRange(start, start);
    ta.scrollTop = start ? (start / Math.max(1, ta.value.length)) * (ta.scrollHeight - ta.clientHeight) : 0;
    ta.scrollIntoView({ block: 'nearest' });
    const textAtStart = page.text || '';
    let learnedDone = false;
    const learnEdit = async () => {
      if (learnedDone || !book || page.text === textAtStart) return [];
      learnedDone = true;
      Object.assign(book, await db.getBook(book.id));
      if (settings.spell) await spell.ready().catch(() => {});
      const pairs = learn.learnFromEdit(book, textAtStart, page.text);
      await db.saveBook(book);
      return pairs;
    };
    let timer, pending = Promise.resolve();
    const save = () => {
      clearTimeout(timer);
      pending = pending.catch(() => {}).then(async () => {
        const v = ta.value;
        if (v === page.text) return;
        const next = { ...page, text: v, edited: true };
        const [a, b, n] = textDiff(page.text || '', v);
        spliceSpans(next, a, b, n);
        let s0 = a, e0 = a + n;
        while (s0 < e0 && /\s/.test(v[s0])) s0++;
        while (e0 > s0 && /\s/.test(v[e0 - 1])) e0--;
        if (s0 < e0 && e0 - s0 < 60 && !v.slice(s0, e0).includes('\n')) {
          const [wa, wb] = wordBounds(v, s0, e0);
          next.marks = [...(next.marks || []).filter((m) => m[1] <= wa || m[0] >= wb), [wa, wb, 'fix']].sort((x, y) => x[0] - y[0]);
        }
        if (!await db.savePage(next, { ifRevision: page.revision || 0 }))
          throw new Error('Die Seite wurde zwischenzeitlich geändert. Bitte den bearbeiteten Text kopieren.');
        Object.assign(page, next);
      });
      return pending;
    };
    const saveFailed = (e) => { logError('editor', e); toast(e.message || 'Die Änderung konnte nicht gespeichert werden.'); };
    ta.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => save().catch(saveFailed), 600);
    };
    const caretSync = () => { if (pane && document.activeElement === ta) pane.syncTo(ta.selectionStart); };
    ta.addEventListener('keyup', caretSync);
    ta.addEventListener('click', caretSync);
    onCleanup(async () => { if (editing) { await save().catch(saveFailed); await learnEdit(); } });
    $done.onclick = async () => {
      const cursor = ta.selectionStart;
      try { await save(); } catch (e) { saveFailed(e); return; }
      ta.blur();
      renderRead();
      requestAnimationFrame(() => {
        const text = $body.querySelector('[data-role="text"]');
        if (!text?.isConnected) return;
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
        let remaining = cursor;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (remaining > node.length) { remaining -= node.length; continue; }
          const range = document.createRange();
          range.setStart(node, remaining);
          range.collapse(true);
          const rect = range.getBoundingClientRect();
          if (rect.height) {
            const paneBottom = pane?.el.getBoundingClientRect().bottom || 72;
            window.scrollBy(0, rect.top - Math.max(112, paneBottom + 18));
          }
          pane?.syncTo(cursor);
          break;
        }
      });
      const pairs = await learnEdit();
      if (book && pairs.length && main.isConnected) await offerApply(book, id, pairs);
    };
  }

  setPane(!!settings.pageSplit);
  renderRead();
  const onUndo = (e) => { if (e.detail === id && !editing) renderRead(); };
  window.addEventListener('page-undo', onUndo);
  onCleanup(() => window.removeEventListener('page-undo', onUndo));

  onCleanup(ocr.onUpdate(async (ev) => {
    if (ev.pageId !== id || editing) return;
    if (ev.type === 'progress') {
      const p = $body.querySelector('p');
      if (p) p.textContent = `Text wird erkannt … ${Math.round(ev.progress * 100)} %`;
    } else {
      Object.assign(page, await db.getPage(id));
      renderRead();
    }
  }));

  $menu.onclick = async () => {
    const items = [
      { label: 'Seitenzahl ändern', value: 'label' },
    ];
    if (page.ocr) items.push({ label: page.edited ? 'Änderungen verwerfen (neu umwandeln)' : 'Neu umwandeln', value: 'redo' });
    if ((page.image || (page.original && page.scanQuad)) && page.status === 'done') items.push({
      label: page.original && page.scanQuad ? 'Text neu erkennen (aus Aufnahme)' : 'Text neu erkennen (aus Seitenbild)', value: 'reocr' });
    if (page.status === 'done') items.push({ label: 'Noch ein Foto dieser Seite (besseres behalten)', value: 'another' });
    items.push({ label: 'Text kopieren', value: 'copy' });
    if (page.image && page.status === 'done') items.push({ label: `Nur Seitenbild löschen (${mb(page.image.size || 0)})`, value: 'dropImage' });
    items.push({ label: 'Seite löschen', value: 'delete', danger: true });
    const c = await sheet(pageName(page), items);
    if (!c) return;
    if (c === 'label') {
      const r = await ask({ title: 'Seitenzahl', message: 'Wie im Buch gedruckt. Wird normalerweise automatisch erkannt.',
        input: { value: page.label || '', numeric: true }, buttons: [CANCEL, { label: 'Speichern', value: 'ok', primary: true }] });
      if (r) { page.label = r.text; await db.savePage(page); route(); }
    } else if (c === 'redo') {
      if (page.edited && !(await ask({ title: 'Neu umwandeln?', message: 'Deine Korrekturen an dieser Seite gehen dabei verloren.',
        buttons: [CANCEL, { label: 'Neu umwandeln', value: true, danger: true }] }))) return;
      const r = await remodernize(page.ocr, book);
      setConversion(page, r, { keepMarks: false });
      page.edited = false;
      await db.savePage(page);
      renderRead();
    } else if (c === 'reocr') {
      if (page.edited && !(await ask({ title: 'Neu erkennen?', message: 'Deine Korrekturen an dieser Seite gehen dabei verloren.',
        buttons: [CANCEL, { label: 'Neu erkennen', value: true, danger: true }] }))) return;
      const stop = busy('Neuerkennung wird vorbereitet …');
      const rev = page.revision || 0;
      try {
        const replacement = page.original && page.scanQuad
          ? (await processPhoto(page.original, scanOptions(book || {}, {
            quads: [page.scanQuad], keepOriginal: true, allowBlur: true,
          }), { allowMainThread: true })).pages[0] : {};
        const next = { ...page, ...replacement, label: page.label, status: 'queued',
          ocrQuality: settings.ocrQuality, edited: false, marks: [] };
        if (!await db.savePage(next, { ifRevision: rev })) throw new Error('Die Seite wurde inzwischen geändert.');
        Object.assign(page, next);
        ocr.kick().catch((e) => logError('ocr', e));
        renderRead();
      } catch (e) { toast(e.message || 'Neuerkennung fehlgeschlagen.'); }
      finally { stop(); }
    } else if (c === 'copy') {
      copyText(page.text || '');
    } else if (c === 'another') {
      anotherPhoto(page);
    } else if (c === 'dropImage') {
      if (!(await ask({ title: 'Seitenbild löschen?', message: 'Der Text bleibt erhalten. Danach gibt es für diese Seite keinen Bildausschnitt und kein Seitenbild mehr.',
        buttons: [CANCEL, { label: 'Löschen', value: true, danger: true }] }))) return;
      delete page.image;
      await db.savePage(page);
      toast('Seitenbild gelöscht');
      route();
    } else if (c === 'delete') {
      if (await ask({ title: `${pageName(page)} löschen?`, buttons: [CANCEL, { label: 'Löschen', value: true, danger: true }] })) {
        await db.deletePage(id);
        location.hash = next ? `#/page/${next.id}` : prev ? `#/page/${prev.id}` : `#/book/${page.bookId}`;
      }
    }
  };
}

// ---------- Prüfmodus: alle unsicheren Stellen eines Buchs nacheinander ----------
async function viewReview(bookId, params) {
  const book = await db.getBook(bookId);
  if (!book) { location.hash = '#/scanner'; return; }
  const main = layout({ title: 'Prüfen', back: `#/book/${bookId}`, body: '<div data-role="out"></div>' });
  const $out = main.querySelector('[data-role="out"]');
  const skipped = new Set(); // "pageId:a" – in dieser Runde übersprungen
  let stopped = false;
  onCleanup(() => { stopped = true; document.querySelectorAll('.dialog-wrap').forEach((d) => d.remove()); });
  const total0 = (await db.listPages(bookId)).reduce((s, p) => s + (p.status === 'done' ? (p.uncertain || []).length : 0), 0);
  let doneCount = 0;
  for (;;) {
    if (stopped) return;
    const pages = sortPages(await db.listPages(bookId)).filter((p) => p.status === 'done');
    let page = null, i = -1;
    const startAt = params.get('page');
    const order = startAt ? [...pages.filter((p) => p.id === startAt), ...pages.filter((p) => p.id !== startAt)] : pages;
    for (const p of order) {
      const k = (p.uncertain || []).findIndex((u) => !skipped.has(`${p.id}:${u[0]}:${p.text.slice(u[0], u[1])}`));
      if (k >= 0) { page = p; i = k; break; }
    }
    const left = pages.reduce((s, p) => s + (p.uncertain || []).length, 0);
    if (!page) {
      $out.innerHTML = `<div class="center"><p class="big-check">✓</p><p><b>${left ? 'Alle übrigen Stellen übersprungen.' : 'Keine unsicheren Stellen mehr.'}</b></p>
        <p class="muted">${doneCount} ${doneCount === 1 ? 'Stelle' : 'Stellen'} geprüft${left ? ` · ${left} übersprungen` : ''}.</p>
        <a class="btn primary" href="#/book/${bookId}">Zurück zum Buch</a></div>`;
      return;
    }
    $out.innerHTML = `<p class="muted center">${esc(pageName(page))} · noch ${left} ${left === 1 ? 'Stelle' : 'Stellen'}</p>
      <div class="progress"><span style="width:${total0 ? Math.round(100 * (1 - left / Math.max(total0, left))) : 100}%"></span></div>
      <p class="center"><a class="btn small" href="#/page/${page.id}">Ganze Seite ansehen</a></p>`;
    const r = await correctWord(page, book, i, { review: true, progress: `${pageName(page)} · noch ${left}` });
    if (stopped) return;
    if (!r) { location.hash = `#/book/${bookId}`; return; } // abgebrochen
    if (r === 'skip') { const u = page.uncertain[i]; skipped.add(`${page.id}:${u[0]}:${page.text.slice(u[0], u[1])}`); } else doneCount++;
  }
}

// ---------- Gelernte Korrekturen ----------
async function viewLearned(bookId) {
  const book = await db.getBook(bookId);
  if (!book) { location.hash = '#/scanner'; return; }
  const L = learn.ensure(book);
  const main = layout({ title: 'Gelernte Korrekturen', back: `#/book/${bookId}`, body: '<div data-role="out"></div>' });
  const $out = main.querySelector('[data-role="out"]');
  function render() {
    const fixes = Object.entries(L.fix).sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0], 'de'));
    const words = Object.keys(L.words).sort((a, b) => a.localeCompare(b, 'de'));
    const rules = Object.entries(L.rules).filter(([, n]) => n >= 2);
    const item = (kind, key, html) => `<li class="swipe" data-swipe="${esc(kind + ':' + encodeURIComponent(key))}"><button class="swipe-del">Löschen</button><div class="swipe-body learned-item">${html}</div></li>`;
    $out.innerHTML = `
      <p class="muted">Was du in „${esc(book.title)}“ korrigierst, wird hier gemerkt und auf neuen Seiten automatisch angewendet. Falsch Gelerntes nach links wischen und löschen.</p>
      ${!fixes.length && !words.length ? '<p class="empty">Noch nichts gelernt. Tippe in einer Seite auf ein gelbes Wort und korrigiere es.</p>' : ''}
      ${fixes.length ? `<h2>Ersetzungen</h2><ul class="list" data-role="list">${fixes.map(([a, f]) => item('fix', a,
        `<span><s>${esc(a)}</s> → <b>${esc(f.to)}</b></span><small>${f.n >= learn.SURE_AFTER ? `${f.n}× bestätigt` : 'noch markiert'}</small>`)).join('')}</ul>` : ''}
      ${words.length ? `<h2>Wörter dieses Buchs</h2><ul class="list" data-role="list">${words.map((w) => item('words', w, `<span>${esc(w)}</span>`)).join('')}</ul>` : ''}
      ${rules.length ? `<h2>Typische Verwechslungen</h2><ul class="list" data-role="list">${rules.map(([r, n]) => item('rules', r, `<span>${esc(r)}</span><small>${n}×</small>`)).join('')}</ul>` : ''}
      ${fixes.length || words.length ? '<button class="btn block" data-action="apply">Auf alle unbearbeiteten Seiten anwenden</button>' : ''}`;
    $out.querySelectorAll('[data-role="list"]').forEach((ul) => swipeToDelete(ul, async (k) => {
      const kind = k.slice(0, k.indexOf(':')), key = decodeURIComponent(k.slice(k.indexOf(':') + 1));
      const old = L[kind][key];
      learn.forget(book, kind, key);
      await db.saveBook(book);
      render();
      undoToast('Gelöscht', async () => { L[kind][key] = old; await db.saveBook(book); render(); });
    }));
    const ap = $out.querySelector('[data-action="apply"]');
    if (ap) ap.onclick = async () => {
      const stop = busy('Wird angewendet …');
      try { const n = await reapplyBook(book, null); toast(`${n} ${n === 1 ? 'Seite' : 'Seiten'} aktualisiert`); } finally { stop(); }
    };
  }
  render();
}

// ---------- Suche ----------
async function viewSearch(params) {
  const main = layout({
    title: 'Suche',
    back: '#/scanner',
    body: `
      <div class="search-inline"><input type="search" placeholder="In allen Büchern suchen" data-role="q" value="${esc(params.get('q') || '')}" enterkeyhint="search"></div>
      <div data-role="results"></div>`,
  });
  const $q = main.querySelector('[data-role="q"]');
  const $res = main.querySelector('[data-role="results"]');
  const books = Object.fromEntries((await db.listBooks()).map((b) => [b.id, b]));
  const pages = (await db.allPages()).filter((p) => p.status === 'done');

  function run() {
    const raw = $q.value.trim();
    history.replaceState(null, '', `#/search${raw ? `?q=${encodeURIComponent(raw)}` : ''}`);
    if (raw.length < 2) { $res.innerHTML = '<p class="empty">Mindestens zwei Buchstaben eingeben.</p>'; return; }
    const q = norm(raw);
    const hits = [];
    for (const p of pages) {
      const t = norm(p.text);
      const i = t.indexOf(q);
      if (i < 0) continue;
      let n = 0, j = i;
      while (j >= 0) { n++; j = t.indexOf(q, j + q.length); }
      const from = Math.max(0, i - 50);
      const snip = (from > 0 ? '…' : '') + (p.text || '').slice(from, i + q.length + 70).replace(/\s+/g, ' ') + '…';
      hits.push({ p, n, snip });
    }
    hits.sort((a, b) => (books[a.p.bookId]?.title || '').localeCompare(books[b.p.bookId]?.title || '') || a.p.order - b.p.order);
    $res.innerHTML = hits.length ? `<p class="muted">${hits.reduce((s, h) => s + h.n, 0)} Treffer auf ${hits.length} ${hits.length === 1 ? 'Seite' : 'Seiten'}</p>
      <ul class="list">${hits.map((h) => `<li><a href="#/page/${h.p.id}?q=${encodeURIComponent(raw)}">
        <span class="li-title">${esc(books[h.p.bookId]?.title || '?')} · ${esc(pageName(h.p))}</span>
        <span class="li-sub">${highlight(h.snip, { query: raw })}</span></a></li>`).join('')}</ul>`
      : '<p class="empty">Nichts gefunden.</p>';
  }
  let timer;
  $q.oninput = () => { clearTimeout(timer); timer = setTimeout(run, 200); };
  run();
  if (!$q.value) $q.focus();
}

// ---------- Einstellungen ----------
async function viewSettings() {
  let usage = '';
  if (navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate();
    usage = `${(e.usage / 1048576).toFixed(1)} MB belegt`;
  }
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
  const timed = (await db.allPages({ metadataOnly: true })).filter((p) => p.ms).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10);
  const avg = timed.length ? (timed.reduce((s, p) => s + p.ms, 0) / timed.length / 1000).toFixed(1).replace('.', ',') : null;
  const main = layout({
    title: 'Einstellungen',
    back: '#/',
    body: `
      <h2>Anzeige</h2>
      <div class="segmented" data-role="size">
        ${[[15, 'Klein'], [18, 'Normal'], [21, 'Groß'], [25, 'Sehr groß']].map(([v, l]) => `<button class="${settings.textSize === v ? 'on' : ''}" data-size="${v}">${l}</button>`).join('')}
      </div>
      <p class="text size-preview">Textgröße beim Lesen und Bearbeiten.</p>

      <h2>Texterkennung</h2>
      <label class="toggle"><input type="checkbox" data-set="flow" ${settings.flow ? 'checked' : ''}>
        <span>Zeilen zu Absätzen zusammenfügen<br><small>Silbentrennung am Zeilenende wird aufgelöst.</small></span></label>
      <label class="toggle"><input type="checkbox" data-set="markUncertain" ${settings.markUncertain ? 'checked' : ''}>
        <span>Unsicher erkannte Wörter gelb markieren</span></label>
      <label class="toggle"><input type="checkbox" data-set="liveCamera" ${settings.liveCamera ? 'checked' : ''}>
        <span>Serienmodus (Kamera in der App)<br><small>Auslösen, umblättern, auslösen – Ecken nur prüfen, wenn die Seite nicht sicher erkannt wurde. Aus: Systemkamera mit voller Fotoauflösung.</small></span></label>
      <label class="toggle"><input type="checkbox" data-set="keepImages" ${settings.keepImages ? 'checked' : ''}>
        <span>Seitenbilder behalten<br><small>Zeigt beim Korrigieren den Ausschnitt aus der Buchseite und erlaubt eine neue Erkennung. Etwa 0,1–0,2 MB pro Seite; im Buchmenü wieder löschbar.</small></span></label>
      <label class="toggle"><input type="checkbox" data-set="keepOriginal" ${settings.keepOriginal ? 'checked' : ''}>
        <span>Aufnahme zusätzlich behalten<br><small>Benötigt mehr Speicher und ermöglicht spätere Bildaufbereitung.</small></span></label>
      <label class="toggle">OCR-Modus
        <select data-action="quality" aria-label="OCR-Modus">
          ${[['fast', 'Schnell'], ['balanced', 'Ausgewogen'], ['quality', 'Qualität']].map(([value, name]) =>
            `<option value="${value}" ${settings.ocrQuality === value ? 'selected' : ''}>${name}</option>`).join('')}
        </select>
      </label>
      <label class="toggle"><input type="checkbox" data-set="spell" ${settings.spell ? 'checked' : ''}>
        <span>Wörterbuch-Korrektur<br><small>Behebt typische Fraktur-Verwechslungen (z.&nbsp;B. „Zitze“ → „Hitze“) und markiert unbekannte Wörter.</small></span></label>
      <label class="toggle"><input type="checkbox" data-set="pageMarkers" ${settings.pageMarkers ? 'checked' : ''}>
        <span>Seitenangaben beim Export einfügen</span></label>
      <button class="btn block" data-action="reapply">Alle unbearbeiteten Seiten neu umwandeln</button>

      ${avg ? `<p class="muted">Erkennungsdauer: Ø ${avg} s pro Seite (letzte ${timed.length} Seiten)</p>` : ''}

      <h2>Datensicherung</h2>
      <p class="muted">Deine Texte liegen nur auf diesem iPhone. <b>Wird das App-Symbol vom Home-Bildschirm gelöscht, sind
        alle Daten weg.</b> Erstelle deshalb regelmäßig eine Sicherung (z. B. in iCloud Drive).
        ${localStorage.getItem('lastBackup') ? `Letzte Sicherung: ${new Date(Number(localStorage.getItem('lastBackup'))).toLocaleString('de-DE')}` : 'Noch keine Sicherung erstellt.'}</p>
      <button class="btn block" data-action="backup">Sicherung erstellen</button>
      <button class="btn block" data-action="restore">Sicherung wiederherstellen</button>
      <p class="muted">${esc(usage)}${persisted ? ' · dauerhafter Speicher aktiv' : ''}</p>

      <h2>Prüfen &amp; Fehlersuche</h2>
      <button class="btn block" data-action="selftest">Selbsttest starten</button>
      <div data-role="selftest"></div>
      <label class="toggle"><input type="checkbox" data-action="workers" ${ocr.WORKERS > 1 ? 'checked' : ''}>
        <span>Zwei Rechenkerne für die Texterkennung<br><small>Schneller. Ausschalten, falls die App beim Erkennen abstürzt.</small></span></label>
      <button class="btn block" data-action="log">Fehlerprotokoll anzeigen (${readLog().length})</button>

      <h2>Über</h2>
      <p class="muted">Werkzeugkasten ${APP_VERSION} · Texterkennung: Tesseract (offline) mit Fraktur-Modell „deu_latf“.</p>`,
  });
  main.querySelectorAll('[data-size]').forEach((b) => {
    b.onclick = () => {
      settings.textSize = Number(b.dataset.size); saveSettings();
      main.querySelectorAll('[data-size]').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  main.querySelector('[data-action="workers"]').onchange = (e) => {
    ocr.setWorkers(e.target.checked ? 2 : 1);
    toast('Wird beim nächsten Öffnen der App wirksam');
  };
  main.querySelector('[data-action="selftest"]').onclick = async (e) => {
    const btn = e.target;
    const $out = main.querySelector('[data-role="selftest"]');
    btn.disabled = true;
    btn.textContent = 'Selbsttest läuft …';
    const render = (results) => {
      $out.innerHTML = `<ul class="list">${results.map((r) => `<li class="check">
        <span class="check-icon">${r.ok === true ? '✅' : r.ok === 'warn' ? '⚠️' : '❌'}</span>
        <span><b>${esc(r.name)}</b>${r.detail ? `<br><small>${esc(r.detail)}</small>` : ''}</span></li>`).join('')}</ul>`;
    };
    const results = await runSelfTest(render);
    btn.disabled = false;
    btn.textContent = 'Selbsttest erneut starten';
    const summary = `Werkzeugkasten ${APP_VERSION} – Selbsttest ${new Date().toLocaleString('de-DE')}\n` +
      results.map((r) => `${r.ok === true ? 'OK' : r.ok === 'warn' ? 'WARNUNG' : 'FEHLER'}: ${r.name}${r.detail ? ' – ' + r.detail : ''}`).join('\n');
    const copy = document.createElement('button');
    copy.className = 'btn block';
    copy.textContent = 'Ergebnis kopieren (zum Weitergeben)';
    copy.onclick = () => copyText(summary);
    $out.appendChild(copy);
  };
  main.querySelector('[data-action="log"]').onclick = async () => {
    const log = readLog();
    const text = log.length
      ? log.map((l) => `${l.t} [${l.where}] ${l.msg}${l.stack ? '\n   ' + l.stack : ''}`).join('\n')
      : 'Keine Fehler protokolliert.';
    const choice = await sheet(`${log.length} Einträge`, [
      { label: 'Protokoll kopieren', value: 'copy' },
      { label: 'Protokoll anzeigen', value: 'show' },
      { label: 'Protokoll leeren', value: 'clear', danger: true },
    ]);
    if (choice === 'copy') copyText(`Werkzeugkasten ${APP_VERSION}\n${navigator.userAgent}\n\n${text}`);
    else if (choice === 'show') location.hash = '#/log';
    else if (choice === 'clear') { clearLog(); route(); }
  };
  main.querySelector('[data-action="quality"]').onchange = (e) => { settings.ocrQuality = e.target.value; saveSettings(); };
  main.querySelectorAll('[data-set]').forEach((el) => {
    el.onchange = () => { settings[el.dataset.set] = el.checked; saveSettings(); };
  });
  main.querySelector('[data-action="reapply"]').onclick = async () => {
    const stop = busy('Wird umgewandelt …');
    let n = 0;
    const books = new Map((await db.listBooks()).map((b) => [b.id, b]));
    for (const p of await db.allPages()) {
      if (p.status !== 'done' || p.edited || !p.ocr) continue;
      const r = await remodernize(p.ocr, books.get(p.bookId));
      setConversion(p, r);
      if (await db.savePage(p, { ifRevision: p.revision || 0 })) n++;
    }
    stop();
    toast(`${n} Seiten neu umgewandelt`);
  };
  main.querySelector('[data-action="backup"]').onclick = async () => { await runBackup(); route(); };
  main.querySelector('[data-action="restore"]').onclick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,application/zip,.json,.zip';
    input.onchange = () => { if (input.files[0]) restoreBackup(input.files[0]); };
    input.click();
  };
}

// ---------- Router ----------
async function route() {
  for (const fn of cleanup) { try { await fn(); } catch (e) { console.error(e); } }
  cleanup = [];
  const hash = location.hash.slice(1) || '/';
  const [path, qs] = hash.split('?');
  const params = new URLSearchParams(qs || '');
  const parts = path.split('/').filter(Boolean);
  window.scrollTo(0, 0);
  try {
    if (!parts.length) return await viewHome();
    switch (parts[0]) {
      case 'scanner': return await viewScanner();
      case 'book': return await viewBook(parts[1]);
      case 'page': return await viewPage(parts[1], params);
      case 'crop': return await viewCrop();
      case 'next': return await viewNext();
      case 'search': return await viewSearch(params);
      case 'settings': return await viewSettings();
      case 'log': return viewLog();
      case 'learned': return await viewLearned(parts[1]);
      case 'review': return await viewReview(parts[1], params);
      case 'camera': return await viewCamera(parts[1]);
      default: location.hash = '#/';
    }
  } catch (e) {
    console.error(e);
    logError('route', e);
    $app.innerHTML = `<div class="center"><p>Es ist ein Fehler aufgetreten.</p><p class="muted">${esc(e.message || e)}</p><a class="btn" href="#/">Zur Startseite</a></div>`;
  }
}

installGlobalHandlers();

// Doppelt fotografierte Seite sofort melden
ocr.onUpdate(async (ev) => {
  if (ev.type !== 'done') return;
  const p = await db.getPage(ev.pageId);
  if (!p) return;
  if (p.betterOf) { resolveCandidate(p).catch((e) => logError('zweitfoto', e)); return; }
  if (!ev.duplicateOf) return;
  const old = await db.getPage(ev.duplicateOf);
  if (!old || old.betterOf) return;
  actionToast(`Seite ${ev.label} gibt es schon`, [
    { label: 'Besseres behalten', run: () => keepBetter(p, old).catch((e) => logError('zweitfoto', e)) },
    { label: 'Neue löschen', run: async () => {
      await db.deletePage(p.id);
      undoToast(`Doppelte Seite ${ev.label} gelöscht`, async () => { await db.savePage(p); route(); });
      if (location.hash.includes(p.id)) location.hash = `#/book/${p.bookId}`; else if (location.hash.startsWith('#/book/')) route();
    } },
    { label: 'Vergleichen', run: () => { location.hash = `#/page/${ev.duplicateOf}`; } },
  ]);
});
window.addEventListener('hashchange', route);
route();
// Migration und Altbestände im Leerlauf bearbeiten.
setTimeout(async () => {
  const busyNow = () => document.hidden || captureWork || document.querySelector('.cam, .crop, .editing, .dialog-wrap, .sheet-wrap, .busy');
  try {
    if (busyNow()) return;
    if (!localStorage.getItem('media-v2')) {
      await db.migrateImages({ canContinue: () => !busyNow() });
      if (!busyNow()) localStorage.setItem('media-v2', '1');
    }
    if (busyNow()) return;
    const pending = (await db.allPages({ metadataOnly: true })).filter((p) => p.betterOf && ['done', 'error'].includes(p.status));
    for (const p of pending) {
      if (busyNow()) break;
      const full = await db.getPage(p.id);
      if (full) await resolveCandidate(full);
    }
  } catch (e) { logError('datenpflege', e); }
}, 4500);
ocr.resume().catch((e) => logError('ocr-start', e));

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadController = !!navigator.serviceWorker.controller;
  let accepted = false;
  const isEditing = () => captureWork || document.querySelector('.cam, .crop, .editing, .dialog-wrap, .sheet-wrap, .busy');

  function updateNotice(onActivate) {
    let button = document.querySelector('.update');
    if (!button) {
      button = document.createElement('button');
      button.className = 'toast show update';
      button.textContent = 'Neue Version verfügbar – tippen zum Laden';
      toastHost().appendChild(button);
    }
    button.disabled = false;
    button.onclick = () => {
      if (isEditing()) {
        toast('Aktualisieren ist nach Abschluss der Bearbeitung möglich.');
        return;
      }
      onActivate(button);
    };
  }

  function showWaiting(registration) {
    if (!registration.waiting || !navigator.serviceWorker.controller) return;
    updateNotice((button) => {
      if (!registration.waiting) return;
      accepted = true;
      button.disabled = true;
      registration.waiting.postMessage({ type: 'activate-update' });
    });
  }

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (accepted && !isEditing()) location.reload();
    else if (hadController) updateNotice(() => location.reload());
  });

  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((registration) => {
    showWaiting(registration);
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed') showWaiting(registration);
      });
    });

    let lastCheck = 0;
    async function checkForUpdate() {
      if (document.visibilityState !== 'visible' || !navigator.onLine || Date.now() - lastCheck < 60000) return;
      lastCheck = Date.now();
      try {
        await registration.update();
        showWaiting(registration);
      } catch (e) { logError('sw-update', e); }
    }
    document.addEventListener('visibilitychange', checkForUpdate);
    window.addEventListener('online', checkForUpdate);
    checkForUpdate();
  }).catch((e) => logError('sw', e));
}

// Für automatische Tests
window.__app = { db, ocr, settings, logError };
