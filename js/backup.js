import { blobCRC, zip } from './docx.js';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const htmlEscape = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const mimeExt = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/tiff': 'tif', 'application/octet-stream': 'img' };
const IMAGE_TYPES = new Set(Object.keys(mimeExt));

export function bookHtml(title, pages) {
  const section = ({ name, text, headings }) => {
    const heads = new Set((headings || []).map((h) => h.trim()));
    const blocks = String(text || '').split(/\n{2,}/).filter((t) => t.trim()).map((t) => {
      const tag = heads.has(t.trim()) ? 'h3' : 'p';
      return `<${tag}>${htmlEscape(t)}</${tag}>`;
    }).join('\n');
    return `<section>${name ? `<h2>${htmlEscape(name)}</h2>` : ''}${blocks}</section>`;
  };
  return `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${htmlEscape(title)}</title><style>body{max-width:48rem;margin:2rem auto;padding:0 1rem;font:1.07rem/1.6 Georgia,serif}h2{font-size:1rem}p{white-space:pre-wrap}section{margin-bottom:2rem}@media print{h2,h3{break-after:avoid}p{orphans:3;widows:3}}</style>
<h1>${htmlEscape(title)}</h1>${pages.map(section).join('\n')}</html>`;
}

export async function makeBackup({ books, pages, captures = [] }, { settings, evidence = true, readable = true } = {}) {
  const files = [];
  const pageRecords = [];
  const bookFolders = new Map(books.map((b, i) => [b.id, `Buecher/${String(i + 1).padStart(3, '0')}`]));
  for (const [i, p] of pages.entries()) {
    const { image, original, hasImage, hasOriginal, ...rec } = p;
    if (evidence) {
      for (const [kind, blob] of [['image', image], ['original', original]]) {
        if (!blob) continue;
        const type = IMAGE_TYPES.has(blob.type) ? blob.type : 'application/octet-stream';
        const path = `${bookFolders.get(p.bookId)}/${kind === 'image' ? 'Seitenbilder' : 'Fotos'}/${i + 1}.${mimeExt[type]}`;
        files.push({ name: path, data: blob, checksum: await blobCRC(blob) });
        rec[kind] = { path, type };
      }
    }
    pageRecords.push(rec);
  }
  const pending = [];
  if (evidence) for (const [i, capture] of captures.entries()) {
    const { bytes, type, ...rest } = capture;
    const mime = IMAGE_TYPES.has(type) ? type : 'application/octet-stream';
    const name = `${bookFolders.get(capture.bookId)}/Offene-Aufnahmen/Aufnahme-${i + 1}.${mimeExt[mime]}`;
    const blob = new Blob([bytes], { type: mime });
    files.push({ name, data: blob, checksum: await blobCRC(blob) });
    pending.push({ ...rest, photo: { path: name, type: mime } });
  }
  if (readable) for (const b of books) {
    const entries = pages.filter((p) => p.bookId === b.id && p.status === 'done')
      .sort((a, z) => a.order - z.order).map((p) => ({ name: `Seite ${p.label || p.order}`, text: p.text, headings: p.headings }));
    const folder = bookFolders.get(b.id);
    files.push({ name: `${folder}/Lesefassung.html`, data: enc.encode(bookHtml(b.title, entries)) });
    files.push({ name: `${folder}/Lesefassung.txt`, data: enc.encode([b.title, ...entries.map((p) => `[${p.name}]\n${p.text}`)].join('\n\n')) });
  }
  const timestamp = new Date().toISOString();
  const report = [
    'Werkzeugkasten – Sicherung', `Erstellt: ${timestamp}`,
    `${books.length} Bücher, ${pages.length} Seiten, ${files.filter((f) => /\/(Seitenbilder|Fotos)\//.test(f.name)).length} Bilder/Fotos`, '',
    'Die ZIP-Datei in der App unter „Sicherung wiederherstellen“ auswählen.',
    'Die Lesefassungen lassen sich separat öffnen. Offene Aufnahmen sind in der Komplettsicherung enthalten.', '',
    ...books.map((b) => `${bookFolders.get(b.id)} – ${b.title}`),
  ].join('\n');
  files.push({ name: 'Sicherungsbericht.txt', data: enc.encode(report) });
  files.push({ name: 'backup.json', data: enc.encode(JSON.stringify({
    app: 'werkzeugkasten', version: 2, exportedAt: timestamp, books, pages: pageRecords, captures: pending, settings,
  })) });
  return zip(files, 'application/zip');
}

async function unpack(file) {
  if (file.size < 22 || file.size > 2_000_000_000) throw new Error('Unzulässige Archivgröße.');
  const tailOffset = Math.max(0, file.size - 65557);
  const tail = new DataView(await file.slice(tailOffset).arrayBuffer());
  let end = tail.byteLength - 22;
  for (; end >= 0; end--) {
    if (tail.getUint32(end, true) === 0x06054b50 && end + 22 + tail.getUint16(end + 20, true) === tail.byteLength) break;
  }
  if (end < 0 || tail.getUint32(end + 4, true) !== 0 || tail.getUint16(end + 8, true) !== tail.getUint16(end + 10, true))
    throw new Error('ZIP-Verzeichnis fehlt oder ist ungültig.');
  const count = tail.getUint16(end + 10, true), centralSize = tail.getUint32(end + 12, true);
  const start = tail.getUint32(end + 16, true), limit = start + centralSize;
  if (limit !== tailOffset + end || centralSize > 16_000_000) throw new Error('ZIP-Verzeichnis ist ungültig.');
  const dir = new DataView(await file.slice(start, limit).arrayBuffer());
  const out = new Map();
  let i = 0;
  for (let k = 0; k < count; k++) {
    if (i + 46 > dir.byteLength || dir.getUint32(i, true) !== 0x02014b50) throw new Error('ZIP-Eintrag fehlt.');
    const flags = dir.getUint16(i + 8, true), method = dir.getUint16(i + 10, true);
    const crc = dir.getUint32(i + 16, true), size = dir.getUint32(i + 24, true);
    const n = dir.getUint16(i + 28, true), x = dir.getUint16(i + 30, true), c = dir.getUint16(i + 32, true);
    const offset = dir.getUint32(i + 42, true);
    if ((flags & ~0x800) !== 0 || method !== 0 || size !== dir.getUint32(i + 20, true) ||
        i + 46 + n + x + c > dir.byteLength || offset + 30 + n + size > start)
      throw new Error('Die ZIP-Datei entspricht keinem Werkzeugkasten-Archiv.');
    const name = dec.decode(new Uint8Array(dir.buffer, i + 46, n));
    if (!name || name.includes('..') || name.startsWith('/') || name.includes('\\') || out.has(name))
      throw new Error('Ungültiger oder doppelter Dateiname im Archiv.');
    const local = new DataView(await file.slice(offset, offset + 30 + n).arrayBuffer());
    if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(6, true) !== flags ||
        local.getUint16(8, true) !== method || local.getUint32(14, true) !== crc ||
        local.getUint32(18, true) !== size || local.getUint32(22, true) !== size ||
        local.getUint16(26, true) !== n || local.getUint16(28, true) !== 0 ||
        dec.decode(new Uint8Array(local.buffer, 30, n)) !== name)
      throw new Error('ZIP-Dateikopf ist beschädigt.');
    const content = file.slice(offset + 30 + n, offset + 30 + n + size);
    if (await blobCRC(content) !== crc) throw new Error(`Datei beschädigt: ${name}`);
    out.set(name, content);
    i += 46 + n + x + c;
  }
  if (i !== dir.byteLength) throw new Error('ZIP-Verzeichnis enthält unerwartete Daten.');
  return out;
}

function validate(data, version) {
  if (data?.app !== 'werkzeugkasten' || data.version !== version || !Array.isArray(data.books) || !Array.isArray(data.pages))
    throw new Error('Keine gültige Werkzeugkasten-Sicherung.');
  const key = (v) => typeof v === 'string' && v.length > 0 && v.length < 200;
  const bookIds = new Set();
  for (const b of data.books) {
    if (!b || !key(b.id) || typeof b.title !== 'string' || bookIds.has(b.id)) throw new Error('Ungültige Buchdaten.');
    bookIds.add(b.id);
  }
  const pageIds = new Set();
  for (const p of data.pages) {
    if (!p || !key(p.id) || pageIds.has(p.id) || !bookIds.has(p.bookId) ||
        !Number.isFinite(p.order) || !['queued', 'processing', 'done', 'error'].includes(p.status) ||
        (p.text != null && typeof p.text !== 'string')) throw new Error('Ungültige Seitendaten.');
    pageIds.add(p.id);
  }
  return data;
}

export async function readBackup(file) {
  const magic = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (magic[0] !== 0x50 || magic[1] !== 0x4b) {
    if (file.size > 80_000_000) throw new Error('Die JSON-Sicherung ist zu groß.');
    return validate(JSON.parse(await file.text()), 1);
  }
  const files = await unpack(file);
  const meta = files.get('backup.json');
  if (!meta || meta.size > 120_000_000) throw new Error('Sicherungsdaten fehlen oder sind zu groß.');
  const data = validate(JSON.parse(await meta.text()), 2);
  const used = new Set();
  function media(ref) {
    const { path, type } = ref || {};
    const blob = files.get(path);
    if (!blob?.size || !IMAGE_TYPES.has(type) || typeof path !== 'string' || !path.startsWith('Buecher/') || used.has(path))
      throw new Error('Ein referenziertes Bild fehlt oder ist ungültig.');
    used.add(path);
    return blob.slice(0, blob.size, type);
  }
  const bookIds = new Set(data.books.map((b) => b.id));
  const captureIds = new Set();
  if (data.captures !== undefined && !Array.isArray(data.captures)) throw new Error('Ungültige Aufnahmedaten.');
  for (const capture of data.captures || []) {
    if (!capture || typeof capture.id !== 'string' || !capture.id || captureIds.has(capture.id) ||
        !bookIds.has(capture.bookId) || !Number.isFinite(capture.createdAt)) throw new Error('Ungültige Aufnahmedaten.');
    captureIds.add(capture.id);
    capture.photo = media(capture.photo);
  }
  for (const p of data.pages) for (const key of ['image', 'original']) {
    if (p[key] === undefined) continue;
    p[key] = media(p[key]);
  }
  return data;
}
