import * as db from './db.js';
import * as ocr from './ocr.js';
import * as dewarp from './dewarp.js';
import * as spell from './spell.js';
import * as learn from './learn.js';
import { bookDocx } from './docx.js';
import { modernize } from './modernize.js';
import { installGlobalHandlers, logError, readLog, clearLog } from './log.js';
import { runSelfTest, isStandalone } from './selftest.js';
import {
  loadImage, rotateCanvas, detectCorners, detectSpread, warpPage, preparePage,
  sharpness, SHARPNESS_MIN,
  grayToCanvas, canvasToBlob, releaseCanvas,
} from './image.js';

export const APP_VERSION = '1.6.0';

const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Einstellungen ----------
const settings = Object.assign({ flow: true, markUncertain: true, pageMarkers: false, spell: true, keepImages: true, liveCamera: true, textSize: 18 },
  JSON.parse(localStorage.getItem('settings') || '{}'));
function saveSettings() { localStorage.setItem('settings', JSON.stringify(settings)); applyTextSize(); }
function applyTextSize() { document.documentElement.style.setProperty('--text-size', `${settings.textSize}px`); }
applyTextSize();

// Erkennungsergebnis erneut in Text umwandeln (mit Wörterbuch, falls eingeschaltet)
async function remodernize(ocrResult, book) {
  if (settings.spell) await spell.ready().catch((e) => logError('wortliste', e));
  return modernize(ocrResult, { flow: settings.flow, spell: settings.spell ? spell : null, learned: book ? learn.context(book) : null });
}

// Gelerntes auf andere, unbearbeitete Seiten des Buchs anwenden
async function reapplyBook(book, exceptId, onlyWith = null) {
  let n = 0;
  for (const p of await db.listPages(book.id)) {
    if (p.id === exceptId || p.edited || p.status !== 'done' || !p.ocr) continue;
    if (onlyWith && !onlyWith.some((w) => learn.occurrences([p], w))) continue;
    const r = await remodernize(p.ocr, book);
    if (r.text === p.text && JSON.stringify(r.uncertain) === JSON.stringify(p.uncertain)) continue;
    Object.assign(p, { text: r.text, uncertain: r.uncertain, headings: r.headings });
    await db.savePage(p);
    n++;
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

function toast(msg, ms = 2200) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, ms);
}

// Hinweis mit Aktionsknöpfen
function actionToast(msg, actions, ms = 8000) {
  const t = document.createElement('div');
  t.className = 'toast undo action';
  t.innerHTML = `<span>${esc(msg)}</span>${actions.map((a, i) => `<button data-i="${i}">${esc(a.label)}</button>`).join('')}`;
  document.body.appendChild(t);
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
  document.body.appendChild(t);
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
function ask({ title, message = '', input = null, media = null, buttons = [{ label: 'OK', value: true, primary: true }] }) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'dialog-wrap';
    el.innerHTML = `<form class="dialog" novalidate>
      ${title ? `<h3>${esc(title)}</h3>` : ''}
      ${message ? `<p>${esc(message)}</p>` : ''}
      ${input ? `<input class="dialog-input" value="${esc(input.value || '')}" placeholder="${esc(input.placeholder || '')}"
        ${input.numeric ? 'inputmode="numeric" pattern="[0-9]*"' : ''} enterkeyhint="done" autocomplete="off">` : ''}
      <div class="dialog-buttons ${buttons.length > 2 ? 'stacked' : ''}">
        ${buttons.map((b, i) => `<button type="${b.primary ? 'submit' : 'button'}" data-i="${i}" class="btn ${b.primary ? 'primary' : ''} ${b.danger ? 'danger' : ''}">${esc(b.label)}</button>`).join('')}
      </div></form>`;
    const form = el.querySelector('form');
    const field = el.querySelector('.dialog-input');
    if (media) form.insertBefore(media, form.querySelector('h3') ? form.querySelector('h3').nextSibling : form.firstChild);
    const done = (b) => {
      el.remove();
      if (!b || b.value == null) return resolve(null);
      resolve(field ? { value: b.value, text: field.value.trim() } : b.value);
    };
    form.onsubmit = (e) => { e.preventDefault(); done(buttons.find((b) => b.primary)); };
    el.querySelectorAll('button[type="button"]').forEach((btn) => { btn.onclick = () => done(buttons[Number(btn.dataset.i)]); });
    el.addEventListener('click', (e) => { if (e.target === el) done(null); });
    document.body.appendChild(el);
    if (field) { field.focus(); field.select(); }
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
  const byScan = [...pages].sort((a, b) => a.order - b.order);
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

function highlight(text, { uncertain = [], query = '', headings = [] } = {}) {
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
  return main;
}

async function viewScanner() {
  const books = await db.listBooks();
  const pages = await db.allPages();
  const count = {};
  for (const p of pages) count[p.bookId] = (count[p.bookId] || 0) + 1;
  const lastBackup = Number(localStorage.getItem('lastBackup') || 0);
  const newSince = pages.filter((p) => p.status === 'done' && (p.updatedAt || 0) > lastBackup).length;
  const remind = newSince >= 20 && Date.now() - lastBackup > 14 * 86400000;
  const main = layout({
    title: 'Fraktur-Scanner',
    back: '#/',
    actions: '<a class="bar-btn" href="#/search" aria-label="Suchen">⌕</a>',
    body: `
      ${remind ? `<a class="notice" href="#/settings">💾 ${newSince} Seiten sind noch nicht gesichert${lastBackup ? ` (letzte Sicherung ${new Date(lastBackup).toLocaleDateString('de-DE')})` : ''}. Jetzt Sicherung erstellen ›</a>` : ''}
      <button class="btn primary block" data-action="new-book">＋ Neues Buch</button>
      ${books.length ? `<ul class="list">${books.map((b) => `
        <li><a href="#/book/${b.id}">
          <span class="li-title">${esc(b.title)}</span>
          <span class="li-sub">${count[b.id] || 0} Seiten · ${new Date(b.updatedAt).toLocaleDateString('de-DE')}</span>
        </a></li>`).join('')}</ul>`
        : '<p class="empty">Noch keine Bücher. Lege ein Buch an und fotografiere die erste Seite.</p>'}`,
  });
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
      <ul class="list pages" data-role="pages"></ul>`,
  });

  const $pages = main.querySelector('[data-role="pages"]');
  const $filter = main.querySelector('[data-role="filter"]');
  const $gaps = main.querySelector('[data-role="gaps"]');
  let pages = [];

  async function render() {
    pages = sortPages(await db.listPages(id));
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
  await render();
  $filter.oninput = render;
  swipeToDelete($pages, async (pageId) => {
    const p = pages.find((x) => x.id === pageId);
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
    if (settings.liveCamera && liveCameraAvailable()) { location.hash = `#/camera/${id}`; return; }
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
    const imgBytes = allP.filter((p) => p.status === 'done' && p.image).reduce((s, p) => s + (p.image.size || 0), 0);
    const choice = await sheet(book.title, [
      { label: 'Ganzes Buch teilen (Notizen, Pages …)', value: 'share' },
      { label: 'Als Word-Datei für Pages (mit Überschriften)', value: 'docx' },
      { label: 'Als Textdatei teilen / sichern', value: 'file' },
      { label: 'Text kopieren', value: 'copy' },
      { label: settings.pageMarkers ? 'Seitenangaben im Export: an' : 'Seitenangaben im Export: aus', value: 'markers' },
      { label: `Gelernte Korrekturen (${learn.count(book)})`, value: 'learned' },
      ...(imgBytes ? [{ label: `Seitenbilder löschen (${(imgBytes / 1048576).toFixed(1)} MB)`, value: 'dropImages' }] : []),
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
    if (choice === 'dropImages') {
      if (!(await ask({ title: 'Seitenbilder löschen?', message: 'Der Text bleibt erhalten. Danach gibt es beim Korrigieren keinen Bildausschnitt mehr, und die Seiten können nicht neu erkannt werden.',
        buttons: [CANCEL, { label: 'Löschen', value: true, danger: true }] }))) return;
      for (const p of allP) if (p.status === 'done' && p.image) { delete p.image; await db.savePage(p); }
      toast('Seitenbilder gelöscht');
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

// ---------- Seite speichern (aus Zuschneiden und Serienmodus) ----------
async function storeScan(bookId, warped) {
  const { bin, regions } = preparePage(warped, ocr.WORKERS, { dewarp });
  const c = grayToCanvas(bin);
  const blob = await canvasToBlob(c, 'image/png');
  releaseCanvas(c);
  const order = await db.nextOrder(bookId);
  await db.savePage({
    id: db.uid(), bookId, order, label: '', status: 'queued',
    image: blob, regions, text: '', createdAt: Date.now(),
  });
  await db.touchBook(bookId);
}

// Seitenerkennung plausibel? (sonst Ecken von Hand prüfen lassen)
const FALLBACK_Q = JSON.stringify([[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]]);
function quadOk(q) {
  if (JSON.stringify(q) === FALLBACK_Q) return false;
  let a = 0;
  for (let i = 0; i < 4; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1; }
  a = Math.abs(a) / 2;
  return a > 0.12 && a < 0.97;
}

// ---------- Zuschneiden ----------
let cropState = null;

function startCrop(bookId, files, fromCamera) {
  cropState = { bookId, files, index: 0, fromCamera, added: 0 };
  if (location.hash === '#/crop') route(); else location.hash = '#/crop';
}

async function viewCrop() {
  if (!cropState) { history.back(); return; }
  const st = cropState;
  const file = st.files[st.index];
  const total = st.files.length;
  const main = layout({
    title: total > 1 ? `Seite zuschneiden (${st.index + 1}/${total})` : 'Seite zuschneiden',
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
        <button class="btn" data-action="spread">📖 Doppelseite</button>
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
  let spread = localStorage.getItem(spreadKey) === '1';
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

  // Seite aufbereiten und in die Warteschlange stellen
  async function store(warpedList) {
    for (const warped of warpedList) await storeOne(warped);
    releaseCanvas(source);
    ocr.kick();
  }
  async function storeOne(warped) {
    await storeScan(st.bookId, warped);
    st.added++;
  }

  // Unscharf? Dann nachfragen. true = trotzdem verwenden
  async function blurCheck(warpedList) {
    if (warpedList.every((w) => sharpness(w) >= SHARPNESS_MIN)) return true;
    const use = await ask({ title: 'Foto unscharf', message: 'Das Foto wirkt unscharf oder verwackelt. Die Texterkennung wird dadurch deutlich schlechter.',
      buttons: [{ label: 'Trotzdem verwenden', value: true }, { label: 'Neu fotografieren', value: false, primary: true }] });
    if (!use) {
      releaseCanvas(source);
      if (st.returnTo) { cropState = null; location.hash = st.returnTo; } else if (st.fromCamera) { st.retake = true; location.hash = '#/next'; } else nextCrop();
    }
    return !!use;
  }

  main.querySelector('[data-action="ok"]').onclick = async () => {
    let stop = busy('Seite wird aufbereitet …');
    try {
      await new Promise((r) => setTimeout(r, 30));
      const warped = quads.map((c) => warpPage(source, c));
      stop();
      if (!(await blurCheck(warped))) return;
      stop = busy('Seite wird aufbereitet …');
      await store(warped);
    } catch (e) {
      logError('crop', e);
      toast('Fehler beim Aufbereiten: ' + (e.message || e));
    } finally {
      stop();
    }
    if (st.returnTo) { cropState = null; location.hash = st.returnTo; } else if (st.fromCamera) { cropState = null; location.hash = `#/book/${st.bookId}`; } else nextCrop();
  };

  // Speichern und sofort die Kamera für die nächste Seite öffnen.
  // Die Kamera muss noch im selben Tippen geöffnet werden (Safari), daher erst danach speichern.
  const okNext = main.querySelector('[data-action="ok-next"]');
  if (okNext) okNext.onclick = () => {
    let warped;
    try { warped = quads.map((c) => warpPage(source, c)); } catch (e) { logError('crop', e); toast('Fehler beim Aufbereiten'); return; }
    if (warped.some((w) => sharpness(w) < SHARPNESS_MIN)) {
      blurCheck(warped).then(async (use) => { if (use) { await store(warped); location.hash = '#/next'; } });
      return;
    }
    const picked = pickFiles({ camera: true });
    location.hash = '#/next';
    store(warped).catch((e) => { logError('crop', e); toast('Fehler beim Speichern: ' + (e.message || e)); });
    picked.then((files) => { if (files.length) startCrop(st.bookId, files, true); });
  };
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
  const book = await db.getBook(bookId);
  if (!book) { location.hash = '#/scanner'; return; }
  const spreadKey = `spread:${bookId}`;
  let spread = localStorage.getItem(spreadKey) === '1';
  $app.innerHTML = `<div class="cam">
      <video playsinline muted autoplay data-role="video"></video>
      <svg class="cam-overlay" data-role="overlay"></svg>
      <div class="cam-top">
        <a class="cam-btn" href="#/book/${bookId}">Fertig</a>
        <span class="cam-count" data-role="count">${camSession && camSession.bookId === bookId ? camSession.count : 0} Seiten</span>
        <button class="cam-btn ${spread ? 'active' : ''}" data-action="spread">📖 Doppelseite</button>
      </div>
      <p class="cam-hint" data-role="hint">Seite ins Bild halten – der Rahmen zeigt, was erkannt wird.</p>
      <div class="cam-bottom">
        <button class="cam-btn" data-action="system">Systemkamera</button>
        <button class="shutter" data-action="shoot" aria-label="Auslösen"></button>
        <span class="cam-thumb" data-role="thumb"></span>
      </div>
      <div class="cam-flash" data-role="flash"></div>
    </div>`;
  const $ = (sel) => $app.querySelector(sel);
  const video = $('[data-role="video"]'), overlay = $('[data-role="overlay"]');
  if (!camSession || camSession.bookId !== bookId) camSession = { bookId, count: 0 };
  let stream = null, timer = null, stopped = false, count = camSession.count, saving = Promise.resolve();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (stream) stream.getTracks().forEach((t) => t.stop());
  };
  onCleanup(stop);
  document.body.classList.add('cam-open');
  onCleanup(() => document.body.classList.remove('cam-open'));
  const fallback = async (why) => {
    stop();
    if (why) toast(why);
    const files = await pickFiles({ camera: true });
    if (files.length) startCrop(bookId, files, true); else location.hash = `#/book/${bookId}`;
  };
  $('[data-action="system"]').onclick = () => fallback();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
    });
  } catch (e) {
    logError('kamera', e);
    $('[data-role="hint"]').textContent = 'Kamera nicht verfügbar – bitte den Kamerazugriff erlauben oder die Systemkamera verwenden.';
    return;
  }
  if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
  video.srcObject = stream;
  await video.play().catch(() => {});
  await new Promise((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));

  const grab = (maxSide) => {
    const k = maxSide ? Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight)) : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    return c;
  };
  const detect = (c) => (spread ? detectSpread(c) : [detectCorners(c)]);
  // Video füllt den Bildschirm (object-fit: cover) – Koordinaten umrechnen
  const toScreen = ([x, y]) => {
    const vw = video.videoWidth, vh = video.videoHeight, sw = video.clientWidth, sh = video.clientHeight;
    const s = Math.max(sw / vw, sh / vh);
    return [x * vw * s - (vw * s - sw) / 2, y * vh * s - (vh * s - sh) / 2];
  };
  const drawLive = (quads, ok) => {
    overlay.setAttribute('viewBox', `0 0 ${video.clientWidth} ${video.clientHeight}`);
    overlay.innerHTML = quads.map((q) => `<polygon class="${ok ? 'live-ok' : 'live-bad'}" points="${q.map(toScreen).map((p) => p.join(',')).join(' ')}"/>`).join('');
  };
  timer = setInterval(() => {
    if (stopped || document.hidden || !video.videoWidth) return;
    const c = grab(400);
    const qs = detect(c);
    releaseCanvas(c);
    drawLive(qs, qs.every(quadOk));
  }, 500);

  $('[data-action="spread"]').onclick = (e) => {
    spread = !spread;
    localStorage.setItem(spreadKey, spread ? '1' : '0');
    e.currentTarget.classList.toggle('active', spread);
    toast(spread ? 'Doppelseite: beide Seiten werden getrennt erkannt' : 'Einzelseite');
  };
  const flash = (cls) => { const f = $('[data-role="flash"]'); f.className = `cam-flash ${cls}`; setTimeout(() => { f.className = 'cam-flash'; }, 350); };
  $('[data-action="shoot"]').onclick = async () => {
    if (!video.videoWidth) return;
    const frame = grab(0);
    const qs = detect(frame);
    if (!qs.every(quadOk)) {
      // Seite nicht sicher erkannt: Ecken von Hand prüfen, danach zurück zur Kamera
      stop();
      cropState = { bookId, files: [frame], index: 0, fromCamera: true, added: 0, returnTo: `#/camera/${bookId}` };
      location.hash = '#/crop';
      return;
    }
    const warped = qs.map((q) => warpPage(frame, q));
    if (warped.some((w) => sharpness(w) < SHARPNESS_MIN)) {
      releaseCanvas(frame);
      flash('bad');
      toast('Unscharf – bitte ruhig halten und nochmal auslösen');
      return;
    }
    flash('ok');
    count += warped.length;
    camSession.count = count;
    $('[data-role="count"]').textContent = `${count} ${count === 1 ? 'Seite' : 'Seiten'}`;
    const thumb = grab(160);
    $('[data-role="thumb"]').style.backgroundImage = `url(${thumb.toDataURL('image/jpeg', 0.6)})`;
    releaseCanvas(thumb);
    releaseCanvas(frame);
    // nacheinander speichern, damit die Reihenfolge stimmt
    saving = saving.then(async () => { for (const w of warped) await storeScan(bookId, w); ocr.kick(); })
      .catch((e) => { logError('kamera', e); toast('Fehler beim Speichern: ' + (e.message || e)); });
  };
  $app.querySelector('.cam-top a').onclick = async (e) => { e.preventDefault(); await saving; camSession = null; location.hash = `#/book/${bookId}`; };
  $('[data-role="hint"]').textContent = `Grüner Rahmen = Seite erkannt. Auslösen, umblättern, auslösen … (${video.videoWidth}×${video.videoHeight})`;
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

// Ausschnitt rund um ein Wort (bei Silbentrennung beide Zeilenstücke untereinander)
async function wordCrop(page, boxes) {
  if (!boxes || !boxes.length || !page.image) return null;
  let bmp;
  try { bmp = await pageBitmap(page); } catch { return null; }
  if (!bmp) return null;
  const parts = boxes.map(([x0, y0, x1, y1]) => {
    const h = Math.max(12, y1 - y0);
    const sx = Math.max(0, Math.round(x0 - h * 6)), ex = Math.min(bmp.width, Math.round(x1 + h * 6));
    const sy = Math.max(0, Math.round(y0 - h * 0.9)), ey = Math.min(bmp.height, Math.round(y1 + h * 0.9));
    return { sx, sy, w: ex - sx, h: ey - sy, box: [x0, y0, x1, y1] };
  });
  const W = Math.max(...parts.map((p) => p.w)), gap = 6;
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
  c.className = 'word-crop';
  return c;
}

// Dialog für ein unsicheres Wort. Ergebnis: { value: 'keep'|'fix'|'skip', text } oder null
async function wordDialog(page, i, { review = false, progress = '' } = {}) {
  const u = page.uncertain[i];
  const [a, b] = u;
  const t = page.text;
  const before = t.slice(Math.max(0, a - 40), a).replace(/\s+/g, ' ');
  const after = t.slice(b, b + 40).replace(/\s+/g, ' ');
  const media = await wordCrop(page, u[3]);
  const buttons = review
    ? [{ label: 'Übernehmen', value: 'fix', primary: true }, { label: 'Passt so', value: 'keep' }, { label: 'Überspringen', value: 'skip' }]
    : [{ label: 'Passt so', value: 'keep' }, { label: 'Übernehmen', value: 'fix', primary: true }];
  return ask({ title: progress || 'Wort korrigieren', media, message: `…${before}[ ${t.slice(a, b)} ]${after}…`, input: { value: t.slice(a, b) }, buttons });
}

// Wort korrigieren bzw. bestätigen, daraus lernen, Rückgängig anbieten. true = geändert
async function correctWord(page, book, i, opts = {}) {
  const r = await wordDialog(page, i, opts);
  if (!r || r.value === 'skip') return r && r.value === 'skip' ? 'skip' : false;
  await applyWord(page, book, i, r.value === 'keep' ? null : r.text, { offer: !opts.review });
  return true;
}

async function applyWord(page, book, i, newWord, { offer = true } = {}) {
  const u = page.uncertain[i];
  const [a, b] = u;
  const raw = u[2] || '';
  const t = page.text;
  const shown = t.slice(a, b);
  const word = newWord == null ? shown : newWord;
  const undoPage = { text: page.text, uncertain: page.uncertain, edited: page.edited };
  if (book) Object.assign(book, await db.getBook(book.id)); // aktuellen Stand holen
  const undoLearned = book ? JSON.stringify(book.learned || {}) : null;
  const delta = word.length - (b - a);
  page.text = t.slice(0, a) + word + t.slice(b);
  page.uncertain = page.uncertain.filter((_, k) => k !== i).map((x) => (x[0] >= b ? [x[0] + delta, x[1] + delta, ...x.slice(2)] : x));
  if (word !== shown) page.edited = true;
  await db.savePage(page);
  undoToast(word === shown ? `„${shown}“ bestätigt` : `„${shown}“ → „${word}“`, async () => {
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

// ---------- Einzelne Seite ----------
async function viewPage(id, params) {
  const page = await db.getPage(id);
  if (!page) { location.hash = '#/scanner'; return; }
  const book = await db.getBook(page.bookId);
  const pages = sortPages(await db.listPages(page.bookId));
  const idx = pages.findIndex((p) => p.id === id);
  const prev = pages[idx - 1], next = pages[idx + 1];
  const query = params.get('q') || '';

  const main = layout({
    title: pageName(page),
    back: `#/book/${page.bookId}`,
    actions: '<button class="bar-btn" data-action="menu" aria-label="Mehr">⋯</button>',
    cls: 'page-view',
    body: `
      <div class="pager">
        ${prev ? `<a class="btn small" href="#/page/${prev.id}">‹ ${esc(pageName(prev))}</a>` : '<span></span>'}
        <span class="pager-book">${esc(book ? book.title : '')}</span>
        ${next ? `<a class="btn small" href="#/page/${next.id}">${esc(pageName(next))} ›</a>` : '<span></span>'}
      </div>
      <div data-role="body"></div>`,
  });
  const $body = main.querySelector('[data-role="body"]');
  let editing = false;

  function renderRead() {
    if (page.status === 'queued' || page.status === 'processing') {
      const pr = Math.round((ocr.progressOf(id) || 0) * 100);
      $body.innerHTML = `<div class="center"><div class="spinner"></div><p>${page.status === 'queued' ? 'Wartet auf die Texterkennung …' : `Text wird erkannt … ${pr} %`}</p></div>`;
      return;
    }
    if (page.status === 'error') {
      $body.innerHTML = `<div class="center"><p>Die Erkennung ist fehlgeschlagen.</p><p class="muted">${esc(page.error || '')}</p>
        ${page.image ? '<button class="btn primary" data-action="retry">Erneut versuchen</button>' : ''}</div>`;
      const r = $body.querySelector('[data-action="retry"]');
      if (r) r.onclick = async () => { page.status = 'queued'; await db.savePage(page); ocr.kick(); renderRead(); };
      return;
    }
    $body.innerHTML = `
      ${settings.markUncertain && page.uncertain && page.uncertain.length ? `<p class="legend"><mark class="unsure">${page.uncertain.length} ${page.uncertain.length === 1 ? 'Stelle' : 'Stellen'}</mark> unsicher erkannt – zum Korrigieren antippen. <a href="#/review/${page.bookId}?page=${page.id}">Nacheinander prüfen ›</a></p>` : ''}
      <article class="text" data-role="text">${highlight(page.text || '', { uncertain: page.uncertain || [], query, headings: page.headings }) || '<i class="muted">Kein Text erkannt.</i>'}</article>
      <div class="btn-row sticky-bottom">
        <button class="btn" data-action="share">Teilen</button>
        <button class="btn primary" data-action="edit">Bearbeiten</button>
      </div>`;
    $body.querySelector('[data-action="edit"]').onclick = renderEdit;
    // Unsicheres Wort antippen -> direkt korrigieren (mit Bildausschnitt, falls vorhanden)
    $body.querySelector('[data-role="text"]').onclick = async (e) => {
      const m = e.target.closest('mark.unsure');
      if (!m) return;
      const done = await correctWord(page, book, Number(m.dataset.u));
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
  }

  function renderEdit() {
    editing = true;
    $body.innerHTML = `
      ${page.uncertain && page.uncertain.length ? '<p class="legend">Hinweis: Nach dem freien Bearbeiten verschwinden die gelben Markierungen. Einzelne gelbe Wörter kannst du auch direkt im Text antippen.</p>' : ''}
      <textarea class="editor" data-role="editor" spellcheck="true" lang="de">${esc(page.text || '')}</textarea>
      <div class="btn-row sticky-bottom">
        <button class="btn primary block" data-action="done">Fertig</button>
      </div>`;
    const ta = $body.querySelector('[data-role="editor"]');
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
    let timer;
    const save = async () => {
      clearTimeout(timer);
      if (ta.value !== page.text) {
        page.text = ta.value;
        page.edited = true;
        page.uncertain = []; // Positionen stimmen nach freier Bearbeitung nicht mehr
        await db.savePage(page);
      }
    };
    ta.oninput = () => { clearTimeout(timer); timer = setTimeout(save, 600); };
    onCleanup(async () => { await save(); await learnEdit(); });
    $body.querySelector('[data-action="done"]').onclick = async () => {
      await save(); editing = false; renderRead();
      const pairs = await learnEdit();
      if (book && pairs.length) await offerApply(book, id, pairs);
    };
    ta.focus();
  }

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

  $app.querySelector('[data-action="menu"]').onclick = async () => {
    const items = [
      { label: 'Seitenzahl ändern', value: 'label' },
    ];
    if (page.ocr) items.push({ label: page.edited ? 'Änderungen verwerfen (neu umwandeln)' : 'Neu umwandeln', value: 'redo' });
    if (page.image && page.status === 'done') items.push({ label: 'Text neu erkennen (aus Seitenbild)', value: 'reocr' });
    items.push({ label: 'Text kopieren', value: 'copy' });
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
      Object.assign(page, { text: r.text, uncertain: r.uncertain, headings: r.headings, edited: false });
      await db.savePage(page);
      renderRead();
    } else if (c === 'reocr') {
      if (page.edited && !(await ask({ title: 'Neu erkennen?', message: 'Deine Korrekturen an dieser Seite gehen dabei verloren.',
        buttons: [CANCEL, { label: 'Neu erkennen', value: true, danger: true }] }))) return;
      Object.assign(page, { status: 'queued', edited: false });
      await db.savePage(page);
      ocr.kick();
      renderRead();
    } else if (c === 'copy') {
      copyText(page.text || '');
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
  const timed = (await db.allPages()).filter((p) => p.ms).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10);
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
    else if (choice === 'show') showTextFallback(text, 'Fehlerprotokoll');
    else if (choice === 'clear') { clearLog(); route(); }
  };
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
      Object.assign(p, { text: r.text, uncertain: r.uncertain, headings: r.headings });
      await db.savePage(p);
      n++;
    }
    stop();
    toast(`${n} Seiten neu umgewandelt`);
  };
  main.querySelector('[data-action="backup"]').onclick = async () => {
    const data = await db.exportAll();
    const name = `Werkzeugkasten-Sicherung-${new Date().toISOString().slice(0, 10)}.json`;
    const file = new File([JSON.stringify(data)], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        localStorage.setItem('lastBackup', String(Date.now()));
        toast('Sicherung erstellt');
      } catch (e) {
        if (e && e.name === 'NotAllowedError') {
          // Safari: zu lange seit dem Tippen – mit einem zweiten Tippen erneut versuchen
          if (await sheet('Sicherung ist bereit', [{ label: 'Sicherung teilen / speichern', value: 'go' }])) {
            try { await navigator.share({ files: [file], title: name }); localStorage.setItem('lastBackup', String(Date.now())); toast('Sicherung erstellt'); } catch (e2) { if (e2.name !== 'AbortError') logError('backup', e2); }
          }
        } else if (e && e.name !== 'AbortError') { logError('backup', e); ask({ title: 'Sicherung fehlgeschlagen', message: String(e.message || e) }); }
      }
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = name; a.click();
    }
  };
  main.querySelector('[data-action="restore"]').onclick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.onchange = async () => {
      try {
        const data = JSON.parse(await input.files[0].text());
        if (!(await ask({ title: 'Sicherung einspielen?', message: `${data.books?.length || 0} Bücher und ${data.pages?.length || 0} Seiten. Gleiche Bücher/Seiten auf diesem iPhone werden dabei überschrieben.`,
          buttons: [CANCEL, { label: 'Einspielen', value: true, primary: true }] }))) return;
        await db.importAll(data);
        toast('Sicherung wiederhergestellt');
      } catch (e) {
        ask({ title: 'Wiederherstellen fehlgeschlagen', message: String(e.message || e) });
      }
    };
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
  if (ev.type !== 'done' || !ev.duplicateOf) return;
  const p = await db.getPage(ev.pageId);
  if (!p) return;
  actionToast(`Seite ${ev.label} gibt es schon`, [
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
ocr.resume();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch((e) => logError('sw', e));
  // Neue Version wurde im Hintergrund geladen
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    const t = document.createElement('button');
    t.className = 'toast show update';
    t.textContent = 'Neue Version verfügbar – tippen zum Laden';
    t.onclick = () => location.reload();
    document.body.appendChild(t);
  });
}

// Für automatische Tests
window.__app = { db, ocr, settings };
