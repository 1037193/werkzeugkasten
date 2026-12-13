// Entkrümmung gewölbter Buchseiten.
// Idee: Textzeilen-Stücke auf der ganzen Seite verfolgen, daraus ein glattes
// Verschiebungsfeld berechnen und das Bild spaltenweise so verschieben,
// dass jede Zeile gerade liegt.

const INK = 128;

function pitchOf(gray, w, xa, xb, ya, yb) {
  const n = yb - ya;
  const p = new Float64Array(n);
  let mean = 0;
  for (let y = 0; y < n; y++) {
    const row = (ya + y) * w;
    let ink = 0;
    for (let x = xa; x < xb; x++) if (gray[row + x] < INK) ink++;
    p[y] = ink;
    mean += ink;
  }
  mean /= n || 1;
  let e0 = 0;
  for (let y = 0; y < n; y++) { p[y] -= mean; e0 += p[y] * p[y]; }
  if (!e0) return 0;
  let prev = 1, prev2 = 1;
  for (let lag = 10; lag <= Math.min(260, n / 2); lag++) {
    let s = 0;
    for (let y = 0; y + lag < n; y++) s += p[y] * p[y + lag];
    const v = s / e0;
    if (lag > 12 && prev > prev2 && prev >= v && prev > 0.15) return lag - 1;
    prev2 = prev; prev = v;
  }
  return 0;
}

function slicePeaks(gray, w, xa, xb, ya, yb, pitch) {
  const n = yb - ya;
  const prof = new Float64Array(n);
  for (let y = 0; y < n; y++) {
    const row = (ya + y) * w;
    let ink = 0;
    for (let x = xa; x < xb; x++) if (gray[row + x] < INK) ink++;
    prof[y] = ink;
  }
  const r = Math.max(1, Math.round(pitch / 6));
  const sm = new Float64Array(n);
  let acc = 0, cnt = 0;
  for (let y = 0; y < Math.min(n, r); y++) { acc += prof[y]; cnt++; }
  for (let y = 0; y < n; y++) {
    if (y + r < n) { acc += prof[y + r]; cnt++; }
    if (y - r - 1 >= 0) { acc -= prof[y - r - 1]; cnt--; }
    sm[y] = acc / cnt;
  }
  let max = 0;
  for (let y = 0; y < n; y++) if (sm[y] > max) max = sm[y];
  const thr = Math.max(max * 0.25, (xb - xa) * 0.03);
  const peaks = [];
  const minDist = pitch * 0.6;
  for (let y = 1; y < n - 1; y++) {
    if (sm[y] < thr || sm[y] < sm[y - 1] || sm[y] < sm[y + 1]) continue;
    const last = peaks[peaks.length - 1];
    if (last && y + ya - last.y < minDist) { if (sm[y] > last.v) { last.y = y + ya; last.v = sm[y]; } continue; }
    peaks.push({ y: y + ya, v: sm[y] });
  }
  return peaks;
}

// ---------- Globales Modell (robust auch für kleine Textblöcke) ----------
// Zeilenstücke auf der ganzen Seite verfolgen; Rückgabe: Punkte je Zeile.
export function traceSegments({ gray, width: w, height: h }, pitchHint = 0) {
  const r = { left: 0, top: 0, width: w, height: h };
  const pitch = pitchHint || pitchOf(gray, w, Math.floor(w * 0.3), Math.ceil(w * 0.7), 0, h) || pitchOf(gray, w, Math.floor(w * 0.55), Math.ceil(w * 0.9), 0, h);
  if (!pitch) return null;
  const S = Math.max(6, Math.floor(w / Math.max(16, Math.round(pitch * 2))));
  const step = w / S;
  const xs = [], peaks = [];
  for (let i = 0; i < S; i++) {
    const xa = Math.round(i * step), xb = Math.round((i + 1) * step);
    xs.push((xa + xb) / 2);
    peaks.push(slicePeaks(gray, w, xa, xb, 0, h, pitch));
  }
  const used = peaks.map(() => new Set());
  const segs = [];
  // Starten in jeder Spalte (die mittleren zuerst), so entstehen auch kurze Stücke
  const order = [...Array(S).keys()].sort((a, b) => Math.abs(a - S / 2) - Math.abs(b - S / 2));
  for (const col of order) {
    peaks[col].forEach((p0, j0) => {
      if (used[col].has(j0)) return;
      const pts = [[col, p0.y]];
      used[col].add(j0);
      for (const dir of [-1, 1]) {
        let last = p0.y, lastCol = col, slope = 0, miss = 0;
        for (let c = col + dir; c >= 0 && c < S; c += dir) {
          const pred = last + slope * (c - lastCol);
          let bi = -1, bd = pitch * 0.28;
          peaks[c].forEach((p, j) => { const d = Math.abs(p.y - pred); if (d < bd && !used[c].has(j)) { bd = d; bi = j; } });
          if (bi < 0) { if (++miss > 1) break; continue; }
          miss = 0;
          const y = peaks[c][bi].y;
          used[c].add(bi);
          slope = slope * 0.5 + ((y - last) / (c - lastCol)) * 0.5;
          pts.push([c, y]); last = y; lastCol = c;
        }
      }
      if (pts.length >= 3) segs.push(pts.map(([c, y]) => [xs[c], y]));
    });
  }
  return { segs, pitch, w, h };
}

function basis(u, v, deg) {
  const b = [];
  let p = 1;
  for (let k = 1; k <= deg; k++) { p *= u; b.push(p, p * v); }
  return b;
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[piv][i])) piv = k;
    [M[i], M[piv]] = [M[piv], M[i]];
    const d = M[i][i];
    if (Math.abs(d) < 1e-12) return null;
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const f = M[k][i] / d;
      for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// Verschiebungsfeld d(x,y) = Σ c_k·basis_k anpassen (je Zeile eigener Versatz)
export function fitField(tr, deg = 4) {
  const { segs, w, h, pitch } = tr;
  if (segs.length < 4) return null;
  const U = (x) => (x - w / 2) / (w / 2), V = (y) => (y - h / 2) / (h / 2);
  let active = segs.map((s) => s.map(() => true));
  let coef = null;
  for (let iter = 0; iter < 3; iter++) {
    const nb = deg * 2;
    const A = Array.from({ length: nb }, () => new Float64Array(nb)), B = new Float64Array(nb);
    let rows = 0;
    segs.forEach((s, si) => {
      const pts = s.filter((_, i) => active[si][i]);
      if (pts.length < 3) return;
      const bs = pts.map(([x, y]) => basis(U(x), V(y), deg));
      const mb = new Float64Array(nb);
      let my = 0;
      bs.forEach((b, i) => { for (let k = 0; k < nb; k++) mb[k] += b[k] / pts.length; my += pts[i][1] / pts.length; });
      // Gewicht: längere Zeilen zählen mehr (aber begrenzt)
      bs.forEach((b, i) => {
        const r = b.map((v, k) => v - mb[k]);
        const t = pts[i][1] - my;
        for (let a = 0; a < nb; a++) { B[a] += r[a] * t; for (let c = 0; c < nb; c++) A[a][c] += r[a] * r[c]; }
        rows++;
      });
    });
    if (rows < nb * 3) return null;
    for (let a = 0; a < nb; a++) A[a][a] += 1e-3 * rows; // leichte Regularisierung
    coef = solve(A.map((r) => Array.from(r)), Array.from(B));
    if (!coef) return null;
    // Ausreißer entfernen
    active = segs.map((s) => {
      const res = s.map(([x, y]) => y - basis(U(x), V(y), deg).reduce((acc, b, k) => acc + b * coef[k], 0));
      const m = res.reduce((a, b) => a + b, 0) / res.length;
      return res.map((r) => Math.abs(r - m) < pitch * 0.2);
    });
  }
  return { coef, deg, w, h, at: (x, y) => basis(U(x), V(y), deg).reduce((acc, b, k) => acc + b * coef[k], 0) };
}

// Feld auf ganze Bilder anwenden: out(x,y) = in(x, y + d(x,y))
export function applyField(imgs, field) {
  const { w, h } = field;
  const srcs = imgs.map((im) => im.gray.slice());
  // d auf grobem Raster vorausberechnen, dann bilinear
  const G = 16;
  const gw = Math.ceil(w / G) + 1, gh = Math.ceil(h / G) + 1;
  const grid = new Float64Array(gw * gh);
  let maxShift = 0;
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const d = field.at(i * G, j * G);
    grid[j * gw + i] = d;
    if (Math.abs(d) > maxShift) maxShift = Math.abs(d);
  }
  for (let y = 0; y < h; y++) {
    const gy = y / G, j = Math.min(gh - 2, Math.floor(gy)), fy = gy - j;
    for (let x = 0; x < w; x++) {
      const gx = x / G, i = Math.min(gw - 2, Math.floor(gx)), fx = gx - i;
      const d = (grid[j * gw + i] * (1 - fx) + grid[j * gw + i + 1] * fx) * (1 - fy) + (grid[(j + 1) * gw + i] * (1 - fx) + grid[(j + 1) * gw + i + 1] * fx) * fy;
      const sy = y + d, y0 = Math.floor(sy), f = sy - y0;
      for (let n = 0; n < imgs.length; n++) {
        const src = srcs[n];
        imgs[n].gray[y * w + x] = y0 >= 0 && y0 + 1 < h ? src[y0 * w + x] * (1 - f) + src[(y0 + 1) * w + x] * f : 255;
      }
    }
  }
  return maxShift;
}
