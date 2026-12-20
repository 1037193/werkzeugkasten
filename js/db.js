// IndexedDB: Textmetadaten und Bildbytes getrennt speichern. Alte Datensätze bleiben lesbar.
const DB_NAME = 'werkzeugkasten';
const DB_VERSION = 2;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      const pages = db.objectStoreNames.contains('pages')
        ? req.transaction.objectStore('pages') : db.createObjectStore('pages', { keyPath: 'id' });
      if (!pages.indexNames.contains('bookId')) pages.createIndex('bookId', 'bookId');
      if (!pages.indexNames.contains('status')) pages.createIndex('status', 'status');
      pages.createIndex('bookOrder', ['bookId', 'order']);
      db.createObjectStore('images', { keyPath: 'id' });
      db.createObjectStore('captures', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onblocked = () => reject(new Error('Bitte andere Fenster des Werkzeugkastens schließen und erneut öffnen.'));
    req.onerror = () => reject(req.error);
  }).catch((e) => { dbPromise = null; throw e; });
  return dbPromise;
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function txRun(names, mode, action) {
  const tx = (await open()).transaction(names, mode);
  const completed = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Datenbanktransaktion abgebrochen.'));
  });
  // Eine abgebrochene Transaktion kann vor dem wartenden Einzelrequest feuern.
  completed.catch(() => {});
  try {
    const value = await action(...names.map((n) => tx.objectStore(n)));
    await completed;
    return value;
  } catch (e) {
    try { tx.abort(); } catch {}
    throw e;
  }
}
const read = (names, fn) => txRun(names, 'readonly', fn);
const write = (names, fn) => txRun(names, 'readwrite', fn);
const byOrder = (a, b) => a.order - b.order;
export function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

export async function listBooks() {
  const books = await read(['books'], (s) => request(s.getAll()));
  return books.sort((a, b) => b.updatedAt - a.updatedAt);
}
export function getBook(id) { return read(['books'], (s) => request(s.get(id))); }
export async function saveBook(book) {
  book.updatedAt = Date.now();
  await write(['books'], (s) => request(s.put(book)));
  return book;
}
export function createBook(title) {
  const now = Date.now();
  return saveBook({ id: uid(), title, createdAt: now, updatedAt: now });
}
export async function deleteBook(id) {
  await write(['books', 'pages', 'images', 'captures'], async (books, pages, images, captures) => {
    books.delete(id);
    const ids = await request(pages.index('bookId').getAllKeys(id));
    for (const key of ids) { pages.delete(key); images.delete(key); }
    for (const c of await request(captures.getAll())) if (c.bookId === id) captures.delete(c.id);
  });
}
export function touchBook(id) {
  return write(['books'], async (s) => {
    const b = await request(s.get(id));
    if (b) { b.updatedAt = Date.now(); s.put(b); }
  });
}

function metadata(rec) {
  if (!rec) return rec;
  const { imgData, imgType, image, original, ...page } = rec;
  page.hasImage = Boolean(rec.hasImage || imgData || image);
  return page;
}

async function materialize(rec, images) {
  if (!rec) return rec;
  const page = metadata(rec);
  const stored = rec.hasImage || rec.hasOriginal ? await request(images.get(rec.id)) : null;
  const img = stored?.image ?? rec.imgData;
  if (img) page.image = new Blob([img], { type: stored?.imageType || rec.imgType || 'image/png' });
  else if (rec.image instanceof Blob) page.image = rec.image;
  if (stored?.original) page.original = new Blob([stored.original], { type: stored.originalType });
  return page;
}

async function encode(page, { textOnly = false } = {}) {
  const { image, original, imgData, imgType, hasImage, hasOriginal, ...rec } = page;
  const media = { id: rec.id };
  if (!textOnly && image instanceof Blob) {
    media.image = await image.arrayBuffer();
    media.imageType = image.type || 'image/png';
  }
  if (!textOnly && original instanceof Blob) {
    media.original = await original.arrayBuffer();
    media.originalType = original.type || 'image/jpeg';
  }
  rec.hasImage = Boolean(media.image);
  rec.hasOriginal = Boolean(media.original);
  return { rec, media };
}

function putPage(pages, images, rec, media) {
  pages.put(rec);
  if (rec.hasImage || rec.hasOriginal) images.put(media);
  else images.delete(rec.id);
}

export async function listPages(bookId, { metadataOnly = false } = {}) {
  return read(['pages', 'images'], async (pages, images) => {
    const records = await request(pages.index('bookId').getAll(bookId));
    return (metadataOnly ? records.map(metadata) : await Promise.all(records.map((p) => materialize(p, images)))).sort(byOrder);
  });
}
export function allPages({ metadataOnly = false } = {}) {
  return read(['pages', 'images'], async (pages, images) => {
    const records = await request(pages.getAll());
    return metadataOnly ? records.map(metadata) : Promise.all(records.map((p) => materialize(p, images)));
  });
}
export function getPage(id) {
  return read(['pages', 'images'], async (pages, images) => materialize(await request(pages.get(id)), images));
}
export async function savePage(page, { keepTime = false, ifStatus, ifRevision } = {}) {
  const { rec, media } = await encode(page);
  if (!keepTime || !rec.updatedAt) rec.updatedAt = Date.now();
  const saved = await write(['books', 'pages', 'images'], async (books, pages, images) => {
    const current = await request(pages.get(rec.id));
    if (ifStatus && current?.status !== ifStatus) return false;
    if (ifRevision !== undefined && (!current || (current.revision || 0) !== ifRevision)) return false;
    if (!await request(books.get(rec.bookId))) return false;
    rec.revision = (current?.revision || 0) + 1;
    putPage(pages, images, rec, media);
    return true;
  });
  if (saved) Object.assign(page, { updatedAt: rec.updatedAt, revision: rec.revision });
  return saved;
}
export function deletePage(id) {
  return write(['pages', 'images'], (pages, images) => { pages.delete(id); images.delete(id); });
}

export function pagesByStatus(status, { metadataOnly = false } = {}) {
  return read(['pages', 'images'], async (pages, images) => {
    const values = await request(pages.index('status').getAll(status));
    return (metadataOnly ? values.map(metadata) : await Promise.all(values.map((p) => materialize(p, images))))
      .sort((a, b) => a.createdAt - b.createdAt);
  });
}

function nextOrderIn(store, bookId) {
  const range = IDBKeyRange.bound([bookId, -Infinity], [bookId, Infinity]);
  return request(store.index('bookOrder').openKeyCursor(range, 'prev')).then((c) => (c?.key[1] || 0) + 1);
}
export function nextOrder(bookId) { return read(['pages'], (s) => nextOrderIn(s, bookId)); }

export async function migrateImages({ canContinue = () => true } = {}) {
  const ids = await read(['pages'], (s) => request(s.getAllKeys()));
  let count = 0;
  for (const id of ids) {
    if (!canContinue()) return count;
    const legacy = await read(['pages'], (s) => request(s.get(id)));
    if (!legacy || (!legacy.imgData && !(legacy.image instanceof Blob))) continue;
    const page = { ...metadata(legacy), image: legacy.imgData
      ? new Blob([legacy.imgData], { type: legacy.imgType || 'image/png' }) : legacy.image };
    if (await savePage(page, { keepTime: true, ifRevision: legacy.revision || 0 })) count++;
  }
  return count;
}

export async function saveCapture(bookId, photo, options) {
  const record = { id: uid(), bookId, bytes: await photo.arrayBuffer(), type: photo.type, options, createdAt: Date.now() };
  await write(['books', 'captures'], async (books, captures) => {
    if (!await request(books.get(bookId))) throw new Error('Das Buch wurde gelöscht.');
    captures.add(record);
  });
  return record.id;
}
export function getCapture(id) { return read(['captures'], (s) => request(s.get(id))); }
export function deleteCapture(id) { return write(['captures'], (s) => request(s.delete(id))); }

// Neue Seiten und das Entfernen der Rohaufnahme gehören zu derselben Transaktion.
export async function commitScans(bookId, additions, captureId = null) {
  const items = await Promise.all(additions.map((p) => encode({ ...p, bookId, id: uid(), createdAt: Date.now() })));
  return write(['books', 'pages', 'images', 'captures'], async (books, pages, images, captures) => {
    const book = await request(books.get(bookId));
    if (!book) throw new Error('Das Buch wurde gelöscht.');
    if (captureId && !await request(captures.get(captureId))) return 0;
    let order = await nextOrderIn(pages, bookId);
    for (const { rec, media } of items) {
      Object.assign(rec, { order: order++, updatedAt: Date.now(), revision: 1 });
      putPage(pages, images, rec, media);
    }
    if (captureId) captures.delete(captureId);
    book.updatedAt = Date.now();
    books.put(book);
    return items.length;
  });
}

export async function exportAll() {
  const books = await listBooks();
  const pages = (await allPages({ metadataOnly: true })).map(({ hasImage, hasOriginal, ...p }) => p);
  return { app: 'werkzeugkasten', version: 1, exportedAt: new Date().toISOString(), books, pages };
}

// Eine bereits vorhandene Seite wird nur durch einen eindeutig neueren Datensatz ersetzt.
export async function importAll(data, { bookIds = null } = {}) {
  if (!data || data.app !== 'werkzeugkasten' || !Array.isArray(data.books) || !Array.isArray(data.pages))
    throw new Error('Keine gültige Sicherungsdatei.');
  const selected = (id) => !bookIds || bookIds.includes(id);
  const booksIn = data.books.filter((b) => selected(b.id));
  const ids = new Set(booksIn.map((b) => b.id));
  const items = await Promise.all(data.pages.filter((p) => ids.has(p.bookId)).map((p) => encode({
    ...p, status: p.status === 'processing' ? (p.image ? 'queued' : 'error')
      : p.status === 'queued' && !p.image ? 'error' : p.status,
  })));
  const captureRecords = await Promise.all((data.captures || []).filter((c) => ids.has(c.bookId)).map(async (c) => {
    const { photo, ...meta } = c;
    return { ...meta, bytes: await photo.arrayBuffer(), type: photo.type };
  }));
  return write(['books', 'pages', 'images', 'captures'], async (books, pages, images, captures) => {
    let imported = 0, kept = 0;
    for (const b of booksIn) {
      const old = await request(books.get(b.id));
      if (!old || (b.updatedAt || 0) > (old.updatedAt || 0)) books.put(b);
    }
    for (const { rec, media } of items) {
      const old = await request(pages.get(rec.id));
      if (old && ((old.updatedAt || 0) >= (rec.updatedAt || 0) || (metadata(old).hasImage && !rec.hasImage) ||
          (old.hasOriginal && !rec.hasOriginal))) { kept++; continue; }
      rec.revision = (old?.revision || 0) + 1;
      putPage(pages, images, rec, media);
      imported++;
    }
    for (const capture of captureRecords) {
      if (!await request(captures.getKey(capture.id))) captures.add(capture);
    }
    return { imported, kept };
  });
}

export function listCaptures(bookId) {
  return read(['captures'], async (s) => {
    const out = [];
    await new Promise((resolve, reject) => {
      const cursor = s.openCursor();
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) return resolve();
        const value = c.value;
        if (value.bookId === bookId) out.push({ id: value.id, createdAt: value.createdAt });
        c.continue();
      };
    });
    return out.sort((a, b) => a.createdAt - b.createdAt);
  });
}

export function snapshot({ includeImages }) {
  return read(['books', 'pages', 'images', 'captures'], async (books, pages, images, captures) => {
    const [bookRecords, pageRecords, pending] = await Promise.all([
      request(books.getAll()), request(pages.getAll()), includeImages ? request(captures.getAll()) : [],
    ]);
    const materialized = includeImages ? await Promise.all(pageRecords.map((p) => materialize(p, images))) : pageRecords.map(metadata);
    return { books: bookRecords, pages: materialized, captures: pending };
  });
}
