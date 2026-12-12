// Wandelt das Ergebnis der Texterkennung in modernen, fließenden Text um.
// Eingabe: { paras: [ { lines: [ { words: [[text, confidence], ...] } ] } ] }
// Ausgabe: { text, uncertain: [[start, ende], ...] }  – Zeichenpositionen unsicherer Wörter

export const UNCERTAIN_BELOW = 75;

const HYPHENS = /[-=⸗¬“”"*]$/;

export function fixWord(w) {
  return w
    .replace(/ſ/g, 's')
    // Fraktur-Ligaturen "ch" und "ck", die als Sonderzeichen gelesen werden
    .replace(/c<h/g, 'ch')
    .replace(/<h/g, 'ch')
    .replace(/(?<=\p{L})<|<(?=\p{L})/gu, 'ch')
    .replace(/[>&]k/g, 'ck')
    .replace(/(?<=\p{L})[>&](?=\p{L}|$)/gu, 'ck')
    // Gedankenstrich
    .replace(/^-{1,3}$/, '–')
    // Senkrechte Striche vom Seitenrand / Buchfalz
    .replace(/^[|]+|[|]+$/g, '');
}

function lineQuality(words) {
  const text = words.map((w) => w[0]).join('');
  if (!text) return 0;
  const letters = (text.match(/[\p{L}\d]/gu) || []).length;
  const avg = words.reduce((s, w) => s + w[1], 0) / words.length;
  return letters / text.length >= 0.5 ? avg : Math.min(avg, 20);
}

const endsWithBreak = (w) => w && w.t.length > 1 && HYPHENS.test(w.t);
const joinWords = (a, b) => { a.t = a.t.replace(HYPHENS, '') + b.t; a.c = Math.min(a.c, b.c); };

export function modernize(ocr, { flow = true } = {}) {
  // paras: Liste von Absätzen; Absatz = Liste von Zeilen; Zeile = Liste von {t, c}
  const paras = [];

  for (const para of ocr.paras || []) {
    const lines = [];
    for (const line of para.lines || []) {
      const raw = (line.words || []).filter((w) => w[0] && w[0].trim());
      if (!raw.length || lineQuality(raw) < 30) continue; // reiner Zeichensalat
      const words = raw.map(([t, c]) => ({ t: fixWord(t), c }))
        // einzelne Störzeichen (Flecken, Randmarken) weglassen, Gedankenstriche behalten
        .filter((w) => w.t && (/[\p{L}\d–]/u.test(w.t)));
      if (words.length) lines.push(words);
    }
    if (!lines.length) continue;

    if (!flow) { paras.push(lines); continue; }

    // Zeilen zu einem Absatz zusammenfügen, Silbentrennung auflösen
    const out = [];
    for (const l of lines) {
      const words = l.slice();
      const prev = out[out.length - 1];
      const first = words[0];
      if (prev && first && endsWithBreak(prev) && /^\p{Ll}/u.test(first.t)) {
        joinWords(prev, first);
        words.shift();
      } else if (prev && first && /\p{L}[-=⸗]$/u.test(prev.t) && /^\p{Lu}/u.test(first.t)) {
        prev.t = prev.t.replace(/[-=⸗]$/, '-') + first.t;
        prev.c = Math.min(prev.c, first.c);
        words.shift();
      }
      out.push(...words);
    }
    // Absatz, der mitten im Wort getrennt wurde, mit dem vorigen verbinden
    const prevPara = paras[paras.length - 1];
    if (prevPara && out.length) {
      const prevLine = prevPara[prevPara.length - 1];
      if (endsWithBreak(prevLine[prevLine.length - 1]) && /^\p{Ll}/u.test(out[0].t)) {
        joinWords(prevLine[prevLine.length - 1], out[0]);
        prevLine.push(...out.slice(1));
        continue;
      }
    }
    if (out.length) paras.push([out]);
  }

  // Text zusammensetzen und Positionen unsicherer Wörter merken
  let text = '';
  const uncertain = [];
  paras.forEach((lines, pi) => {
    if (pi) text += '\n\n';
    lines.forEach((words, li) => {
      if (li) text += '\n';
      words.forEach((w, wi) => {
        if (wi) text += ' ';
        if (w.c < UNCERTAIN_BELOW && /[\p{L}\d]/u.test(w.t)) uncertain.push([text.length, text.length + w.t.length]);
        text += w.t;
      });
    });
  });
  return { text, uncertain };
}
