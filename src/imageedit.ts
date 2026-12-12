/**
 * Editor de imágenes en pantalla completa:
 *  - 'crop': recorte libre por polígono (tocar para agregar vértices o arrastrar para dibujar a mano alzada).
 *  - 'rect': recorte rectangular (para quitar márgenes): se arrastran las esquinas o los lados.
 *  - 'perspective': enderezar marcando las 4 esquinas de una hoja (homografía → rectángulo).
 * No modifica el asset original: genera uno nuevo y devuelve su geometría.
 */
import { getAsset, putAsset } from './db';
import { canvasToBlob } from './importers';
import type { ImageItem } from './types';

type P = { x: number; y: number };
export type EditMode = 'crop' | 'rect' | 'perspective';

/** Resultado: nuevo asset y geometría del ImageItem en coordenadas del lienzo. */
export type EditResult = Pick<ImageItem, 'asset' | 'x' | 'y' | 'w' | 'h'>;

/** Tamaño máximo de la imagen enderezada (px por lado). */
const MAX_SIDE = 4096;
const HANDLE_R = 16; // radio de captura de un vértice, px de pantalla

export async function editImage(item: ImageItem, mode: EditMode): Promise<EditResult | null> {
  const a = await getAsset(item.asset);
  if (!a) throw new Error('la imagen todavía no está en este dispositivo');
  const bmp = await createImageBitmap(a.blob, { imageOrientation: 'from-image' });
  try {
    const pts = await pickPoints(bmp, mode);
    if (!pts) return null;
    const k = item.w / bmp.width; // unidades del lienzo por px de la imagen
    if (mode === 'crop' || mode === 'rect') {
      const { canvas, x0, y0 } = cropPolygon(bmp, pts);
      const asset = await putAsset(await canvasToBlob(canvas));
      // El recorte queda en el mismo lugar: se desplaza el origen, teniendo en cuenta la rotación.
      const r = (item.rotation * Math.PI) / 180;
      const dx = x0 * k;
      const dy = y0 * k;
      return {
        asset,
        x: item.x + dx * Math.cos(r) - dy * Math.sin(r),
        y: item.y + dx * Math.sin(r) + dy * Math.cos(r),
        w: canvas.width * k,
        h: canvas.height * k,
      };
    }
    const canvas = warpPerspective(bmp, orderCorners(pts));
    const asset = await putAsset(await canvasToBlob(canvas));
    return { asset, x: item.x, y: item.y, w: canvas.width * k, h: canvas.height * k };
  } finally {
    bmp.close();
  }
}

// ---------- Interfaz para marcar puntos ----------

function pickPoints(bmp: ImageBitmap, mode: EditMode): Promise<P[] | null> {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'ie-modal';
    const bar = document.createElement('div');
    bar.className = 'ie-bar';
    const hint = document.createElement('span');
    hint.textContent =
      mode === 'crop'
        ? 'Tocá para agregar vértices o arrastrá para recortar a mano alzada. Arrastrá un vértice para moverlo.'
        : mode === 'rect'
          ? 'Arrastrá las esquinas o los lados para quitar los márgenes, o dibujá un rectángulo nuevo.'
          : 'Arrastrá las 4 esquinas hasta las puntas de la hoja.';
    const btn = (label: string, cls = '') => {
      const b = document.createElement('button');
      b.textContent = label;
      if (cls) b.className = cls;
      return b;
    };
    const bUndo = btn('↶ Quitar punto');
    const bReset = btn('Reiniciar');
    const bCancel = btn('Cancelar');
    const bOk = btn(mode === 'perspective' ? 'Enderezar' : 'Recortar', 'primary');
    bar.append(hint, ...(mode === 'crop' ? [bUndo] : []), bReset, bCancel, bOk);
    const cv = document.createElement('canvas');
    modal.append(bar, cv);
    document.body.append(modal);
    const ctx = cv.getContext('2d')!;

    const initial = (): P[] => {
      if (mode === 'crop') return [];
      if (mode === 'rect') return rectPts(0, 0, bmp.width, bmp.height);
      const mx = bmp.width * 0.05;
      const my = bmp.height * 0.05;
      return [
        { x: mx, y: my }, { x: bmp.width - mx, y: my },
        { x: bmp.width - mx, y: bmp.height - my }, { x: mx, y: bmp.height - my },
      ];
    };
    let pts = initial();
    // Transformación imagen → pantalla (px CSS)
    let s = 1;
    let ox = 0;
    let oy = 0;
    const toScr = (p: P): P => ({ x: ox + p.x * s, y: oy + p.y * s });
    const toImg = (p: P): P => ({
      x: Math.max(0, Math.min(bmp.width, (p.x - ox) / s)),
      y: Math.max(0, Math.min(bmp.height, (p.y - oy) / s)),
    });

    const layout = () => {
      const r = cv.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(r.width * dpr);
      cv.height = Math.round(r.height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const m = 24;
      s = Math.min((r.width - 2 * m) / bmp.width, (r.height - 2 * m) / bmp.height);
      ox = (r.width - bmp.width * s) / 2;
      oy = (r.height - bmp.height * s) / 2;
      draw();
    };

    const draw = () => {
      const r = cv.getBoundingClientRect();
      ctx.clearRect(0, 0, r.width, r.height);
      ctx.drawImage(bmp, ox, oy, bmp.width * s, bmp.height * s);
      if (!pts.length) return;
      const sp = pts.map(toScr);
      // Oscurecer lo que queda afuera
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, r.width, r.height);
      ctx.moveTo(sp[0].x, sp[0].y);
      for (const p of sp.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      if (sp.length >= 3) ctx.fill('evenodd');
      ctx.restore();
      ctx.beginPath();
      ctx.moveTo(sp[0].x, sp[0].y);
      for (const p of sp.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.closePath();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#2b6fd6';
      ctx.stroke();
      // Vértices (en mano alzada hay muchos: solo se marcan si son pocos)
      if (sp.length <= 40) {
        for (const p of sp) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, mode === 'crop' ? 6 : 10, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255,255,255,0.9)';
          ctx.fill();
          ctx.stroke();
        }
      }
      // Rectangular: manijas en el medio de cada lado.
      if (mode === 'rect') {
        for (let i = 0; i < 4; i++) {
          const a = sp[i], b = sp[(i + 1) % 4];
          ctx.beginPath();
          ctx.rect((a.x + b.x) / 2 - 7, (a.y + b.y) / 2 - 7, 14, 14);
          ctx.fillStyle = 'rgba(255,255,255,0.9)';
          ctx.fill();
          ctx.stroke();
        }
      }
    };

    let drag: { pid: number; idx: number } | null = null;
    // Rectangular: qué bordes mueve el arrastre (x0/x1/y0/y1), o un rectángulo nuevo desde `from`.
    let rdrag: { pid: number; ex: 'x0' | 'x1' | null; ey: 'y0' | 'y1' | null; from?: P; prev: P[] } | null = null;
    let lasso: { pid: number; last: P; moved: boolean; start: P } | null = null;
    const local = (e: PointerEvent): P => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    cv.addEventListener('pointerdown', (e) => {
      if (drag || lasso || rdrag) return;
      const p = local(e);
      cv.setPointerCapture(e.pointerId);
      if (mode === 'rect') {
        const a = toScr(pts[0]), c = toScr(pts[2]);
        const inY = p.y > a.y - HANDLE_R && p.y < c.y + HANDLE_R;
        const inX = p.x > a.x - HANDLE_R && p.x < c.x + HANDLE_R;
        const ex = !inY ? null : Math.abs(p.x - a.x) <= HANDLE_R ? 'x0' : Math.abs(p.x - c.x) <= HANDLE_R ? 'x1' : null;
        const ey = !inX ? null : Math.abs(p.y - a.y) <= HANDLE_R ? 'y0' : Math.abs(p.y - c.y) <= HANDLE_R ? 'y1' : null;
        rdrag = ex || ey ? { pid: e.pointerId, ex, ey, prev: pts } : { pid: e.pointerId, ex: null, ey: null, from: toImg(p), prev: pts };
        return;
      }
      let best = -1;
      let bd = HANDLE_R;
      pts.forEach((q, i) => {
        const d = Math.hypot(toScr(q).x - p.x, toScr(q).y - p.y);
        if (d <= bd) {
          bd = d;
          best = i;
        }
      });
      if (best >= 0) drag = { pid: e.pointerId, idx: best };
      else if (mode === 'crop') lasso = { pid: e.pointerId, last: p, moved: false, start: p };
    });
    cv.addEventListener('pointermove', (e) => {
      const p = local(e);
      if (rdrag?.pid === e.pointerId) {
        const q = toImg(p);
        let x0 = pts[0].x, y0 = pts[0].y, x1 = pts[2].x, y1 = pts[2].y;
        if (rdrag.from) {
          x0 = rdrag.from.x; y0 = rdrag.from.y; x1 = q.x; y1 = q.y;
        } else {
          if (rdrag.ex === 'x0') x0 = q.x;
          if (rdrag.ex === 'x1') x1 = q.x;
          if (rdrag.ey === 'y0') y0 = q.y;
          if (rdrag.ey === 'y1') y1 = q.y;
          // Si un borde cruza al opuesto, pasa a ser el otro.
          if (x0 > x1 && rdrag.ex) rdrag.ex = rdrag.ex === 'x0' ? 'x1' : 'x0';
          if (y0 > y1 && rdrag.ey) rdrag.ey = rdrag.ey === 'y0' ? 'y1' : 'y0';
        }
        // Bordes en píxeles enteros para que el recorte no deje un borde semitransparente.
        const R = Math.round;
        pts = rectPts(R(Math.min(x0, x1)), R(Math.min(y0, y1)), R(Math.max(x0, x1)), R(Math.max(y0, y1)));
        draw();
      } else if (drag?.pid === e.pointerId) {
        pts[drag.idx] = toImg(p);
        draw();
      } else if (lasso?.pid === e.pointerId) {
        if (!lasso.moved && Math.hypot(p.x - lasso.start.x, p.y - lasso.start.y) > 8) {
          lasso.moved = true;
          pts = [toImg(lasso.start)];
        }
        if (lasso.moved && Math.hypot(p.x - lasso.last.x, p.y - lasso.last.y) > 4) {
          pts.push(toImg(p));
          lasso.last = p;
          draw();
        }
      }
    });
    const up = (e: PointerEvent) => {
      if (rdrag?.pid === e.pointerId) {
        // Un toque sin arrastre o un rectángulo diminuto vuelve al rectángulo anterior.
        if (pts[2].x - pts[0].x < 2 || pts[2].y - pts[0].y < 2) pts = rdrag.prev;
        rdrag = null;
        draw();
      }
      if (drag?.pid === e.pointerId) drag = null;
      if (lasso?.pid === e.pointerId) {
        if (!lasso.moved) pts.push(toImg(lasso.start)); // toque: agrega un vértice
        lasso = null;
        draw();
      }
    };
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);

    const ro = new ResizeObserver(layout);
    ro.observe(cv);
    const close = (v: P[] | null) => {
      ro.disconnect();
      document.removeEventListener('keydown', onKey, true);
      modal.remove();
      resolve(v);
    };
    const finish = () => {
      if (pts.length < 3) return void (hint.textContent = 'Marcá al menos 3 puntos.');
      close(pts);
    };
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') close(null);
      else if (e.key === 'Enter') finish();
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && mode === 'crop') {
        pts.pop();
        draw();
      }
    };
    document.addEventListener('keydown', onKey, true);
    bUndo.onclick = () => {
      pts.pop();
      draw();
    };
    bReset.onclick = () => {
      pts = initial();
      draw();
    };
    bCancel.onclick = () => close(null);
    bOk.onclick = finish;
  });
}

// ---------- Recorte por polígono ----------

/** Esquinas de un rectángulo alineado con la imagen: [sup-izq, sup-der, inf-der, inf-izq]. */
function rectPts(x0: number, y0: number, x1: number, y1: number): P[] {
  return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
}

function cropPolygon(bmp: ImageBitmap, pts: P[]) {
  const x0 = Math.floor(Math.max(0, Math.min(...pts.map((p) => p.x))));
  const y0 = Math.floor(Math.max(0, Math.min(...pts.map((p) => p.y))));
  const x1 = Math.ceil(Math.min(bmp.width, Math.max(...pts.map((p) => p.x))));
  const y1 = Math.ceil(Math.min(bmp.height, Math.max(...pts.map((p) => p.y))));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, x1 - x0);
  canvas.height = Math.max(1, y1 - y0);
  const ctx = canvas.getContext('2d')!;
  ctx.beginPath();
  ctx.moveTo(pts[0].x - x0, pts[0].y - y0);
  for (const p of pts.slice(1)) ctx.lineTo(p.x - x0, p.y - y0);
  ctx.closePath();
  ctx.clip();
  ctx.drawImage(bmp, -x0, -y0);
  return { canvas, x0, y0 };
}

// ---------- Corrección de perspectiva ----------

/** Ordena 4 puntos como [sup-izq, sup-der, inf-der, inf-izq]. */
export function orderCorners(pts: P[]): P[] {
  const c = { x: pts.reduce((a, p) => a + p.x, 0) / 4, y: pts.reduce((a, p) => a + p.y, 0) / 4 };
  const byAngle = [...pts].sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x));
  // atan2 con y hacia abajo: orden horario en pantalla. Empezar por el de menor x+y (sup-izq).
  let i0 = 0;
  byAngle.forEach((p, i) => p.x + p.y < byAngle[i0].x + byAngle[i0].y && (i0 = i));
  return [0, 1, 2, 3].map((k) => byAngle[(i0 + k) % 4]);
}

/**
 * Homografía H (3×3, h33 = 1) tal que src ≅ H·dst, a partir de 4 pares de puntos.
 * Para cada par: x = (h1 u + h2 v + h3) / (h7 u + h8 v + 1), y = (h4 u + h5 v + h6) / (h7 u + h8 v + 1).
 */
export function homography(dst: P[], src: P[]): number[] {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x: u, y: v } = dst[i];
    const { x, y } = src[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }
  // Eliminación de Gauss con pivoteo parcial (sistema 8×8 aumentado)
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    if (Math.abs(A[c][c]) < 1e-12) throw new Error('las esquinas no forman un cuadrilátero válido');
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  return [...A.map((row, i) => row[8] / row[i]), 1];
}

function warpPerspective(bmp: ImageBitmap, q: P[]): HTMLCanvasElement {
  const d = (a: P, b: P) => Math.hypot(b.x - a.x, b.y - a.y);
  let W = Math.max(d(q[0], q[1]), d(q[3], q[2]));
  let H = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  const f = Math.min(1, MAX_SIDE / Math.max(W, H));
  W = Math.max(1, Math.round(W * f));
  H = Math.max(1, Math.round(H * f));

  const srcC = document.createElement('canvas');
  srcC.width = bmp.width;
  srcC.height = bmp.height;
  const sctx = srcC.getContext('2d', { willReadFrequently: true })!;
  sctx.drawImage(bmp, 0, 0);
  const src = sctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const sw = bmp.width;
  const sh = bmp.height;

  const h = homography([{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }], q);
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  const octx = out.getContext('2d')!;
  const img = octx.createImageData(W, H);
  const o = img.data;
  // Mapeo inverso: para cada píxel destino se busca su posición en la foto y se interpola bilinealmente.
  for (let v = 0; v < H; v++) {
    const vc = v + 0.5;
    for (let u = 0; u < W; u++) {
      const uc = u + 0.5;
      const z = h[6] * uc + h[7] * vc + 1;
      const x = (h[0] * uc + h[1] * vc + h[2]) / z - 0.5;
      const y = (h[3] * uc + h[4] * vc + h[5]) / z - 0.5;
      const xi = Math.max(0, Math.min(sw - 1, Math.floor(x)));
      const yi = Math.max(0, Math.min(sh - 1, Math.floor(y)));
      const x2 = Math.min(sw - 1, xi + 1);
      const y2 = Math.min(sh - 1, yi + 1);
      const fx = Math.max(0, Math.min(1, x - xi));
      const fy = Math.max(0, Math.min(1, y - yi));
      const i00 = (yi * sw + xi) * 4;
      const i10 = (yi * sw + x2) * 4;
      const i01 = (y2 * sw + xi) * 4;
      const i11 = (y2 * sw + x2) * 4;
      const oi = (v * W + u) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const top = src[i00 + ch] + (src[i10 + ch] - src[i00 + ch]) * fx;
        const bot = src[i01 + ch] + (src[i11 + ch] - src[i01 + ch]) * fx;
        o[oi + ch] = top + (bot - top) * fy;
      }
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

// ---------- Portapapeles ----------

/** Convierte un asset a PNG (el formato que acepta el portapapeles del sistema). */
export async function assetToPng(asset: string): Promise<Blob> {
  const a = await getAsset(asset);
  if (!a) throw new Error('la imagen todavía no está en este dispositivo');
  if (a.blob.type === 'image/png') return a.blob;
  const bmp = await createImageBitmap(a.blob, { imageOrientation: 'from-image' });
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext('2d')!.drawImage(bmp, 0, 0);
  bmp.close();
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob falló'))), 'image/png'));
}
