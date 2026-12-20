import { crc32 } from './docx.js';
// Bildverarbeitung: Foto laden, Seitenecken finden, entzerren, für die Texterkennung aufbereiten.

export function newCanvas() {
  return typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
}

const MAX_SOURCE = 3200; // längste Kante des Arbeitsbilds (Speichergrenzen von iOS)

export async function loadImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    const scale = Math.min(1, MAX_SOURCE / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function rotateCanvas(src, clockwise = true) {
  const c = newCanvas();
  c.width = src.height;
  c.height = src.width;
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((clockwise ? 1 : -1) * Math.PI / 2);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

export function toGray(canvas) {
  const { width: w, height: h } = canvas;
  const data = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const g = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) {
    g[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return g;
}

// ---------- Automatische Seitenerkennung ----------
// Sucht von der Bildmitte aus die Ränder der hellen Buchseite (Buchfalz, Tisch, Bildrand).
// Je Rand werden zwei Messpunkte bestimmt, daraus Geraden und deren Schnittpunkte als Ecken.
export function detectCorners(canvas) {
  const fallback = [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]];
  try {
    const S = 400;
    const scale = S / Math.max(canvas.width, canvas.height);
    const w = Math.max(16, Math.round(canvas.width * scale));
    const h = Math.max(16, Math.round(canvas.height * scale));
    const small = newCanvas();
    small.width = w; small.height = h;
    small.getContext('2d').drawImage(canvas, 0, 0, w, h);
    // Schrift ausblenden (Maximum-Filter), damit nur Papier und Ränder übrig bleiben
    const g = maxFilter(toGray(small), w, h, 2);
    releaseCanvas(small);

    const colProfile = (y0, y1, x0 = 0, x1 = w) => {
      const p = new Float32Array(w);
      for (let x = x0; x < x1; x++) {
        let s = 0;
        for (let y = y0; y < y1; y++) s += g[y * w + x];
        p[x] = s / (y1 - y0);
      }
      return smooth(p, Math.max(1, Math.round(w * 0.006)));
    };
    const rowProfile = (x0, x1) => {
      const p = new Float32Array(h);
      for (let y = 0; y < h; y++) {
        let s = 0;
        for (let x = x0; x < x1; x++) s += g[y * w + x];
        p[y] = s / (x1 - x0);
      }
      return smooth(p, Math.max(2, Math.round(h * 0.02)));
    };
    const paperLevel = (p, a, b) => {
      const v = Array.from(p.slice(a, b)).sort((m, n) => m - n);
      return v[Math.floor(v.length * 0.8)];
    };
    // Vom Startpunkt nach außen laufen, bis die Helligkeit deutlich unter Papierniveau fällt
    // Vom Startpunkt nach außen laufen, bis die Helligkeit deutlich abfällt:
    // unter das Papierniveau ODER sprunghaft gegenüber dem gerade überquerten Papier.
    const walk = (p, start, dir, level) => {
      const k = Math.max(3, Math.round(p.length * 0.04));
      const hist = [];
      let i = start;
      while (i + dir >= 0 && i + dir < p.length) {
        hist.push(p[i]);
        if (hist.length > k) hist.shift();
        const recent = Math.max(...hist);
        const lim = Math.max(level * 0.3, recent * 0.8);
        const n1 = p[i + dir], n2 = (i + 2 * dir >= 0 && i + 2 * dir < p.length) ? p[i + 2 * dir] : 0;
        if (n1 < lim && n2 < lim) return i + dir;
        i += dir;
      }
      return dir < 0 ? 0 : p.length - 1;
    };

    const cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    // Ränder in mehreren Bändern messen und robust eine Gerade anpassen,
    // damit ein einzelner Fehlgriff (Schatten, Nachbarseite) den Rahmen nicht verkippt.
    const BANDS = [0.12, 0.26, 0.40, 0.54, 0.68, 0.82];
    const BW = 0.12;
    const side = BANDS.map((a) => {
      const p = colProfile(Math.floor(h * a), Math.floor(h * (a + BW)));
      const lvl = paperLevel(p, Math.floor(w * 0.3), Math.floor(w * 0.7));
      return { y: (a + BW / 2) * h, l: walk(p, cx, -1, lvl), r: walk(p, cx, 1, lvl) };
    });
    // Zwei Hauptbänder (bewährte Messung); nur wenn sie der robusten Geraden widersprechen,
    // gilt die robuste Anpassung über alle Bänder.
    const main = [[0.2, 0.4], [0.6, 0.8]].map(([a, b]) => {
      const p = colProfile(Math.floor(h * a), Math.floor(h * b));
      const lvl = paperLevel(p, Math.floor(w * 0.3), Math.floor(w * 0.7));
      return { y: (a + b) / 2 * h, l: walk(p, cx, -1, lvl), r: walk(p, cx, 1, lvl) };
    });
    const Lf = pickFit(main.map((s) => [s.y, s.l]), robustFit(side.map((s) => [s.y, s.l]), w), w);
    const Rf = pickFit(main.map((s) => [s.y, s.r]), robustFit(side.map((s) => [s.y, s.r]), w), w);
    const left = Math.max(...main.map((s) => Lf.at(s.y))), right = Math.min(...main.map((s) => Rf.at(s.y)));
    if (right - left < w * 0.25) return fallback;
    const pw = right - left;
    const mainTb = [[0.2, 0.4], [0.6, 0.8]].map(([a, b]) => {
      const x0 = Math.floor(left + pw * a), x1 = Math.max(x0 + 1, Math.floor(left + pw * b));
      const p = rowProfile(x0, x1);
      const lvl = paperLevel(p, Math.floor(h * 0.3), Math.floor(h * 0.7));
      return { x: (x0 + x1) / 2, t: walk(p, cy, -1, lvl), b: walk(p, cy, 1, lvl) };
    });
    // oben/unten: zwei Bänder genügen (Wölbung am Fuß ist hier wichtiger als Ausreißer)
    const twoPoint = ([p, q]) => { const m = q[0] !== p[0] ? (q[1] - p[1]) / (q[0] - p[0]) : 0; return { m, n: p[1] - m * p[0] }; };
    const Tf = twoPoint(mainTb.map((s) => [s.x, s.t]));
    const Bf = twoPoint(mainTb.map((s) => [s.x, s.b]));
    // Geraden als a*x + b*y = c: senkrechte Ränder x = m*y + n, waagrechte y = m*x + n
    const L = [1, -Lf.m, Lf.n], R = [1, -Rf.m, Rf.n];
    const T = [-Tf.m, 1, Tf.n], B = [-Bf.m, 1, Bf.n];
    const quad = [intersect(T, L), intersect(T, R), intersect(B, R), intersect(B, L)]
      .map((pt) => pt ? [clamp01(pt[0] / w), clamp01(pt[1] / h)] : null);
    if (quad.some((q) => !q) || polyArea(quad) < 0.12) return fallback;
    return quad;
  } catch (e) {
    return fallback;
  }
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

// Gerade v = m*u + n durch Messpunkte [u, v]; Ausreißer (weit vom Median) werden verworfen,
// die Neigung ist begrenzt. Bei zu wenig Übereinstimmung: gerade Linie durch den Median.
function robustFit(pts, size) {
  const med = (arr) => { const s = arr.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const mv = med(pts.map((p) => p[1]));
  const ins = pts.filter((p) => Math.abs(p[1] - mv) <= size * 0.05);
  let m = 0, n = mv;
  if (ins.length >= 3) {
    const mu = ins.reduce((s, p) => s + p[0], 0) / ins.length;
    const vv = ins.reduce((s, p) => s + p[1], 0) / ins.length;
    let sxy = 0, sxx = 0;
    for (const [u, v] of ins) { sxy += (u - mu) * (v - vv); sxx += (u - mu) * (u - mu); }
    m = sxx > 0 ? Math.max(-0.12, Math.min(0.12, sxy / sxx)) : 0;
    n = vv - m * mu;
  }
  return { m, n, at: (u) => m * u + n };
}

// Gerade durch zwei Punkte, falls sie mit der robusten Geraden übereinstimmt (±2,5 %)
function pickFit([p, q], robust, size) {
  const m = q[0] !== p[0] ? (q[1] - p[1]) / (q[0] - p[0]) : 0;
  const n = p[1] - m * p[0];
  const ok = Math.abs(m) <= 0.12 && [p, q].every(([u, v]) => Math.abs(v - robust.at(u)) <= size * 0.025);
  return ok ? { m, n, at: (u) => m * u + n } : robust;
}

function smooth(p, r) {
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, i - r); k <= Math.min(p.length - 1, i + r); k++) { s += p[k]; n++; }
    out[i] = s / n;
  }
  return out;
}

function intersect(l1, l2) {
  const det = l1[0] * l2[1] - l2[0] * l1[1];
  if (Math.abs(det) < 1e-9) return null;
  return [(l1[2] * l2[1] - l2[2] * l1[1]) / det, (l1[0] * l2[2] - l2[0] * l1[2]) / det];
}

function maxFilter(src, w, h, r) {
  const tmp = new Uint8ClampedArray(src.length);
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) m = Math.max(m, src[y * w + k]);
      tmp[y * w + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) m = Math.max(m, tmp[k * w + x]);
      out[y * w + x] = m;
    }
  }
  return out;
}

function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

// ---------- Entzerren ----------
// corners: 4 Punkte [oben-links, oben-rechts, unten-rechts, unten-links], normiert 0..1
export function warpPage(canvas, corners, { minW = 1800, maxW = 2600 } = {}) {
  const sw = canvas.width, sh = canvas.height;
  const pts = corners.map(([x, y]) => [x * sw, y * sh]);
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let W = Math.max(dist(pts[0], pts[1]), dist(pts[3], pts[2]));
  let H = Math.max(dist(pts[0], pts[3]), dist(pts[1], pts[2]));
  // Zielbreite 1800–2600 px: kleine Fotos werden vergrößert, große verkleinert
  const target = Math.min(maxW, Math.max(minW, W));
  const s = target / W;
  W = Math.round(W * s);
  H = Math.round(H * s);

  const Hm = homography([[0, 0], [W, 0], [W, H], [0, H]], pts);
  if (!Number.isFinite(W + H) || W < 2 || H < 2 || W * H > 12_000_000) throw new Error('Der Zuschnitt ist zu schmal oder zu stark verzerrt.');
  const src = toGray(canvas);
  const out = new Uint8ClampedArray(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = Hm[6] * x + Hm[7] * y + 1;
      const u = (Hm[0] * x + Hm[1] * y + Hm[2]) / d;
      const v = (Hm[3] * x + Hm[4] * y + Hm[5]) / d;
      out[y * W + x] = bilinear(src, sw, sh, u, v);
    }
  }
  return { gray: out, width: W, height: H };
}

function bilinear(src, w, h, x, y) {
  if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 255;
  const x0 = x | 0, y0 = y | 0;
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const fx = x - x0, fy = y - y0;
  const a = src[y0 * w + x0], b = src[y0 * w + x1];
  const c = src[y1 * w + x0], d = src[y1 * w + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

// Projektive Abbildung von 4 Quellpunkten auf 4 Zielpunkte (Gauß-Elimination)
function homography(from, to) {
  const A = [], B = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); B.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); B.push(v);
  }
  const n = 8;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    [B[c], B[p]] = [B[p], B[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      B[r] -= f * B[c];
    }
  }
  return B.map((b, i) => b / A[i][i]);
}

// ---------- Aufbereitung für die Texterkennung ----------
// Schatten/Vergilbung ausgleichen (Division durch weichgezeichneten Hintergrund) und binarisieren.
export function preprocess({ gray, width: w, height: h }, { binarize = true } = {}) {
  const r = Math.max(8, Math.round(w / 60));
  const bg = boxBlur(gray, w, h, r);
  const norm = new Uint8ClampedArray(w * h);
  for (let i = 0; i < norm.length; i++) {
    norm[i] = bg[i] ? Math.min(255, (gray[i] * 255) / bg[i]) : 255;
  }
  if (!binarize) return { gray: norm, width: w, height: h };
  const t = otsu(norm);
  for (let i = 0; i < norm.length; i++) norm[i] = norm[i] > t ? 255 : 0;
  return { gray: norm, width: w, height: h };
}

function boxBlur(src, w, h, r) {
  // Integralbild (Uint32 reicht: 255 * 9,4 Mio. Pixel < 2^32)
  const W1 = w + 1;
  const integ = new Uint32Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += src[y * w + x];
      integ[(y + 1) * W1 + x + 1] = integ[y * W1 + x + 1] + row;
    }
  }
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const sum = integ[y1 * W1 + x1] - integ[y0 * W1 + x1] - integ[y1 * W1 + x0] + integ[y0 * W1 + x0];
      out[y * w + x] = sum / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

export function otsu(g) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const total = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thresh = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thresh = i; }
  }
  return thresh;
}

export function grayToCanvas({ gray, width, height }) {
  const c = newCanvas();
  c.width = width; c.height = height;
  const ctx = c.getContext('2d');
  const id = ctx.createImageData(width, height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    id.data[j] = id.data[j + 1] = id.data[j + 2] = gray[i];
    id.data[j + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}

export function canvasToBlob(canvas, type = 'image/png', quality) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type, quality });
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Bild konnte nicht kodiert werden.')), type, quality));
}

export function releaseCanvas(c) {
  if (c) { c.width = 0; c.height = 0; }
}

// ---------- Spaltenerkennung ----------
// Findet eine durchgehende senkrechte Lücke (zweispaltiger Satz). Dann wird die Seite in
// waagrechte Abschnitte (z. B. Rezepte) zerlegt und je Abschnitt erst links, dann rechts gelesen.
// Rückgabe: Liste von Rechtecken in Lesereihenfolge; null = normale, einspaltige Seite.
export function detectRegions({ gray, width: w, height: h }) {
  const y0 = Math.floor(h * 0.03), y1 = Math.ceil(h * 0.97);
  const colInk = new Uint32Array(w);
  for (let y = y0; y < y1; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) if (gray[row + x] < 128) colInk[x]++;
  }
  const total = colInk.reduce((a, b) => a + b, 0);
  if (!total) return null;
  // Tiefstes "Tal" der Druckerschwärze im mittleren Bereich (gewellte Seiten: kein völlig leerer Streifen)
  const k = Math.max(1, Math.round(w * 0.0025));
  const sm = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let j = Math.max(0, x - k); j <= Math.min(w - 1, x + k); j++) { s += colInk[j]; n++; }
    sm[x] = s / n;
  }
  const xa = Math.floor(w * 0.2), xb = Math.ceil(w * 0.8);
  let split = xa;
  for (let x = xa; x < xb; x++) if (sm[x] < sm[split]) split = x;
  const mid = Array.from(colInk.slice(Math.floor(w * 0.1), Math.ceil(w * 0.9))).sort((m, n) => m - n);
  const median = mid[Math.floor(mid.length / 2)] || 1;
  if (sm[split] > median * 0.12) return null;
  // Schnitt in die Mitte der Lücke legen, nicht an ihren dunkelsten Punkt
  const valley = sm[split] * 2 + 2;
  let va = split, vb = split;
  while (va > xa && sm[va - 1] <= valley) va--;
  while (vb < xb && sm[vb + 1] <= valley) vb++;
  split = Math.round((va + vb) / 2);
  let leftInk = 0;
  for (let x = 0; x < split; x++) leftInk += colInk[x];
  if (leftInk < total * 0.12 || leftInk > total * 0.88) return null;

  // Abschnitte: Jeder Block der linken Spalte (Überschrift + Zutaten) beginnt einen Abschnitt.
  // Die rechte Spalte wird an einer leeren Zeile in der Nähe derselben Höhe getrennt.
  const blankRows = (x0, x1) => {
    const lim = Math.max(2, (x1 - x0) * 0.003);
    const out = new Uint8Array(h);
    for (let y = 0; y < h; y++) {
      let ink = 0;
      const row = y * w;
      for (let x = x0; x < x1; x++) if (gray[row + x] < 128) ink++;
      out[y] = ink <= lim ? 1 : 0;
    }
    return out;
  };
  const lb = blankRows(0, split), rb = blankRows(split, w);
  const minGap = Math.round(h * 0.015);
  const blocks = [];
  let bs = -1, gap = 0;
  for (let y = 0; y < h; y++) {
    if (!lb[y]) { if (bs < 0) bs = y; gap = 0; }
    else if (bs >= 0 && ++gap >= minGap) { blocks.push([bs, y - gap + 1]); bs = -1; gap = 0; }
  }
  if (bs >= 0) blocks.push([bs, h]);
  // Winzige Blöcke (Flecken, Seitenzahl) ignorieren
  const inkIn = ([a, b]) => { let n = 0; for (let y = a; y < b; y++) for (let x = 0; x < split; x++) if (gray[y * w + x] < 128) n++; return n; };
  const leftTotal = inkIn([0, h]) || 1;
  const real = blocks.filter((bl) => bl[1] - bl[0] > h * 0.01 && inkIn(bl) > leftTotal * 0.03);

  const leftCuts = [0], rightCuts = [0];
  for (let i = 1; i < real.length; i++) {
    const cut = Math.max(real[i - 1][1], real[i][0] - Math.round(minGap / 2));
    leftCuts.push(cut);
    let rc = cut;
    const reach = Math.round(h * 0.04);
    for (let d = 0; d <= reach; d++) {
      if (cut - d >= 0 && rb[cut - d]) { rc = cut - d; break; }
      if (cut + d < h && rb[cut + d]) { rc = cut + d; break; }
    }
    rightCuts.push(rc);
  }
  leftCuts.push(h); rightCuts.push(h);

  const rects = [];
  const hasInk = (x0, x1, y0, y1, blank) => { for (let y = y0; y < y1; y++) if (!blank[y]) return true; return false; };
  for (let i = 0; i < leftCuts.length - 1; i++) {
    const [la, lz] = [leftCuts[i], leftCuts[i + 1]];
    const [ra, rz] = [rightCuts[i], rightCuts[i + 1]];
    if (lz - la > 8 && hasInk(0, split, la, lz, lb)) rects.push({ left: 0, top: la, width: split, height: lz - la });
    if (rz - ra > 8 && hasInk(split, w, ra, rz, rb)) rects.push({ left: split, top: ra, width: w - split, height: rz - ra });
  }
  return rects.length ? rects : null;
}

// ---------- Aufteilen in Streifen für parallele Erkennung ----------
// Schneidet eine einspaltige Seite an Leerzeilen in n waagrechte Streifen.
// cont = true: der Streifen setzt einen Absatz fort (Schnitt zwischen zwei Zeilen, nicht zwischen Absätzen).
export function splitStrips({ gray, width: w, height: h }, n = 2) {
  if (n < 2) return null;
  const blank = new Uint8Array(h);
  // Nur den inneren Bereich betrachten: Ränder (Buchschnitt, Nachbarseite) stören sonst
  const xa = Math.floor(w * 0.08), xb = Math.ceil(w * 0.92);
  const lim = Math.max(2, (xb - xa) * 0.002);
  for (let y = 0; y < h; y++) {
    let ink = 0;
    const row = y * w;
    for (let x = xa; x < xb; x++) if (gray[row + x] < 128) ink++;
    blank[y] = ink <= lim ? 1 : 0;
  }
  // Leerräume zwischen Textzeilen sammeln
  const runs = [];
  let s = -1;
  for (let y = 0; y <= h; y++) {
    const b = y < h && blank[y];
    if (b && s < 0) s = y;
    if (!b && s >= 0) { if (s > 0 && y < h) runs.push([s, y]); s = -1; }
  }
  if (runs.length < 4) return null;
  const lens = runs.map(([a, b]) => b - a).sort((a, b) => a - b);
  const lineGap = lens[Math.floor(lens.length / 2)];
  const cuts = [];
  for (let k = 1; k < n; k++) {
    const target = (h * k) / n;
    const near = runs.filter(([a, b]) => Math.abs((a + b) / 2 - target) < h * 0.12);
    if (!near.length) return null;
    // Absatzlücken bevorzugen, sonst die Zeilenlücke, die dem Ziel am nächsten liegt
    near.sort((r1, r2) => (r2[1] - r2[0]) - (r1[1] - r1[0]) || Math.abs((r1[0] + r1[1]) / 2 - target) - Math.abs((r2[0] + r2[1]) / 2 - target));
    let pick = near[0];
    const para = pick[1] - pick[0] >= lineGap * 1.6;
    if (!para) {
      near.sort((r1, r2) => Math.abs((r1[0] + r1[1]) / 2 - target) - Math.abs((r2[0] + r2[1]) / 2 - target));
      pick = near[0];
    }
    cuts.push({ y: Math.round((pick[0] + pick[1]) / 2), cont: !para });
  }
  const rects = [];
  let top = 0;
  for (let i = 0; i <= cuts.length; i++) {
    const bottom = i < cuts.length ? cuts[i].y : h;
    rects.push({ left: 0, top, width: w, height: bottom - top, cont: i > 0 ? cuts[i - 1].cont : false });
    top = bottom;
  }
  return rects;
}

// ---------- Bildqualität ----------
// Schärfe: mittlere Kantenstärke (Laplace) im inneren Bereich, bezogen auf den Kontrast.
// Gemessen auf einer auf ca. 900 px Breite verkleinerten Kopie, damit der Wert nicht von der
// Fotoauflösung abhängt. Schwellwert siehe SHARPNESS_MIN (an echten Fotos kalibriert).
export const SHARPNESS_MIN = 0.06;

export function sharpness({ gray, width: W, height: H }) {
  const f = Math.max(1, Math.round(W / 900));
  const w = Math.floor(W / f), h = Math.floor(H / f);
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) s += gray[(y * f + dy) * W + x * f + dx];
      g[y * w + x] = s / (f * f);
    }
  }
  const x0 = Math.floor(w * 0.15), x1 = Math.floor(w * 0.85);
  const y0 = Math.floor(h * 0.15), y1 = Math.floor(h * 0.85);
  let sum = 0, n = 0, lo = 255, hi = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * w + x;
      const v = g[i];
      sum += Math.abs(4 * v - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]);
      n++;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return n ? sum / n / Math.max(1, hi - lo) : 0;
}

// ---------- Zeilenabstand messen ----------
// Liefert den typischen Abstand zweier Textzeilen (in Pixeln) im Bereich r,
// ermittelt über die Autokorrelation des Zeilen-Tintenprofils. 0 = unbekannt.
export function linePitch({ gray, width: w }, r) {
  const xa = r.left + Math.floor(r.width * 0.1), xb = r.left + Math.ceil(r.width * 0.9);
  const n = r.height;
  if (n < 60) return 0;
  const p = new Float64Array(n);
  let mean = 0;
  for (let y = 0; y < n; y++) {
    const row = (r.top + y) * w;
    let ink = 0;
    for (let x = xa; x < xb; x++) if (gray[row + x] < 128) ink++;
    p[y] = ink;
    mean += ink;
  }
  mean /= n;
  for (let y = 0; y < n; y++) p[y] -= mean;
  let e0 = 0;
  for (let y = 0; y < n; y++) e0 += p[y] * p[y];
  if (!e0) return 0;
  const maxLag = Math.min(250, Math.floor(n / 2));
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 12; lag <= maxLag; lag++) {
    let s = 0;
    for (let y = 0; y + lag < n; y++) s += p[y] * p[y + lag];
    ac[lag] = s / e0;
  }
  // erstes deutliches lokales Maximum
  let best = 0, bestV = 0.15;
  for (let lag = 13; lag < maxLag; lag++) {
    if (ac[lag] > ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > bestV) {
      // Ein Vielfaches eines früheren Maximums zählt nicht
      best = lag; bestV = ac[lag];
      break;
    }
  }
  return best;
}

// ---------- Komplette Aufbereitung einer entzerrten Seite ----------
// Graustufen-Normalisierung, Binarisierung, Entkrümmung gewölbter Seiten,
// Spalten/Streifen und je Bereich ein Maßstab für eine einheitliche Zeilenhöhe.
export const TARGET_PITCH = 40;

export function preparePage(warped, nStrips, { dewarp = null, adaptive = false, profile = 'auto' } = {}) {
  const bin = preprocess(warped, { binarize: !adaptive });
  if (adaptive) {
    const local = boxBlur(bin.gray, bin.width, bin.height, Math.max(12, Math.round(bin.width / 80)));
    const global = otsu(bin.gray);
    for (let i = 0; i < bin.gray.length; i++) {
      const threshold = Math.min(205, Math.max(global - 12, local[i] - 25));
      bin.gray[i] = bin.gray[i] < threshold ? 0 : 255;
    }
  }
  let curved = 0;
  if (dewarp) {
    try {
      const tr = dewarp.traceSegments(bin);
      const field = tr && dewarp.fitField(tr, 3);
      // Unplausibel starke Verschiebungen deuten auf eine Fehlmessung hin
      if (field) {
        const backup = bin.gray.slice();
        curved = dewarp.applyField([bin], field);
        if (curved > bin.height * 0.08) { bin.gray.set(backup); curved = 0; }
        else for (let i = 0; i < bin.gray.length; i++) bin.gray[i] = bin.gray[i] < 128 ? 0 : 255;
      }
    } catch (e) {
      console.warn('Entkrümmung übersprungen', e);
    }
  }
  const regions = (profile === 'prose' ? null : detectRegions(bin)) || splitStrips(bin, nStrips) || [{ left: 0, top: 0, width: bin.width, height: bin.height }];
  for (const r of regions) {
    const lp = linePitch(bin, r);
    r.scale = lp ? Math.round(Math.min(1.5, Math.max(0.4, TARGET_PITCH / lp)) * 1000) / 1000 : 1;
  }
  return { bin, regions, curved };
}

// ---------- Doppelseite ----------
// Buchfalz finden: dunkelster senkrechter Streifen (Schatten) im mittleren Bilddrittel.
// Ergebnis: x als Anteil der Bildbreite.
export function findGutter(canvas) {
  const S = 400;
  const scale = S / Math.max(canvas.width, canvas.height);
  const w = Math.max(16, Math.round(canvas.width * scale)), h = Math.max(16, Math.round(canvas.height * scale));
  const small = newCanvas();
  small.width = w; small.height = h;
  small.getContext('2d').drawImage(canvas, 0, 0, w, h);
  const g = maxFilter(toGray(small), w, h, 2); // Schrift ausblenden
  releaseCanvas(small);
  const col = new Float64Array(w);
  const ya = Math.floor(h * 0.15), yb = Math.ceil(h * 0.85);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = ya; y < yb; y++) s += g[y * w + x];
    col[x] = s / (yb - ya);
  }
  const r = Math.max(1, Math.round(w / 100));
  let best = Math.round(w / 2), bv = Infinity;
  for (let x = Math.floor(w * 0.33); x <= Math.ceil(w * 0.67); x++) {
    let s = 0, n = 0;
    for (let k = -r; k <= r; k++) { const v = col[x + k]; if (v !== undefined) { s += v; n++; } }
    // leichte Bevorzugung der Mitte
    const v = s / n + Math.abs(x - w / 2) / w * 40;
    if (v < bv) { bv = v; best = x; }
  }
  return best / w;
}

// Zwei Seiten einer Doppelseite erkennen: je Hälfte eine eigene Seitenerkennung.
// Ergebnis: [linke Ecken, rechte Ecken] in Anteilen des Gesamtbilds.
export function detectSpread(canvas) {
  const gx = findGutter(canvas);
  const W = canvas.width, H = canvas.height;
  const ov = Math.round(W * 0.03);
  const halves = [[0, Math.min(W, Math.round(gx * W) + ov)], [Math.max(0, Math.round(gx * W) - ov), W]];
  return halves.map(([a, b]) => {
    const c = newCanvas();
    c.width = b - a; c.height = H;
    c.getContext('2d').drawImage(canvas, a, 0, b - a, H, 0, 0, b - a, H);
    const q = detectCorners(c);
    releaseCanvas(c);
    return q.map(([x, y]) => [(a + x * (b - a)) / W, y]);
  });
}

// ---------- Platzsparendes Speichern ----------
// Seitenbilder sind reines Schwarz-Weiß: als 1-Bit-PNG brauchen sie etwa ein Viertel des Platzes.

export async function encodeBinaryPng({ gray, width, height }) {
  if (typeof CompressionStream === 'undefined') return null;
  const stride = Math.ceil(width / 8) + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride; // Filterbyte 0
    const src = y * width;
    for (let x = 0; x < width; x++) if (gray[src + x] >= 128) raw[row + 1 + (x >> 3)] |= 0x80 >> (x & 7);
  }
  const zlib = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width); hv.setUint32(4, height);
  ihdr[8] = 1; ihdr[9] = 0; // 1 Bit, Graustufen
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Blob([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib), chunk('IEND', new Uint8Array(0))], { type: 'image/png' });
}

// Vorhandenes Seitenbild nachträglich verkleinern (null, wenn es nichts bringt)
export async function shrinkImage(blob) {
  const bmp = await createImageBitmap(blob);
  const c = newCanvas();
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const gray = new Uint8Array(c.width * c.height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = d[j];
  const out = await encodeBinaryPng({ gray, width: c.width, height: c.height });
  releaseCanvas(c);
  return out && out.size < blob.size * 0.8 ? out : null;
}

// ---------- Freistehende Zeichengruppen am Seitenrand (Seitenzahl) ----------
// Sucht im Bereich [y0, y1) zusammenhängende Druckflecken, fasst nahe beieinander
// liegende zu Gruppen zusammen und liefert Gruppen in Ziffern-/Wortgröße.
export function inkClusters(canvas, y0, y1, medH) {
  const W = canvas.width;
  y0 = Math.max(0, Math.round(y0)); y1 = Math.min(canvas.height, Math.round(y1));
  const H = y1 - y0;
  if (H < medH * 0.5 || W < 10) return [];
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, y0, W, H).data;
  const ink = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < ink.length; i++, j += 4) ink[i] = data[j] + data[j + 1] + data[j + 2] < 384 ? 1 : 0;
  const label = new Int32Array(W * H);
  const stack = new Int32Array(W * H);
  const comps = [];
  for (let s = 0; s < ink.length; s++) {
    if (!ink[s] || label[s]) continue;
    const id = comps.length + 1;
    let sp = 0, x0 = W, x1 = 0, ya = H, yb = 0, area = 0;
    stack[sp++] = s; label[s] = id;
    while (sp) {
      const p = stack[--sp];
      const x = p % W, y = (p - x) / W;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < ya) ya = y; if (y > yb) yb = y;
      if (x > 0 && ink[p - 1] && !label[p - 1]) { label[p - 1] = id; stack[sp++] = p - 1; }
      if (x < W - 1 && ink[p + 1] && !label[p + 1]) { label[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && ink[p - W] && !label[p - W]) { label[p - W] = id; stack[sp++] = p - W; }
      if (y < H - 1 && ink[p + W] && !label[p + W]) { label[p + W] = id; stack[sp++] = p + W; }
    }
    comps.push({ x0, x1: x1 + 1, y0: ya, y1: yb + 1, area });
  }
  // Staub weglassen, Ränder (Buchkante, Nachbarseite) ausschließen
  const minSide = Math.max(2, medH * 0.08);
  const parts = comps.filter((c) => (c.x1 - c.x0 >= minSide || c.y1 - c.y0 >= minSide) && c.area >= minSide * minSide
    && c.x0 > 2 && c.x1 < W - 2 && c.y1 - c.y0 < medH * 2.2).sort((a, b) => a.x0 - b.x0);
  // Nachbarn zu Gruppen zusammenfassen (Ziffern einer Zahl, Gedankenstriche daneben)
  const groups = [];
  for (const c of parts) {
    const g = groups.find((g) => c.x0 - g.x1 < medH * 0.6 && Math.min(g.y1, c.y1) - Math.max(g.y0, c.y0) > -medH * 0.2);
    if (g) { g.x0 = Math.min(g.x0, c.x0); g.x1 = Math.max(g.x1, c.x1); g.y0 = Math.min(g.y0, c.y0); g.y1 = Math.max(g.y1, c.y1); g.n++; }
    else groups.push({ ...c, n: 1 });
  }
  return groups
    .filter((g) => g.y1 - g.y0 >= medH * 0.58 && g.y1 - g.y0 <= medH * 2 && g.x1 - g.x0 <= medH * 6)
    .map((g) => ({ left: g.x0, top: g.y0 + y0, width: g.x1 - g.x0, height: g.y1 - g.y0 }));
}
