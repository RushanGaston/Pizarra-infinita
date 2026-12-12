import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { putAsset } from './db';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface Imported {
  asset: string;
  w: number;
  h: number;
}

/** Resolución de rasterizado de PDFs: 2 px por punto PDF (≈144 ppp). */
const PDF_RENDER_SCALE = 2;
/** Ancho máximo inicial de una foto en unidades del lienzo. */
const PHOTO_MAX_W = 800;

export async function canvasToBlob(c: HTMLCanvasElement): Promise<Blob> {
  const webp = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/webp', 0.9));
  if (webp && webp.type === 'image/webp') return webp;
  return new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob falló'))), 'image/png'));
}

/** Convierte cada página del PDF en una imagen. El tamaño en el lienzo es el de la página en puntos (A4 = 595×842). */
export async function importPdf(file: File, onProgress?: (i: number, n: number) => void): Promise<Imported[]> {
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const doc = await task.promise;
  const out: Imported[] = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      onProgress?.(i, doc.numPages);
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: PDF_RENDER_SCALE });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
      out.push({ asset: await putAsset(await canvasToBlob(canvas)), w: base.width, h: base.height });
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  return out;
}

export async function importImage(file: File): Promise<Imported> {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const k = Math.min(1, PHOTO_MAX_W / bmp.width);
  const res = { w: bmp.width * k, h: bmp.height * k };
  bmp.close();
  return { asset: await putAsset(file), ...res };
}
