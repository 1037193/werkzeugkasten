import * as dewarp from './dewarp.js';
import {
  canvasToBlob, detectCorners, detectSpread, encodeBinaryPng, grayToCanvas, newCanvas,
  preparePage, releaseCanvas, sharpness, SHARPNESS_MIN, toGray, warpPage,
} from './image.js';

const fallback = [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]];
const distance = ([x, y], [a, b]) => Math.hypot(x - a, y - b);

export function validQuad(q, { areaMin = 0.12, areaMax = 0.97 } = {}) {
  if (q.length !== 4 || q.some((p) => p.length !== 2 || p.some((n) => !Number.isFinite(n) || n < 0 || n > 1))) return false;
  let area = 0;
  let min = Infinity;
  let max = 0;
  for (let i = 0; i < 4; i++) {
    const [x, y] = q[i], [a, b] = q[(i + 1) % 4], [c, d] = q[(i + 2) % 4];
    const len = distance(q[i], q[(i + 1) % 4]);
    const next = distance(q[(i + 1) % 4], q[(i + 2) % 4]);
    // Eckreihenfolge, Konvexität und sehr spitze/stumpfe Winkel.
    if (len < 0.06 || next < 0.06 || ((a - x) * (d - b) - (b - y) * (c - a)) < 0.2 * len * next) return false;
    min = Math.min(min, len);
    max = Math.max(max, len);
    area += x * b - y * a;
  }
  return area / 2 >= areaMin && area / 2 <= areaMax && max / min < 5;
}

export function inspectContour(canvas, spread) {
  const quads = spread ? detectSpread(canvas) : [detectCorners(canvas)];
  if (quads.some((q) => !validQuad(q, { areaMin: spread ? 0.07 : 0.12, areaMax: spread ? 0.63 : 0.97 }))) return { quads: [], reliable: false };
  if (!spread && quads[0].every((p, i) => distance(p, fallback[i]) < 0.0001)) return { quads: [], reliable: false };
  const small = newCanvas();
  const scale = 400 / Math.max(canvas.width, canvas.height);
  small.width = Math.max(16, Math.round(canvas.width * scale));
  small.height = Math.max(16, Math.round(canvas.height * scale));
  small.getContext('2d').drawImage(canvas, 0, 0, small.width, small.height);
  const width = small.width, height = small.height;
  const gray = toGray(small);
  releaseCanvas(small);
  const pixel = (x, y) => gray[Math.min(height - 1, Math.max(0, Math.round(y))) * width + Math.min(width - 1, Math.max(0, Math.round(x)))];
  function edgeSupport(q, side) {
    const [x0, y0] = q[side], [x1, y1] = q[(side + 1) % 4];
    const dx = (x1 - x0) * width, dy = (y1 - y0) * height, length = Math.hypot(dx, dy);
    const nx = -dy / length, ny = dx / length;
    let hits = 0;
    for (const t of [0.14, 0.25, 0.37, 0.5, 0.63, 0.75, 0.86]) {
      const x = x0 * width + t * dx, y = y0 * height + t * dy;
      let best = 0;
      for (let k = -5; k <= 5; k += 2) {
        const inside = pixel(x + (k + 3) * nx, y + (k + 3) * ny);
        const outside = pixel(x + (k - 3) * nx, y + (k - 3) * ny);
        best = Math.max(best, inside - outside);
      }
      if (best >= 15) hits++;
    }
    return hits;
  }
  const clipped = quads.some((q) => q.some(([x, y]) => Math.min(x, y, 1 - x, 1 - y) < 0.008));
  const separated = !spread || (Math.abs(quads[0][1][0] - quads[1][0][0]) < 0.13 &&
    Math.abs(quads[0][2][0] - quads[1][3][0]) < 0.13);
  const reliable = !clipped && separated && quads.every((q, idx) =>
    [0, 1, 2, 3].filter((side) => !spread || side !== (idx === 0 ? 1 : 3))
      .every((side) => edgeSupport(q, side) >= 3));
  return { quads, reliable };
}

export function contourMotion(a, b) {
  if (!a || a.length !== b.length) return Infinity;
  return Math.max(...a.flatMap((q, j) => q.map((p, i) => distance(p, b[j][i]))));
}

export async function scanPhoto(photo, options, source = null) {
  const canvas = newCanvas();
  let bitmap;
  try {
    bitmap = source ? null : await createImageBitmap(photo);
    const input = source || bitmap;
    const k = Math.min(1, 3200 / Math.max(input.width, input.height));
    canvas.width = Math.round(input.width * k);
    canvas.height = Math.round(input.height * k);
    canvas.getContext('2d').drawImage(input, 0, 0, canvas.width, canvas.height);
    if (options.preview) return inspectContour(canvas, options.spread);
    const found = options.quads ? null : inspectContour(canvas, options.spread);
    if (found && !found.reliable) return { review: 'edges' };
    const quads = options.quads || found.quads;
    const pages = [];
    for (const q of quads) {
      const warped = warpPage(canvas, q);
      if (!options.allowBlur && sharpness(warped) < SHARPNESS_MIN) return { review: 'blur' };
      const { bin, regions } = preparePage(warped, 1, {
        dewarp, adaptive: options.quality === 'quality', profile: options.profile,
      });
      const image = await encodeBinaryPng(bin).catch(async () => {
        const rendered = grayToCanvas(bin);
        try { return await canvasToBlob(rendered); } finally { releaseCanvas(rendered); }
      });
      pages.push({ ocrQuality: options.quality, label: '', text: '', status: 'queued', image, regions, imgPacked: true,
        ...(options.betterOf ? { betterOf: options.betterOf } : {}),
        ...(options.keepOriginal && photo ? { original: photo, scanQuad: q } : {}),
      });
    }
    return { pages };
  } finally {
    bitmap?.close?.();
    releaseCanvas(canvas);
  }
}
