// Wörterbuch-Korrektur für typische Fraktur-Verwechslungen.
// Prinzip: Für ein erkanntes Wort werden Kandidaten erzeugt, indem bekannte
// Verwechslungen rückgängig gemacht werden (z. B. „Z“ statt „H“, „t“ statt „g“,
// „d“ statt „ck“). Gewählt wird der Kandidat, der die beste Mischung aus
// „wenige/wahrscheinliche Änderungen“ und „häufiges deutsches Wort“ ergibt.

let lex = null;      // Map: Schlüssel → Häufigkeitsklasse (3 … 7,5; kleiner = häufiger)
let loading = null;

export function ready() {
  if (lex) return Promise.resolve();
  if (!loading) {
    loading = fetch(new URL('../data/woerter-de.txt', import.meta.url))
      .then((r) => { if (!r.ok) throw new Error('Wortliste nicht ladbar'); return r.text(); })
      .then((txt) => {
        const m = new Map();
        let cls = 0;
        for (const line of txt.split('\n')) {
          if (!line) continue;
          if (line[0] === '#') { const n = Number(line.slice(1)); if (!Number.isNaN(n)) cls = n / 100; continue; }
          if (!m.has(line)) m.set(line, cls);
        }
        lex = m;
      })
      .catch((e) => { loading = null; throw e; });
  }
  return loading;
}
export const isReady = () => !!lex;
// Häufigkeitsklasse eines Wortes (kleiner = häufiger, Infinity = unbekannt)
export const frequency = (w) => (lex ? cost(w) : Infinity);

const key = (w) => w.toLowerCase().replace(/ß/g, 'ss').replace(/ſ/g, 's');

// Im aktuellen Buch gelernte Wörter und Verwechslungen (siehe learn.js)
let extraWords = null, extraRules = [];
let ctxRef = null;
export function setContext(ctx) {
  if (ctx === ctxRef) return;
  ctxRef = ctx;
  extraWords = ctx && ctx.words && ctx.words.size ? ctx.words : null;
  extraRules = (ctx && ctx.rules) || [];
  cache.clear();
}
const BOOK_WORD_COST = 2.5; // im Buch bestätigte Wörter gelten als sehr häufig

// Einzelwort oder Zusammensetzung (z. B. „klein|gehackten“, „Schinken|scheiben“)
const LINK = ['', 's', 'es', 'n', 'en', 'e', 'er'];
// Vorsilben trennbarer/untrennbarer Verben: „ab|gerührt“, „durch|sieben“
const PREFIXES = ['ab', 'an', 'auf', 'aus', 'bei', 'durch', 'ein', 'mit', 'nach', 'vor', 'zu', 'zer', 'ver', 'ent', 'emp', 'er', 'be', 'ge', 'um', 'über', 'unter', 'weg', 'zurück', 'heraus', 'herein', 'hinein', 'heran', 'darüber', 'dazu', 'hin', 'her', 'los', 'fest', 'fort', 'weiter', 'wieder', 'zusammen', 'gar', 'weich', 'klein', 'fein', 'durchein'];
// Kurze Bestimmungswörter, die in Zusammensetzungen häufig sind („Tee|brötchen“, „Ei|weiß“)
const SHORT_HEADS = new Set(['tee', 'eis', 'ei', 'öl', 'mus', 'rot', 'neu', 'alt', 'hof', 'see', 'tag', 'kuh', 'reh', 'rum', 'hut', 'gut']);
function cost(w, depth = 0) {
  const k = key(w);
  if (extraWords && extraWords.has(k)) return BOOK_WORD_COST;
  const c = lex.get(k);
  if (c !== undefined && c <= 5.5) return c;
  if (depth === 0) {
    let bp = c ?? Infinity;
    for (const p of PREFIXES) {
      if (k.length - p.length < 3 || !k.startsWith(p)) continue;
      const rest = k.slice(p.length);
      const cr = lex.get(rest);
      if (cr !== undefined && cr <= 7.0 && cr + 1.0 < bp) bp = cr + 1.0;
    }
    if (bp < Infinity) return bp;
  }
  if (c !== undefined) return c;
  if (depth > 1 || k.length < 7) return Infinity;
  let best = Infinity;
  for (let i = 2; i <= k.length - 4; i++) {
    const tail = k.slice(i);
    let ct = lex.get(tail);
    if (ct !== undefined && ct > 6.5) ct = undefined;
    if (ct === undefined && (depth > 0 || tail.length < 7)) continue;
    const tailCost = ct !== undefined ? ct : cost(tail, depth + 1);
    if (tailCost === Infinity) continue;
    for (const l of LINK) {
      if (l && !k.slice(0, i).endsWith(l)) continue;
      const head = k.slice(0, i - l.length);
      if (head.length < 4 && !(depth === 0 && SHORT_HEADS.has(head))) continue; // kurz nur ganz vorne
      const ch = lex.get(head);
      if (ch === undefined || ch > 6.0) continue;
      const c2 = Math.max(ch, tailCost) + 2.0;
      if (c2 < best) best = c2;
    }
  }
  return best;
}

// Verwechslungen: [erkannt, richtig, Kosten]
const RULES = [
  // Großbuchstaben am Wortanfang
  ['Z', 'H', 0.6], ['S', 'F', 0.6], ['G', 'F', 0.8], ['V', 'F', 0.8], ['C', 'T', 0.6], ['L', 'E', 0.4],
  ['N', 'R', 0.7], ['R', 'N', 0.7], ['Wi', 'M', 0.7], ['Mi', 'M', 0.6], ['W', 'M', 1.0], ['B', 'V', 0.8],
  ['V', 'B', 0.8], ['S', 'G', 0.8], ['G', 'S', 0.8], ['E', 'C', 1.0], ['T', 'C', 0.9], ['H', 'Z', 0.9],
  ['F', 'S', 0.8], ['X', 'K', 0.8], ['K', 'R', 0.9], ['R', 'K', 0.9], ['I', 'J', 0.6], ['J', 'I', 0.6],
  ['A', 'U', 0.9], ['U', 'A', 0.9], ['Y', 'P', 0.9], ['P', 'V', 0.9], ['D', 'O', 0.9], ['O', 'D', 0.9],
  // Kleinbuchstaben und Ligaturen
  ['t', 'g', 0.5], ['tt', 'g', 0.5], ['tg', 'g', 0.5], ['gt', 'g', 0.6], ['s', 'g', 0.9], ['k', 't', 0.6],
  ['t', 'k', 0.8], ['d', 'ck', 0.5], ['F', 'ck', 0.5], ['X', 'ck', 0.4], ['FX', 'ck', 0.5], ['tz', 'g', 0.6], ['Fs', 'ck', 0.6],
  ['c', 'ck', 0.5], ['k', 'ck', 0.5], ['cd', 'ck', 0.4], ['dk', 'ck', 0.5], ['&', 'ck', 0.4], ['>', 'ck', 0.4],
  ['z', 'tz', 0.5], ['h', 'ch', 0.6], ['c', 'ch', 0.5], [')', 'ch', 0.4], ['cch', 'ch', 0.4], ['<', 'ch', 0.4],
  ['bh', 'h', 0.5], ['n', 'u', 0.6], ['u', 'n', 0.6], ['r', 't', 0.8], ['r', 'g', 0.9], ['e', 'c', 0.8],
  ['c', 'e', 0.8], ['f', 's', 0.6], ['s', 'f', 0.6], ['l', 'f', 0.8], ['f', 'l', 0.8], ['u', 'ü', 0.5],
  ['a', 'ä', 0.5], ['o', 'ö', 0.5], ['ii', 'ü', 0.5], ['b', 'h', 0.8], ['h', 'b', 0.8], ['v', 'b', 0.7],
  ['b', 'v', 0.7], ['rn', 'm', 0.7], ['m', 'rn', 0.8], ['in', 'm', 0.8], ['m', 'in', 0.8], ['ni', 'm', 0.8],
  ['i', 'l', 0.7], ['l', 'i', 0.7], ['j', 'i', 0.6], ['i', 'j', 0.8], ['y', 'g', 0.8], ['g', 'y', 0.9],
  ['B', 'ß', 0.6], ['b', 'ß', 0.7], ['6', 'ß', 0.6], ['h', 'k', 0.8],
  ['k', 'h', 0.8], ['x', 'r', 0.8], ['r', 'x', 0.9], ['a', 'o', 0.9], ['o', 'a', 0.9], ['e', 'o', 1.0],
  ['w', 'm', 0.9], ['m', 'w', 0.9], ['p', 'y', 0.9],
  ['T', 't', 0.9], ['ri', 'n', 0.8], ['n', 'ri', 0.9], ['ch', 'ck', 0.6], ['ck', 'ch', 0.6],
];
const UNSURE = 75;
const GENERIC = 1.4;
const LAMBDA = 0.5;     // Gewicht der Worthäufigkeit gegenüber der Zahl der Änderungen   // beliebiges Zeichen ersetzen/weglassen/einfügen
const MAX_CHANNEL = 2.0;
const HIGH_CONF_FIX = 3.8; // Höchstkosten einer Korrektur trotz hoher Erkennungssicherheit
const LETTERS = 'abcdefghijklmnopqrstuvwxyzäöüß';

function edits(w, allowGeneric) {
  const out = [];
  for (const [a, b] of extraRules) {
    let i = w.indexOf(a);
    while (i >= 0) { out.push([w.slice(0, i) + b + w.slice(i + a.length), 0.3, false]); i = w.indexOf(a, i + 1); }
  }
  for (const [a, b, c] of RULES) {
    let i = w.indexOf(a);
    while (i >= 0) {
      out.push([w.slice(0, i) + b + w.slice(i + a.length), c, false]);
      i = w.indexOf(a, i + 1);
    }
  }
  if (allowGeneric) {
    for (let i = 0; i < w.length; i++) {
      out.push([w.slice(0, i) + w.slice(i + 1), GENERIC, true]);
      for (const l of LETTERS) {
        if (l !== w[i]) out.push([w.slice(0, i) + (i === 0 && /\p{Lu}/u.test(w[0]) ? l.toUpperCase() : l) + w.slice(i + 1), GENERIC, true]);
      }
    }
    for (let i = 1; i < w.length; i++) for (const l of LETTERS) out.push([w.slice(0, i) + l + w.slice(i), GENERIC + 0.4, true]);
  }
  return out;
}

const cache = new Map();

// Liefert { word, changed, sure } für ein Kernwort ohne Satzzeichen
export function debugWord(w) { const r = []; for (const [c, k, g] of edits(w, false)) r.push([c, k, cost(c)]); return { orig: cost(w), r: r.filter((x) => x[2] !== Infinity) }; }

// Zweibuchstabige Reste von Wörtern mit „ch“-Ligatur bzw. G/S-Verwechslung
const SHORT_FIX = { au: 'auch', do: 'doch', no: 'noch', Go: 'So', Au: 'Auch', Do: 'Doch', No: 'Noch' };

export function correctWord(w, conf = 0) {
  if (lex && SHORT_FIX[w] && conf < 85) return { word: SHORT_FIX[w], changed: true, sure: false, known: true };
  if (!lex || w.length < 3 || /\d/.test(w) || !/^[\p{L}<>&)]+$/u.test(w) || /^\p{Lu}{2,}$/u.test(w)) return { word: w, changed: false, sure: true, known: true };
  const ck = w + '|' + (conf >= 90 ? 2 : conf >= UNSURE ? 1 : 0);
  if (cache.has(ck)) return cache.get(ck);
  const direct = lex.get(key(w));
  const orig = LAMBDA * cost(w);
  // Kandidaten suchen (höchstens zwei Änderungen, davon höchstens eine beliebige)
  const best = new Map(); // Wort → Gesamtkosten
  const seen = new Map(); // Wort → geringste Änderungskosten
  const consider = (cand, ch, directOnly = false) => {
    if (cand === w || ch > MAX_CHANNEL) return;
    const prev = seen.get(cand);
    if (prev !== undefined && prev <= ch) return;
    seen.set(cand, ch);
    const lc = ch >= GENERIC || directOnly ? (extraWords && extraWords.has(key(cand)) ? BOOK_WORD_COST : lex.get(key(cand)) ?? Infinity) : cost(cand);
    if (lc === Infinity) return;
    best.set(cand, ch + LAMBDA * lc);
  };
  // fehlende Ligatur („Berü|ſichtigung“ → „Berückſichtigung“)
  for (let i = 1; i < w.length; i++) for (const lig of ['ck', 'ch']) consider(w.slice(0, i) + lig + w.slice(i), 0.8, true);
  for (const [c1, k1, g1] of edits(w, true)) {
    consider(c1, k1);
    if (k1 >= MAX_CHANNEL) continue;
    for (const [c2, k2] of edits(c1, false)) { if (!g1 || k1 + k2 <= MAX_CHANNEL) consider(c2, k1 + k2); }
  }
  let top = null, second = Infinity;
  for (const [cand, s] of best) {
    if (!top || s < top.s) { if (top) second = Math.min(second, top.s); top = { cand, s }; } else if (s < second) second = s;
  }
  let res;
  const known = orig !== Infinity;
  // Großschreibung am Wortanfang beibehalten
  const fixCase = (c) => (/^\p{Lu}/u.test(w) && /^\p{Ll}/u.test(c) ? c[0].toUpperCase() + c.slice(1) : c);
  if (known) {
    // Ein gültiges Wort nur ersetzen, wenn die Alternative deutlich wahrscheinlicher ist
    let margin = conf >= 90 ? 2.0 : conf >= UNSURE ? 1.0 : 0.4;
    // seltene Wörter und bloß zusammengesetzte sind schwache Belege
    if (direct === undefined) margin = Math.min(margin, 0.2);
    else if (direct > 6.5) margin = Math.min(margin, 0.3);
    else if (direct > 5.9) margin = Math.min(margin, 0.4);
    if (top && top.s + margin < orig) res = { word: fixCase(top.cand), changed: true, sure: second - top.s > 0.5, known: true };
    else res = { word: w, changed: false, sure: true, known: true };
  } else if (conf >= 88) {
    // Tesseract ist sich sehr sicher: unbekanntes Wort (Fachwort, alte Schreibung) stehen lassen –
    // außer es gibt eine billige, eindeutige Korrektur zu einem häufigen Wort („boi“ → „bei“,
    // „anſchaulihe“ → „anſchauliche“); die bleibt zur Kontrolle markiert.
    if (top && top.s <= HIGH_CONF_FIX && second - top.s > 0.8) res = { word: fixCase(top.cand), changed: true, sure: false, known: true };
    else res = { word: w, changed: false, sure: true, known: false };
  } else if (top && top.s <= MAX_CHANNEL + LAMBDA * 7.5) {
    res = { word: fixCase(top.cand), changed: true, sure: second - top.s > 0.4, known: true };
  } else {
    res = { word: w, changed: false, sure: false, known: false };
  }
  if (cache.size > 5000) cache.clear();
  cache.set(ck, res);
  return res;
}

// Ganzes Token mit Satzzeichen korrigieren; Bindestrich-Wörter teilweise
export function correctToken(t, conf) {
  const m = t.match(/^([^\p{L}<>&)]*)(.*?)([^\p{L}<>&)]*)$/u);
  if (!m || !m[2]) return { t, changed: false, sure: true, known: true };
  const parts = m[2].split('-');
  let changed = false, sure = true, known = true;
  const fixed = parts.map((p) => {
    if (!p) return p;
    const r = correctWord(p, conf);
    changed ||= r.changed; sure &&= r.sure; known &&= r.known;
    // Großbuchstabe mitten im Wort nach der Korrektur („ſcHmackhafte“): klein schreiben
    if (/\p{Ll}\p{Lu}/u.test(r.word) && !/^\p{Lu}{2,}$/u.test(r.word)) { changed = true; return r.word[0] + r.word.slice(1).toLowerCase(); }
    return r.word;
  });
  return { t: m[1] + fixed.join('-') + m[3], changed, sure, known };
}

// Bruchzahlen, die als „1%“, „!/8“ o. ä. erkannt wurden
const FRACTIONS = { '2': '½', '4': '¼', '8': '⅛', 's': '⅛', '3': '⅓' };
export function fixFraction(t) {
  let m = t.match(/^([1-9]?)[!|Il1]\/([248s3])([,.;]?)$/);
  if (m) return { t: (m[1] || '') + FRACTIONS[m[2]] + m[3], changed: true };
  m = t.match(/^([1-9]?)%([,.;]?)$/);
  if (m) return { t: (m[1] || '') + '½' + m[2], changed: true };
  return null;
}
