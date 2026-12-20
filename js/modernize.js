// Wandelt das Ergebnis der Texterkennung in modernen, fließenden Text um.
// Eingabe: { paras: [ { lines: [ { words: [[text, confidence], ...] } ] } ] }
// Ausgabe: { text, uncertain: [[start, ende], ...] }  – Zeichenpositionen unsicherer Wörter

export const UNCERTAIN_BELOW = 75;

const HYPHENS = /[-=⸗¬“”"*»]$/;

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
const joinWords = (a, b) => { a.t = a.t.replace(HYPHENS, '') + b.t; a.c = Math.min(a.c, b.c); a.bs = [...(a.bs || []), ...(b.bs || [])]; };

function joinSpacedLetters(words) {
  const out = [];
  for (let i = 0; i < words.length;) {
    let end = i + 1;
    const letter = (w) => /^\p{L}$/u.test(w?.t || '') && w.bs.length === 1;
    if (letter(words[i])) {
      while (letter(words[end])) {
        const [, y0, x1, y1] = words[end - 1].bs[0];
        const [x0, top, , bottom] = words[end].bs[0];
        const height = Math.min(y1 - y0, bottom - top);
        if (height <= 0 || Math.min(y1, bottom) - Math.max(y0, top) < height * .6 ||
            x0 - x1 > height * .7 || x0 < x1 - height * .15) break;
        end++;
      }
    }
    const group = words.slice(i, end);
    if (group.length >= 4) {
      out.push({ t: group.map((w) => w.t).join(''), c: Math.min(68, ...group.map((w) => w.c)), bs: group.flatMap((w) => w.bs) });
    } else out.push(...group);
    i = end;
  }
  return out;
}

export function modernize(ocr, { flow = true, spell = null, learned = null } = {}) {
  // paras: Liste von Absätzen; Absatz = Liste von Zeilen; Zeile = Liste von {t, c}
  const paras = [];
  const warnings = [];
  let weakLines = 0;

  for (const para of ocr.paras || []) {
    const lines = [];
    for (const line of para.lines || []) {
      const raw = (line.words || []).filter((w) => w[0] && w[0].trim());
      if (!raw.length) continue;
      const weak = lineQuality(raw) < 30;
      if (weak) weakLines++;
      const words = raw.map(([t, c, x0, y0, x1, y1]) => ({ t: fixWord(t), c: weak ? Math.min(c, 29) : c, bs: x1 != null ? [[x0, y0, x1, y1]] : [] }))
        // einzelne Störzeichen (Flecken, Randmarken) weglassen, Gedankenstriche behalten
        .filter((w) => w.t && (/[\p{L}\d–.,:;!?%½¼¾⅛⅓]/u.test(w.t) || weak));
      if (words.length) lines.push(joinSpacedLetters(words));
    }
    if (!lines.length) continue;

    // Überschriften bleiben eigene Absätze
    if (para.heading) { const h = lines.flat(); h.heading = true; paras.push(flow ? [h] : lines); paras[paras.length - 1].heading = true; continue; }

    // Fortsetzung eines Absatzes aus dem vorigen Streifen
    if (para.cont && paras.length && !paras[paras.length - 1].heading) {
      const prevPara = paras[paras.length - 1];
      if (!flow) { prevPara.push(...lines); continue; }
      const prevLine = prevPara[prevPara.length - 1];
      for (const l of lines) {
        const words = l.slice();
        const prev = prevLine[prevLine.length - 1];
        if (prev && words[0] && endsWithBreak(prev) && /^\p{Ll}/u.test(words[0].t)) { joinWords(prev, words[0]); words.shift(); }
        prevLine.push(...words);
      }
      continue;
    }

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
        prev.bs = [...prev.bs, ...first.bs];
        words.shift();
      }
      out.push(...words);
    }
    // Absatz, der mitten im Wort getrennt wurde, mit dem vorigen verbinden
    const prevPara = paras[paras.length - 1];
    if (prevPara && !prevPara.heading && out.length) {
      const prevLine = prevPara[prevPara.length - 1];
      const last = prevLine[prevLine.length - 1];
      if (endsWithBreak(last) && /^\p{Ll}/u.test(out[0].t)) {
        joinWords(last, out[0]);
        prevLine.push(...out.slice(1));
        continue;
      }
      // Satz läuft weiter (Komma am Ende oder Kleinbuchstabe am Anfang): kein neuer Absatz
      if (last && (/,$/.test(last.t) || (/^\p{Ll}/u.test(out[0].t) && !/[.!?:;]$/.test(last.t)))) {
        prevLine.push(...out);
        continue;
      }
    }
    if (out.length) paras.push([out]);
  }

  // Gelerntes aus dem Buch, dann Wörterbuch-Korrektur (falls geladen)
  const corrections = [];
  const useSpell = spell && spell.isReady();
  if (useSpell) spell.setContext(learned);
  const lkey = (t) => t.toLowerCase().replace(/ß/g, 'ss');
  for (const lines of paras) for (const words of lines) for (const w of words) {
    const before = w.t;
    w.raw = before; // so wie erkannt – zum Lernen aus Korrekturen
    if (learned) {
      const m = before.match(/^([^\p{L}\d½¼¾⅛⅓]*)(.*?)([^\p{L}\d½¼¾⅛⅓]*)$/u);
      const core = m ? m[2] : before;
      const fx = core && Object.prototype.hasOwnProperty.call(learned.fix, core) ? learned.fix[core] : null;
      if (fx && !/[\d½¼¾⅛⅓%]/.test(core + fx.to)) {
        w.t = m[1] + fx.to + m[3];
        // Zahlen nie still ersetzen; sonst erst ab mehrfacher Bestätigung unmarkiert
        w.c = fx.n >= learned.sureAfter && !/[\d½¼¾⅛⅓%]/.test(core + fx.to) ? Math.max(w.c, UNCERTAIN_BELOW) : Math.min(w.c, 60);
        corrections.push([before, w.t]);
        continue;
      }
      if (core && learned.words.has(lkey(core))) continue;
    }
    if (!useSpell) continue;
    const f = spell.fixFraction(w.t);
    if (f || /[\d½¼¾⅛⅓%]/.test(w.t)) {
      // Ein Prozentzeichen oder ein Bruch darf durch den Wörterbuchmodus nicht geändert werden.
      if (f || w.c < 90) w.c = Math.min(w.c, 60);
      continue;
    }
    const r = spell.correctToken(w.t, w.c);
    if (r.changed) {
      w.t = r.t;
      // sichere Korrekturen nicht markieren, unsichere immer
      w.c = Math.min(w.c, 60);
      corrections.push([before, w.t]);
    } else if (!r.known) w.c = Math.min(w.c, 60); // Wort unbekannt → prüfen lassen
  }

  // Text zusammensetzen und Positionen unsicherer Wörter merken
  let text = '';
  const uncertain = [];
  const wmap = []; // je Wort: Anfang, Ende, Rahmen im Seitenbild (flach)
  paras.forEach((lines, pi) => {
    if (pi) text += '\n\n';
    lines.forEach((words, li) => {
      if (li) text += '\n';
      words.forEach((w, wi) => {
        if (wi) text += ' ';
        if (w.c < UNCERTAIN_BELOW) {
          const u = [text.length, text.length + w.t.length, w.raw && w.raw !== w.t ? w.raw : ''];
          if (w.bs && w.bs.length) u.push(w.bs);
          uncertain.push(u);
        }
        for (const bx of w.bs || []) wmap.push(text.length, text.length + w.t.length, ...bx.map(Math.round));
        text += w.t;
      });
    });
  });
  const headings = paras.filter((p) => p.heading).map((lines) => lines.map((ws) => ws.map((w) => w.t).join(' ')).join('\n'));
  if (weakLines) warnings.push(`${weakLines} Druckzeilen wurden mit niedriger Sicherheit erkannt. Bitte im Bild prüfen.`);
  return { text, uncertain, corrections, headings, wmap, warnings };
}

// ---------- Seitenzahl ----------
// Sucht die Seitenzahl am oberen und unteren Seitenrand: allein stehend („125“, „— 12 —“) oder in einer
// Kopf-/Fußzeile neben dem Kolumnentitel („96      Gemüse.“). Gibt die Zahl zurück und das
// Erkennungsergebnis ohne diese Zeile(n).
const DIGITLIKE = { ')': '1', 'j': '1', 'J': '1', 'l': '1', 'I': '1', 'i': '1', '|': '1', 'O': '0', 'o': '0', 'S': '5', 'B': '8' };

// Bogensignatur („1*“, „2*“ unten links auf dem ersten Blatt eines Druckbogens): keine Seitenzahl
const isSignature = (token) => /^\d{1,2}\s*[*%✱"”'’]+$/.test(token.trim());

// Streng: nur eine Zahl, höchstens von Strichen/Punkten/Klammern umgeben (Ergebnis der Randsuche)
export function strictNumber(text) {
  const m = /^[\s\-–—.(\[]*([0-9IlOoSZB]{1,4})[\s\-–—.)\]]*$/.exec(text || '');
  if (!m || !/\d/.test(m[1])) return null;
  const mapped = [...m[1]].map((c) => (/\d/.test(c) ? c : DIGITLIKE[c] || 'x')).join('');
  if (!/^\d+$/.test(mapped)) return null;
  const n = Number(mapped);
  return n > 0 && n < 3000 ? n : null;
}

function asNumber(token) {
  if (isSignature(token)) return null;
  const t = token.replace(/^[-–—.,:;*'"„“”(\[]+|[-–—.,:;*'"„“”\]]+$/g, '');
  if (!t || t.length > 4 || !/\d/.test(t)) return null;
  const mapped = [...t].map((c) => (/\d/.test(c) ? c : DIGITLIKE[c] || 'x')).join('');
  if (!/^\d+$/.test(mapped)) return null;
  const n = Number(mapped);
  return n > 0 && n < 3000 ? n : null;
}

export function extractPageNumber(ocr) {
  const paras = (ocr.paras || []).map((p) => ({ ...p, lines: p.lines.slice() }));
  const done = (n, remove, header = '') => {
    // Zeilen von hinten entfernen, damit die Indizes stimmen
    remove.sort((x, y) => x.pi - y.pi || y.li - x.li);
    for (const { pi, li } of remove) paras[pi].lines.splice(li, 1);
    return { number: n, header, ocr: { ...ocr, paras: paras.filter((p) => p.lines.length) } };
  };
  // Störzeichen vom Seitenrand (kurz und unsicher) nicht mitzählen
  const clean = (line) => line.words.filter((w) => w[0] && /[\p{L}\d]/u.test(w[0]) && !(w[1] < 60 && w[0].length <= 3 && !/\d/.test(w[0])));
  const all = [];
  paras.forEach((p, pi) => p.lines.forEach((line, li) => all.push({ pi, li, line, box: line.box && line.box.length === 4 ? line.box : null })));
  if (!all.length) return { number: null, header: '', ocr };

  // Kandidaten: Zeilen am oberen und unteren Seitenrand, die äußersten zuerst.
  // Mit Positionsangaben nach Lage im Bild, sonst nach Lesereihenfolge.
  let cands;
  const boxed = all.filter((e) => e.box);
  let medH = 0;
  if (boxed.length >= 3) {
    const hs = boxed.map((e) => e.box[3] - e.box[1]).sort((x, y) => x - y);
    medH = hs[hs.length >> 1];
    const top = Math.min(...boxed.map((e) => e.box[1])), bot = Math.max(...boxed.map((e) => e.box[3]));
    const edge = (e) => Math.min(e.box[1] - top, bot - e.box[3]);
    cands = boxed.filter((e) => edge(e) <= medH * 2.8).sort((x, y) => edge(x) - edge(y));
  } else {
    cands = [all[0], all[all.length - 1], all[1], all[all.length - 2]].filter((c, i, arr) => c && arr.indexOf(c) === i);
  }
  const sameRow = (a, b) => a.box && b.box && Math.min(a.box[3], b.box[3]) - Math.max(a.box[1], b.box[1]) > 0.5 * Math.min(a.box[3] - a.box[1], b.box[3] - b.box[1]);

  const junk = [];
  for (const c of cands) {
    const words = clean(c.line);
    // Bogensignatur: aus dem Text entfernen, aber nicht als Seitenzahl nehmen
    if (words.length === 1 && isSignature(words[0][0])) { junk.push(c); continue; }
    // Kleine, unsicher gelesene einzelne Zahl (meist die Bogensignatur in kleinerer Schrift)
    if (words.length === 1 && medH && c.box && c.box[3] - c.box[1] < medH * 0.58 && words[0][1] < 60 && asNumber(words[0][0]) != null) { junk.push(c); continue; }
    // 1) Zeile besteht nur aus der Zahl („95“, „– 95 –“)
    if (words.length === 1) {
      const n = asNumber(words[0][0]);
      if (n == null) continue;
      // Kolumnentitel in derselben Zeile, aber als eigene Zeile erkannt (z. B. „96      Gemüse.“)
      const mates = cands.filter((o) => o !== c && sameRow(o, c) && clean(o.line).length <= 5);
      const header = mates.map((o) => o.line.words.map((w) => w[0]).join(' ')).join(' ');
      return done(n, [c, ...mates, ...junk], header);
    }
    // 2) Kopf- oder Fußzeile mit Text und Zahl am Rand („96      Gemüse.“ / „Gemüse.      97“)
    if (words.length >= 2 && words.length <= 7 && medH) {
      for (const [num, next] of [[words[0], words[1]], [words[words.length - 1], words[words.length - 2]]]) {
        const n = asNumber(num[0]);
        if (n == null || num[2] == null || next[2] == null) continue;
        const gap = num === words[0] ? next[2] - num[4] : num[2] - next[4];
        if (gap < medH * 1.5) continue; // normaler Wortabstand: Text, keine Seitenzahl
        const rest = words.filter((w) => w !== num).map((w) => w[0]).join(' ');
        return done(n, [c, ...junk], rest);
      }
    }
  }
  if (junk.length) return done(null, junk);
  return { number: null, header: '', ocr };
}
