import type { Stroke } from './types';

export interface Pt {
  x: number;
  y: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Punto dentro de polígono (regla par-impar). poly: [x0, y0, x1, y1, ...] */
export function inPolygon(x: number, y: number, poly: number[]) {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const bboxCache = new WeakMap<Stroke, Box & { size: number }>();

/** Caja del trazo en coordenadas del mundo (incluye el grosor). */
export function strokeBox(s: Stroke): Box {
  let b = bboxCache.get(s);
  if (!b || b.size !== s.size) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const p = s.points;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
    const h = s.size / 2;
    b = { x: x0 - h, y: y0 - h, width: x1 - x0 + 2 * h, height: y1 - y0 + 2 * h, size: s.size };
    bboxCache.set(s, b);
  }
  return { x: b.x + s.x, y: b.y + s.y, width: b.width, height: b.height };
}

/**
 * Borrado parcial: quita del trazo la parte cubierta por la cápsula de radio r
 * alrededor del segmento a–b (recorrido del borrador, en coordenadas del mundo).
 * Devuelve null si el trazo no se toca, o la lista de pedazos que quedan (puede ser vacía).
 */
export function cutStroke(s: Stroke, a: Pt, b: Pt, r: number, newId: () => string): Stroke[] | null {
  const tol = r + s.size / 2;
  const bx = strokeBox(s);
  if (
    Math.max(a.x, b.x) < bx.x - r || Math.min(a.x, b.x) > bx.x + bx.width + r ||
    Math.max(a.y, b.y) < bx.y - r || Math.min(a.y, b.y) > bx.y + bx.height + r
  ) return null;

  // Coordenadas locales del trazo.
  const ax = a.x - s.x, ay = a.y - s.y, bx2 = b.x - s.x, by = b.y - s.y;
  const step = Math.max(0.5, r / 3);
  const p = s.points;
  // Se densifican los segmentos largos para que el corte quede donde pasa el borrador.
  const dense: number[] = [];
  for (let i = 0; i < p.length; i += 3) {
    if (i > 0) {
      const dx = p[i] - p[i - 3], dy = p[i + 1] - p[i - 2];
      const n = Math.floor(Math.hypot(dx, dy) / step);
      for (let k = 1; k < n; k++) {
        const t = k / n;
        dense.push(p[i - 3] + dx * t, p[i - 2] + dy * t, p[i - 1] + (p[i + 2] - p[i - 1]) * t);
      }
    }
    dense.push(p[i], p[i + 1], p[i + 2]);
  }

  const runs: number[][] = [];
  let cur: number[] = [];
  let hit = false;
  for (let i = 0; i < dense.length; i += 3) {
    if (distToSeg(dense[i], dense[i + 1], ax, ay, bx2, by) <= tol) {
      hit = true;
      if (cur.length) runs.push(cur);
      cur = [];
    } else cur.push(dense[i], dense[i + 1], dense[i + 2]);
  }
  if (!hit) return null;
  if (cur.length) runs.push(cur);

  const out: Stroke[] = [];
  for (const run of runs) {
    if (run.length < 6) continue; // un solo punto suelto: se descarta
    // Un trazo recto (regla) se guarda solo con sus extremos.
    const pts = s.straight ? [...run.slice(0, 3), ...run.slice(-3)] : run;
    out.push({ ...s, id: newId(), points: pts });
  }
  return out;
}
