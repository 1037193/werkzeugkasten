// Lernen aus Korrekturen – pro Buch.
// book.learned = {
//   fix:   { "Wiehl": { to: "Mehl", n: 2 } },   // feste Ersetzungen (erkannt → richtig)
//   words: { "Hindhedesalat": 1 },              // im Buch gültige Wörter
//   rules: { "S→F": 3 },                         // typische Buchstabenverwechslungen
// }

import * as spell from './spell.js';

export const SURE_AFTER = 2; // ab so vielen Bestätigungen wird eine Ersetzung nicht mehr markiert
const RULE_AFTER = 2;        // ab so vielen Beispielen gilt eine Verwechslung als typisch

export function ensure(book) {
  book.learned ||= {};
  book.learned.fix ||= {};
  book.learned.words ||= {};
  book.learned.rules ||= {};
  return book.learned;
}

// Satzzeichen vorne/hinten abtrennen
export function splitToken(t) {
  const m = String(t).match(/^([^\p{L}\d½¼¾⅛⅓]*)(.*?)([^\p{L}\d½¼¾⅛⅓]*)$/u);
  return m ? { pre: m[1], core: m[2], post: m[3] } : { pre: '', core: t, post: '' };
}

const isNumberLike = (w) => /[\d½¼¾⅛⅓%]/.test(w);

// Unterschiedlichen Mittelteil zweier Wörter als Verwechslungsregel ablesen
function ruleOf(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const x = a.slice(i, a.length - j), y = b.slice(i, b.length - j);
  if (!x || !y || x.length > 3 || y.length > 3) return null;
  return `${x}→${y}`;
}

// Ein Wort wurde korrigiert (from = so wie erkannt, to = richtig)
export function recordFix(book, from, to) {
  const L = ensure(book);
  const a = splitToken(from).core, b = splitToken(to).core;
  if (!a || !b) return false;
  if (a === b) { recordWord(book, b); return false; }
  if (/\s/.test(a)) return false;
  const prev = L.fix[a];
  L.fix[a] = { to: b, n: prev && prev.to === b ? prev.n + 1 : 1 };
  for (const w of b.split(/\s+/)) if (/\p{L}{3,}/u.test(w)) recordWord(book, splitToken(w).core);
  const r = ruleOf(a, b);
  if (r && !isNumberLike(a + b)) L.rules[r] = (L.rules[r] || 0) + 1;
  return true;
}

// Ein Wort wurde als richtig bestätigt („Passt so“)
export function recordWord(book, w) {
  const L = ensure(book);
  const c = splitToken(w).core;
  if (!c || c.length < 2 || isNumberLike(c)) return;
  L.words[c] = (L.words[c] || 0) + 1;
}

export function forget(book, kind, key) {
  const L = ensure(book);
  delete L[kind][key];
}

export function count(book) {
  const L = book.learned || {};
  return Object.keys(L.fix || {}).length + Object.keys(L.words || {}).length;
}

// Beim freien Bearbeiten: alten und neuen Text Wort für Wort vergleichen.
// Gelernt werden nur 1:1-Ersetzungen einzelner Wörter, die nach Erkennungsfehler aussehen.
export function learnFromEdit(book, oldText, newText) {
  const A = oldText.split(/\s+/).filter(Boolean), B = newText.split(/\s+/).filter(Boolean);
  if (A.length * B.length > 4e6) return [];
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const pairs = [];
  let i = 0, j = 0, ia = 0, ja = 0;
  const flush = () => {
    if (i - ia === 1 && j - ja === 1) pairs.push([A[ia], B[ja]]);
  };
  while (i < n && j < m) {
    if (A[i] === B[j]) { flush(); i++; j++; ia = i; ja = j; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  i = n; j = m; flush();
  const learned = [];
  for (const [a, b] of pairs) {
    const ca = splitToken(a).core, cb = splitToken(b).core;
    if (!ca || !cb || ca === cb) continue;
    // nur echte Tippkorrekturen (ähnliche Wörter), keine Umformulierungen
    if (similarity(ca.toLowerCase(), cb.toLowerCase()) < 0.5) continue;
    // ein gewöhnliches Wort, das umformuliert wurde, nicht als Fehler lernen
    if (spell.isReady() && !isNumberLike(ca)) {
      const r = spell.correctWord(ca, 95);
      if (r.known && !r.changed) { recordWord(book, cb); continue; }
    }
    if (recordFix(book, ca, cb)) learned.push([ca, cb]);
  }
  return learned;
}

function similarity(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  let prev = Array.from({ length: m + 1 }, (_, k) => k), cur = new Array(m + 1);
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    for (let k = 1; k <= m; k++) cur[k] = Math.min(prev[k] + 1, cur[k - 1] + 1, prev[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[m] / Math.max(n, m);
}

// Für die Umwandlung: kompaktes Paket der gelernten Daten
export function context(book) {
  const L = (book && book.learned) || {};
  const words = new Map();
  for (const w of Object.keys(L.words || {})) words.set(w.toLowerCase().replace(/ß/g, 'ss'), w);
  for (const { to } of Object.values(L.fix || {})) for (const w of to.split(/\s+/)) {
    const c = splitToken(w).core;
    if (/\p{L}{3,}/u.test(c)) words.set(c.toLowerCase().replace(/ß/g, 'ss'), c);
  }
  const rules = Object.entries(L.rules || {}).filter(([, n]) => n >= RULE_AFTER).map(([r]) => r.split('→'));
  return { fix: L.fix || {}, words, rules, sureAfter: SURE_AFTER };
}

// Wie oft kommt ein (erkanntes) Wort in den übrigen, unbearbeiteten Seiten vor?
export function occurrences(pages, from, exceptId) {
  let n = 0;
  for (const p of pages) {
    if (p.id === exceptId || p.edited || p.status !== 'done' || !p.ocr) continue;
    let inOcr = 0;
    for (const para of p.ocr.paras || []) for (const l of para.lines || []) for (const w of l.words || []) {
      if (splitToken(w[0].replace(/ſ/g, 's')).core === from) inOcr++;
    }
    // auch im fertigen Text (z. B. Wort nach Wörterbuch-Korrektur)
    const inText = (p.text.match(new RegExp(`(?<![\\p{L}\\d])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\d])`, 'gu')) || []).length;
    n += Math.max(inOcr, inText);
  }
  return n;
}
