import * as db from './db.js';
import * as ocr from './ocr.js';
import { modernize } from './modernize.js';
import {
  loadImage, rotateCanvas, detectCorners, warpPage, preprocess, detectRegions, splitStrips,
  grayToCanvas, canvasToBlob, releaseCanvas,
} from './image.js';

export const APP_VERSION = '1.1.0';

const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Einstellungen ----------
const settings = Object.assign({ flow: true, markUncertain: true, pageMarkers: false },
  JSON.parse(localStorage.getItem('settings') || '{}'));
function saveSettings() { localStorage.setItem('settings', JSON.stringify(settings)); }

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
    document.body.appendChild(input);
    input.click();
  });
}

function pageName(p) {
  return p.label ? `Seite ${p.label}` : `Ohne Seitenzahl (Scan ${p.order})`;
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
    default: return p.edited ? '<span class="badge ok">Bearbeitet</span>' : '';
  }
}

async function share({ title, text, asFile }) {
  try {
    if (asFile) {
      const file = new File([text], `${title.replace(/[\\/:*?"<>|]/g, '_')}.txt`, { type: 'text/plain' });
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
    if (e && e.name !== 'AbortError') toast('Teilen fehlgeschlagen');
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

function highlight(text, { uncertain = [], query = '' } = {}) {
  let html = '';
  if (settings.markUncertain && uncertain.length && Array.isArray(uncertain[0])) {
    let pos = 0;
    for (const [a, b] of uncertain) {
      if (a < pos || b > text.length) continue;
      html += esc(text.slice(pos, a)) + `<mark class="unsure">${esc(text.slice(a, b))}</mark>`;
      pos = b;
    }
    html += esc(text.slice(pos));
  } else {
    html = esc(text);
  }
  if (query) {
    const q = esc(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    html = html.replace(new RegExp(`(${q})(?![^<]*>)`, 'giu'), '<mark class="hit">$1</mark>');
  }
  return html;
}

// ---------- Ansichten ----------
async function viewHome() {
  const main = layout({
    title: 'Werkzeugkasten',
    actions: '<a class="bar-btn" href="#/settings" aria-label="Einstellungen">⚙︎</a>',
    body: `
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
  const main = layout({
    title: 'Fraktur-Scanner',
    back: '#/',
    actions: '<a class="bar-btn" href="#/search" aria-label="Suchen">⌕</a>',
    body: `
      <button class="btn primary block" data-action="new-book">＋ Neues Buch</button>
      ${books.length ? `<ul class="list">${books.map((b) => `
        <li><a href="#/book/${b.id}">
          <span class="li-title">${esc(b.title)}</span>
          <span class="li-sub">${count[b.id] || 0} Seiten · ${new Date(b.updatedAt).toLocaleDateString('de-DE')}</span>
        </a></li>`).join('')}</ul>`
        : '<p class="empty">Noch keine Bücher. Lege ein Buch an und fotografiere die erste Seite.</p>'}`,
  });
  main.querySelector('[data-action="new-book"]').onclick = async () => {
    const title = prompt('Titel des Buchs:');
    if (!title || !title.trim()) return;
    const b = await db.createBook(title.trim());
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    location.hash = `#/book/${b.id}`;
  };
}

async function viewBook(id) {
  const book = await db.getBook(id);
  if (!book) { location.hash = '#/scanner'; return; }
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
      <ul class="list pages" data-role="pages"></ul>`,
  });

  const $pages = main.querySelector('[data-role="pages"]');
  const $filter = main.querySelector('[data-role="filter"]');
  const $gaps = main.querySelector('[data-role="gaps"]');
  let pages = [];

  async function render() {
    pages = sortPages(await db.listPages(id));
    const g = pageGaps(pages);
    $gaps.innerHTML = g.min != null ? `<div class="gaps">
        <b>Seiten ${g.min}–${g.max}</b> · ${pages.length} gescannt
        ${g.missing.length ? `<br>Es fehlen noch: ${esc(ranges(g.missing))}` : '<br>Keine Lücken ✓'}
        ${g.dupes.length ? `<br><span class="warn">Doppelt: ${esc(ranges(g.dupes))}</span>` : ''}
      </div>` : '';
    const q = norm($filter.value.trim());
    const shown = q ? pages.filter((p) => norm(p.text).includes(q)) : pages;
    if (!pages.length) {
      $pages.innerHTML = '<li class="empty">Noch keine Seiten. Tipp: Buch flach hinlegen, gutes Licht, eine Seite pro Foto.</li>';
      return;
    }
    $pages.innerHTML = shown.map((p) => `
      <li data-page="${p.id}"><a href="#/page/${p.id}${q ? `?q=${encodeURIComponent($filter.value.trim())}` : ''}">
        <span class="li-title">${esc(pageName(p))} ${statusBadge(p, ocr.progressOf(p.id))}</span>
        <span class="li-sub">${p.status === 'done' ? esc(snippet(p.text)) || '<i>kein Text erkannt</i>' : p.status === 'error' ? esc(p.error || '') : '&nbsp;'}</span>
      </a></li>`).join('') || '<li class="empty">Keine Treffer.</li>';
  }
  await render();
  $filter.oninput = render;

  onCleanup(ocr.onUpdate((ev) => {
    if (ev.type === 'progress') {
      const li = $pages.querySelector(`[data-page="${ev.pageId}"] .badge`);
      if (li) li.textContent = `Erkenne … ${Math.round(ev.progress * 100)} %`;
    } else if (ev.bookId === id || ev.type === 'idle') {
      render();
    }
  }));

  main.querySelector('[data-action="camera"]').onclick = async () => {
    const files = await pickFiles({ camera: true });
    if (files.length) startCrop(id, files, true);
  };
  main.querySelector('[data-action="library"]').onclick = async () => {
    const files = await pickFiles({ multiple: true });
    if (files.length) startCrop(id, files, false);
  };
  $app.querySelector('[data-action="menu"]').onclick = async () => {
    const choice = await sheet(book.title, [
      { label: 'Ganzes Buch teilen (Notizen, Pages …)', value: 'share' },
      { label: 'Als Textdatei teilen / sichern', value: 'file' },
      { label: 'Text kopieren', value: 'copy' },
      { label: settings.pageMarkers ? 'Seitenangaben im Export: an' : 'Seitenangaben im Export: aus', value: 'markers' },
      { label: 'Umbenennen', value: 'rename' },
      { label: 'Buch löschen', value: 'delete', danger: true },
    ]);
    if (!choice) return;
    if (choice === 'markers') {
      settings.pageMarkers = !settings.pageMarkers; saveSettings();
      toast(settings.pageMarkers ? 'Seitenangaben werden mit exportiert' : 'Export ohne Seitenangaben');
      return;
    }
    if (choice === 'rename') {
      const t = prompt('Neuer Titel:', book.title);
      if (t && t.trim()) { book.title = t.trim(); await db.saveBook(book); route(); }
      return;
    }
    if (choice === 'delete') {
      if (confirm(`„${book.title}“ mit allen Seiten löschen? Das kann nicht rückgängig gemacht werden.`)) {
        await db.deleteBook(id);
        location.hash = '#/scanner';
      }
      return;
    }
    const text = await bookText(book, sortPages(await db.listPages(id)));
    if (choice === 'copy') {
      await navigator.clipboard.writeText(text);
      toast('Text kopiert');
    } else {
      share({ title: book.title, text, asFile: choice === 'file' });
    }
  };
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
    back: `#/book/${st.bookId}`,
    cls: 'crop',
    body: `
      <div class="crop-stage" data-role="stage">
        <canvas data-role="img"></canvas>
        <svg data-role="svg"></svg>
        <canvas class="loupe" data-role="loupe" width="130" height="130"></canvas>
      </div>
      <p class="hint">Ziehe die Ecken auf die Ecken der Buchseite.</p>
      <div class="btn-row crop-tools">
        <button class="btn" data-action="rotate">↻ Drehen</button>
        <button class="btn" data-action="auto">Automatisch</button>
        <button class="btn" data-action="full">Ganzes Bild</button>
      </div>
      <div class="btn-row">
        ${total > 1 ? '<button class="btn" data-action="skip">Überspringen</button>' : ''}
        <button class="btn primary" data-action="ok">Übernehmen</button>
      </div>`,
  });

  const done = busy('Foto wird geladen …');
  let source;
  try {
    source = await loadImage(file);
  } catch (e) {
    done();
    toast('Foto konnte nicht geladen werden');
    return nextCrop();
  }
  done();
  let corners = detectCorners(source);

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
    const pts = corners.map(([x, y]) => [x * dispW, y * dispH]);
    svg.innerHTML = `
      <polygon points="${pts.map((p) => p.join(',')).join(' ')}" class="quad"/>
      ${pts.map((p, i) => `<circle cx="${p[0]}" cy="${p[1]}" r="14" class="handle" data-i="${i}"/>`).join('')}`;
  }

  function showLoupe(i) {
    const [nx, ny] = corners[i];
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
      corners.forEach(([cx, cy], i) => { const d = Math.hypot(cx - x, cy - y); if (d < bd) { bd = d; best = i; } });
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
    corners[drag] = [
      Math.min(1, Math.max(0, (e.clientX - r.left) / dispW)),
      Math.min(1, Math.max(0, (e.clientY - r.top) / dispH)),
    ];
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
    corners = detectCorners(source);
    fit();
  };
  main.querySelector('[data-action="auto"]').onclick = () => { corners = detectCorners(source); drawQuad(); };
  main.querySelector('[data-action="full"]').onclick = () => { corners = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawQuad(); };
  const skip = main.querySelector('[data-action="skip"]');
  if (skip) skip.onclick = () => { releaseCanvas(source); nextCrop(); };

  main.querySelector('[data-action="ok"]').onclick = async () => {
    const stop = busy('Seite wird aufbereitet …');
    try {
      await new Promise((r) => setTimeout(r, 30));
      const warped = warpPage(source, corners);
      const bin = preprocess(warped);
      const regions = detectRegions(bin) || splitStrips(bin, ocr.WORKERS);
      const c = grayToCanvas(bin);
      const blob = await canvasToBlob(c, 'image/png');
      releaseCanvas(c);
      releaseCanvas(source);
      const order = await db.nextOrder(st.bookId);
      await db.savePage({
        id: db.uid(), bookId: st.bookId, order, label: '', status: 'queued',
        image: blob, regions, text: '', createdAt: Date.now(),
      });
      await db.touchBook(st.bookId);
      st.added++;
      ocr.kick();
    } catch (e) {
      console.error(e);
      toast('Fehler beim Aufbereiten: ' + (e.message || e));
    } finally {
      stop();
    }
    nextCrop();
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
  const main = layout({
    title: 'Seite hinzugefügt',
    back: `#/book/${st.bookId}`,
    body: `
      <div class="center">
        <p class="big">✓</p>
        <p>Die Seite wird im Hintergrund erkannt.<br>Du kannst gleich weiterscannen.</p>
        <button class="btn primary block" data-action="again">📷 Nächste Seite fotografieren</button>
        <a class="btn block" href="#/book/${st.bookId}">Fertig</a>
      </div>`,
  });
  main.querySelector('[data-action="again"]').onclick = async () => {
    const files = await pickFiles({ camera: true });
    if (files.length) startCrop(st.bookId, files, true);
  };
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
      ${settings.markUncertain && page.uncertain && page.uncertain.length && !page.edited ? '<p class="legend"><mark class="unsure">gelb</mark> = unsicher erkannt, bitte prüfen</p>' : ''}
      <article class="text" data-role="text">${highlight(page.text || '', { uncertain: page.edited ? [] : page.uncertain, query }) || '<i class="muted">Kein Text erkannt.</i>'}</article>
      <div class="btn-row sticky-bottom">
        <button class="btn" data-action="share">Teilen</button>
        <button class="btn primary" data-action="edit">Bearbeiten</button>
      </div>`;
    $body.querySelector('[data-action="edit"]').onclick = renderEdit;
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
      <textarea class="editor" data-role="editor" spellcheck="true" lang="de">${esc(page.text || '')}</textarea>
      <div class="btn-row sticky-bottom">
        <button class="btn primary block" data-action="done">Fertig</button>
      </div>`;
    const ta = $body.querySelector('[data-role="editor"]');
    let timer;
    const save = async () => {
      clearTimeout(timer);
      if (ta.value !== page.text) {
        page.text = ta.value;
        page.edited = true;
        await db.savePage(page);
      }
    };
    ta.oninput = () => { clearTimeout(timer); timer = setTimeout(save, 600); };
    onCleanup(save);
    $body.querySelector('[data-action="done"]').onclick = async () => { await save(); editing = false; renderRead(); };
    ta.focus();
  }

  renderRead();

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
    items.push({ label: 'Text kopieren', value: 'copy' });
    items.push({ label: 'Seite löschen', value: 'delete', danger: true });
    const c = await sheet(pageName(page), items);
    if (!c) return;
    if (c === 'label') {
      const l = prompt('Seitenzahl laut Buch (wird normalerweise automatisch erkannt):', page.label || '');
      if (l !== null) { page.label = l.trim(); await db.savePage(page); route(); }
    } else if (c === 'redo') {
      if (page.edited && !confirm('Deine Änderungen an dieser Seite gehen verloren. Fortfahren?')) return;
      const r = modernize(page.ocr, { flow: settings.flow });
      Object.assign(page, { text: r.text, uncertain: r.uncertain, edited: false });
      await db.savePage(page);
      renderRead();
    } else if (c === 'copy') {
      await navigator.clipboard.writeText(page.text || '');
      toast('Text kopiert');
    } else if (c === 'delete') {
      if (confirm(`${pageName(page)} löschen?`)) {
        await db.deletePage(id);
        location.hash = next ? `#/page/${next.id}` : prev ? `#/page/${prev.id}` : `#/book/${page.bookId}`;
      }
    }
  };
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
      <h2>Texterkennung</h2>
      <label class="toggle"><input type="checkbox" data-set="flow" ${settings.flow ? 'checked' : ''}>
        <span>Zeilen zu Absätzen zusammenfügen<br><small>Silbentrennung am Zeilenende wird aufgelöst.</small></span></label>
      <label class="toggle"><input type="checkbox" data-set="markUncertain" ${settings.markUncertain ? 'checked' : ''}>
        <span>Unsicher erkannte Wörter gelb markieren</span></label>
      <label class="toggle"><input type="checkbox" data-set="pageMarkers" ${settings.pageMarkers ? 'checked' : ''}>
        <span>Seitenangaben beim Export einfügen</span></label>
      <button class="btn block" data-action="reapply">Alle unbearbeiteten Seiten neu umwandeln</button>

      ${avg ? `<p class="muted">Erkennungsdauer: Ø ${avg} s pro Seite (letzte ${timed.length} Seiten)</p>` : ''}

      <h2>Datensicherung</h2>
      <p class="muted">Deine Texte liegen nur auf diesem iPhone. Erstelle ab und zu eine Sicherung (z. B. in iCloud Drive).</p>
      <button class="btn block" data-action="backup">Sicherung erstellen</button>
      <button class="btn block" data-action="restore">Sicherung wiederherstellen</button>
      <p class="muted">${esc(usage)}${persisted ? ' · dauerhafter Speicher aktiv' : ''}</p>

      <h2>Über</h2>
      <p class="muted">Werkzeugkasten ${APP_VERSION} · Texterkennung: Tesseract (offline) mit Fraktur-Modell „deu_latf“.</p>`,
  });
  main.querySelectorAll('[data-set]').forEach((el) => {
    el.onchange = () => { settings[el.dataset.set] = el.checked; saveSettings(); };
  });
  main.querySelector('[data-action="reapply"]').onclick = async () => {
    const stop = busy('Wird umgewandelt …');
    let n = 0;
    for (const p of await db.allPages()) {
      if (p.status !== 'done' || p.edited || !p.ocr) continue;
      Object.assign(p, modernize(p.ocr, { flow: settings.flow }));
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
      try { await navigator.share({ files: [file], title: name }); } catch (e) { /* abgebrochen */ }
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
        if (!confirm(`Sicherung mit ${data.books?.length || 0} Büchern und ${data.pages?.length || 0} Seiten einspielen? Vorhandene Einträge mit gleicher Kennung werden überschrieben.`)) return;
        await db.importAll(data);
        toast('Sicherung wiederhergestellt');
      } catch (e) {
        alert('Wiederherstellen fehlgeschlagen: ' + (e.message || e));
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
      default: location.hash = '#/';
    }
  } catch (e) {
    console.error(e);
    $app.innerHTML = `<div class="center"><p>Es ist ein Fehler aufgetreten.</p><p class="muted">${esc(e.message || e)}</p><a class="btn" href="#/">Zur Startseite</a></div>`;
  }
}

window.addEventListener('hashchange', route);
route();
ocr.resume();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service Worker:', e));
}

// Für automatische Tests
window.__app = { db, ocr, settings };
