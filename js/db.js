// Lokale Datenbank (IndexedDB) – alle Daten bleiben auf dem Gerät.
const DB_NAME = 'werkzeugkasten';
const DB_VERSION = 1;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) {
        db.createObjectStore('books', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('pages')) {
        const pages = db.createObjectStore('pages', { keyPath: 'id' });
        pages.createIndex('bookId', 'bookId');
        pages.createIndex('status', 'status');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ---------- Bücher ----------
export async function listBooks() {
  const books = await wrap((await store('books')).getAll());
  return books.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getBook(id) {
  return wrap((await store('books')).get(id));
}

export async function saveBook(book) {
  book.updatedAt = Date.now();
  await wrap((await store('books', 'readwrite')).put(book));
  return book;
}

export async function createBook(title) {
  const now = Date.now();
  return saveBook({ id: uid(), title, createdAt: now, updatedAt: now });
}

export async function deleteBook(id) {
  const pages = await listPages(id);
  const db = await open();
  const tx = db.transaction(['books', 'pages'], 'readwrite');
  tx.objectStore('books').delete(id);
  for (const p of pages) tx.objectStore('pages').delete(p.id);
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}

export async function touchBook(id) {
  const b = await getBook(id);
  if (b) await saveBook(b);
}

// ---------- Seiten ----------
export async function listPages(bookId) {
  const idx = (await store('pages')).index('bookId');
  const pages = await wrap(idx.getAll(bookId));
  return pages.sort((a, b) => a.order - b.order);
}

export async function allPages() {
  return wrap((await store('pages')).getAll());
}

export async function getPage(id) {
  return wrap((await store('pages')).get(id));
}

export async function savePage(page, { keepTime = false } = {}) {
  if (!keepTime || !page.updatedAt) page.updatedAt = Date.now();
  await wrap((await store('pages', 'readwrite')).put(page));
  return page;
}

export async function deletePage(id) {
  await wrap((await store('pages', 'readwrite')).delete(id));
}

export async function pagesByStatus(status) {
  const idx = (await store('pages')).index('status');
  const pages = await wrap(idx.getAll(status));
  return pages.sort((a, b) => a.createdAt - b.createdAt);
}

export async function nextOrder(bookId) {
  const pages = await listPages(bookId);
  return pages.length ? pages[pages.length - 1].order + 1 : 1;
}

// ---------- Sicherung ----------
export async function exportAll() {
  const books = await listBooks();
  const pages = (await allPages()).map(({ image, ...rest }) => rest);
  return { app: 'werkzeugkasten', version: 1, exportedAt: new Date().toISOString(), books, pages };
}

export async function importAll(data) {
  if (!data || data.app !== 'werkzeugkasten') throw new Error('Keine gültige Sicherungsdatei.');
  const db = await open();
  const tx = db.transaction(['books', 'pages'], 'readwrite');
  for (const b of data.books || []) tx.objectStore('books').put(b);
  for (const p of data.pages || []) {
    if (p.status !== 'done') p.status = 'error';
    tx.objectStore('pages').put(p);
  }
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
