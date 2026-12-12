import './style.css';
import { registerSW } from 'virtual:pwa-register';
import { BoardView, type Tool } from './board';
import { getAsset, getBoard, kvGet, listBoards, putBoard } from './db';
import { sync } from './drive';
import { assetToPng, editImage, type EditMode } from './imageedit';
import { importImage, importPdf, type Imported } from './importers';
import type { Board } from './types';
import { initToolbar, placeNearToolbar } from './toolbar';
import { debounce, uid } from './util';

registerSW({ immediate: true });
// Pide al navegador que no borre los datos locales si falta espacio.
navigator.storage?.persist?.();

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const COLORS = ['#1a1a1a', '#d62b2b', '#2b6fd6', '#1f9d55'];
const HL_COLORS = ['#ffe600', '#7cf06b', '#ff7ac8', '#6ed3ff'];

// ---------- Avisos ----------
let toastTimer: number | undefined;
function toast(msg: string, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms > 0) toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

// ---------- Imágenes ----------
const imgCache = new Map<string, Promise<HTMLImageElement | null>>();
function loadImage(asset: string) {
  let p = imgCache.get(asset);
  if (!p) {
    p = getAsset(asset).then((a) => {
      if (!a) return null; // todavía no sincronizado en este dispositivo
      return new Promise<HTMLImageElement | null>((res) => {
        const img = new Image();
        img.onload = () => res(img);
        img.onerror = () => res(null);
        img.src = URL.createObjectURL(a.blob);
      });
    });
    p.then((v) => v || imgCache.delete(asset));
    imgCache.set(asset, p);
  }
  return p;
}

// ---------- Pizarra ----------
const view = new BoardView($<HTMLDivElement>('#stage'), loadImage);
const save = debounce((b: Board) => putBoard(b), 400);
view.onChange = (b) => save(b);
const saveView = debounce(() => view.board && save(view.board), 800);
const stageEl = $('#stage');
view.onViewChange = (v) => {
  // La grilla de puntos de fondo acompaña el paneo y el zoom.
  const g = 24 * v.scale;
  stageEl.style.backgroundSize = `${g}px ${g}px`;
  stageEl.style.backgroundPosition = `${v.x}px ${v.y}px`;
  saveView();
};
document.addEventListener('visibilitychange', () => document.hidden && view.board && save.flush(view.board));

async function newBoard(name: string): Promise<Board> {
  const b: Board = { id: uid(), name, updatedAt: Date.now(), items: [] };
  await putBoard(b);
  return b;
}

async function openBoard(id: string) {
  if (view.board) save.flush(view.board);
  const b = await getBoard(id);
  if (!b || b.deleted) return;
  view.load(b);
  localStorage.setItem('lastBoard', id);
  $('#board-name').textContent = b.name;
  renderList();
}

async function renderList() {
  const ul = $('#board-list');
  const boards = (await listBoards()).sort((a, b) => a.name.localeCompare(b.name, 'es', { numeric: true }));
  ul.replaceChildren(
    ...boards.map((b) => {
      const li = document.createElement('li');
      li.className = b.id === view.board?.id ? 'current' : '';
      const name = document.createElement('span');
      name.textContent = b.name;
      const ren = document.createElement('button');
      ren.textContent = '✎';
      ren.title = 'Renombrar';
      const del = document.createElement('button');
      del.textContent = '🗑';
      del.title = 'Eliminar';
      li.append(name, ren, del);
      li.onclick = () => openBoard(b.id).then(() => ($('#drawer').hidden = true));
      ren.onclick = async (e) => {
        e.stopPropagation();
        const n = prompt('Nombre de la pizarra', b.name)?.trim();
        if (!n) return;
        const cur = b.id === view.board.id ? view.board : (await getBoard(b.id))!;
        cur.name = n;
        cur.updatedAt = Date.now();
        await putBoard(cur);
        if (cur === view.board) $('#board-name').textContent = n;
        renderList();
      };
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`¿Eliminar "${b.name}"? No se puede deshacer.`)) return;
        // Se marca como eliminada (en vez de borrarla) para que la eliminación se sincronice.
        await putBoard({ id: b.id, name: b.name, updatedAt: Date.now(), deleted: true, items: [] });
        if (b.id === view.board.id) {
          const rest = await listBoards();
          await openBoard((rest[0] ?? (await newBoard('Pizarra 1'))).id);
        }
        renderList();
      };
      return li;
    }),
  );
  const last = await kvGet<number>('lastSync');
  $('#last-sync').textContent = last ? `Última sincronización: ${new Date(last).toLocaleString('es-AR')}` : 'Nunca sincronizado';
}

// ---------- Barra de herramientas ----------
initToolbar();

// Color y grosor propios del lápiz y del resaltador.
const styles = {
  pen: { color: COLORS[0], size: 4 },
  highlighter: { color: HL_COLORS[0], size: 18 },
};
const styleKey = () => (view.tool === 'highlighter' ? 'highlighter' : 'pen');

const colorsEl = $('#colors');
const sizeEl = $<HTMLInputElement>('#size');
const picker = document.createElement('input');
picker.type = 'color';
picker.title = 'Otro color';

/** Muestra la paleta y el grosor que corresponden: los de la herramienta, o los de los trazos seleccionados. */
function refreshStyleUI() {
  const sel = view.selectedStrokes;
  const hl = view.tool === 'highlighter' || (sel.length > 0 && sel.every((s) => s.highlight));
  const cur = sel.length ? { color: sel[0].color, size: sel[0].size } : styles[styleKey()];
  sizeEl.max = hl || sel.some((s) => s.highlight) ? '60' : '24';
  sizeEl.value = String(cur.size);
  const swatches = (hl ? HL_COLORS : COLORS).map((c) => {
    const s = document.createElement('button');
    s.className = 'swatch';
    s.style.background = c;
    s.classList.toggle('active', c === cur.color);
    s.onclick = () => setColor(c);
    return s;
  });
  colorsEl.replaceChildren(...swatches, picker);
}

function setColor(c: string) {
  if (view.selectedStrokes.length) view.restyleSelected({ color: c });
  else {
    styles[styleKey()].color = c;
    view.color = c;
  }
  refreshStyleUI();
}
picker.oninput = () => setColor(picker.value);

sizeEl.oninput = () => {
  const v = Number(sizeEl.value);
  if (view.selectedStrokes.length) view.restyleSelected({ size: v });
  else {
    styles[styleKey()].size = v;
    view.size = v;
  }
};

function setTool(t: Tool) {
  view.setTool(t);
  view.color = styles[styleKey()].color;
  view.size = styles[styleKey()].size;
  document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  refreshStyleUI();
}
document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => (b.onclick = () => setTool(b.dataset.tool as Tool)));

$('#btn-ruler').onclick = () => {
  view.ruler.setVisible(!view.ruler.visible);
  $('#btn-ruler').classList.toggle('active', view.ruler.visible);
};
$('#btn-undo').onclick = () => view.undo();
$('#btn-redo').onclick = () => view.redo();
$('#btn-delete').onclick = () => view.deleteSelected();
$('#stage').addEventListener('selectionchange', () => {
  $<HTMLButtonElement>('#btn-delete').disabled = !view.hasSelection;
  refreshStyleUI();
});
$('#btn-boards').onclick = () => {
  const d = $('#drawer');
  d.hidden = !d.hidden;
  placeNearToolbar(d);
  if (!d.hidden) renderList();
};
$('#btn-new').onclick = async () => {
  const n = prompt('Nombre de la nueva pizarra', `Pizarra ${(await listBoards()).length + 1}`)?.trim();
  if (!n) return;
  await openBoard((await newBoard(n)).id);
  $('#drawer').hidden = true;
};

document.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).tagName === 'INPUT') return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') {
    e.preventDefault();
    e.shiftKey ? view.redo() : view.undo();
  } else if ((e.ctrlKey || e.metaKey) && k === 'y') {
    e.preventDefault();
    view.redo();
  } else if (k === 'delete' || k === 'backspace') view.deleteSelected();
});

// ---------- Importar ----------
const fileEl = $<HTMLInputElement>('#file');
$('#btn-import').onclick = () => fileEl.click();
fileEl.onchange = () => {
  const files = [...(fileEl.files ?? [])];
  fileEl.value = '';
  importFiles(files);
};

/** Importa PDFs y fotos. `at`: punto de pantalla (relativo a #stage) donde ubicarlos; si no, el centro. */
async function importFiles(files: File[], at?: { x: number; y: number }) {
  const all: Imported[] = [];
  try {
    for (const f of files) {
      if (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')) {
        all.push(...(await importPdf(f, (i, n) => toast(`Procesando "${f.name}": página ${i}/${n}`, 0))));
      } else if (f.type.startsWith('image/')) {
        all.push(await importImage(f));
      }
    }
    if (!all.length) return toast('Solo se pueden cargar PDFs o imágenes.');
    view.addImages(all, at);
    toast(`Cargado: ${all.length} ${all.length === 1 ? 'elemento' : 'elementos'}`);
  } catch (err) {
    console.error(err);
    toast(`Error al cargar: ${(err as Error).message}`, 5000);
  }
}

// Arrastrar y soltar archivos (PC).
const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  document.body.classList.add('dropping');
});
window.addEventListener('dragleave', (e) => {
  if (hasFiles(e) && --dragDepth <= 0) {
    dragDepth = 0;
    document.body.classList.remove('dropping');
  }
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  const r = stageEl.getBoundingClientRect();
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  importFiles([...e.dataTransfer!.files], inside ? { x: e.clientX - r.left, y: e.clientY - r.top } : undefined);
});

// ---------- Edición de imágenes ----------
const imgButtons = ['#btn-crop', '#btn-perspective', '#btn-copy'];
const updateImgButtons = () => imgButtons.forEach((s) => ($<HTMLButtonElement>(s).disabled = !view.selectedImage));
$('#stage').addEventListener('selectionchange', updateImgButtons);
updateImgButtons();

async function runEdit(mode: EditMode) {
  const it = view.selectedImage;
  if (!it) return;
  try {
    const r = await editImage(it, mode);
    if (r) view.updateImage(it.id, r);
  } catch (err) {
    console.error(err);
    toast(`No se pudo editar: ${(err as Error).message}`, 5000);
  }
}
$('#btn-crop').onclick = () => runEdit('crop');
$('#btn-perspective').onclick = () => runEdit('perspective');

// Copiar una imagen (p. ej. una hoja de un PDF) al portapapeles como PNG, y pegar imágenes del portapapeles.
$('#btn-copy').onclick = async () => {
  const it = view.selectedImage;
  if (!it) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': assetToPng(it.asset) })]);
    toast('Imagen copiada');
  } catch (err) {
    console.error(err);
    toast(`No se pudo copiar: ${(err as Error).message}`, 5000);
  }
};
$('#btn-paste').onclick = async () => {
  try {
    const files: File[] = [];
    for (const ci of await navigator.clipboard.read()) {
      const t = ci.types.find((x) => x.startsWith('image/'));
      if (t) files.push(new File([await ci.getType(t)], 'pegado', { type: t }));
    }
    if (!files.length) return toast('No hay ninguna imagen en el portapapeles.');
    importFiles(files);
  } catch (err) {
    console.error(err);
    toast(`No se pudo pegar: ${(err as Error).message}`, 5000);
  }
};
document.addEventListener('paste', (e) => {
  if ((e.target as HTMLElement).tagName === 'INPUT') return;
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/') || f.type === 'application/pdf');
  if (!files.length) return;
  e.preventDefault();
  importFiles(files);
});

// ---------- Google Drive ----------
function getClientId() {
  return localStorage.getItem('googleClientId') || import.meta.env.VITE_GOOGLE_CLIENT_ID || '';
}
$('#btn-client-id').onclick = () => {
  const v = prompt('ID de cliente OAuth de Google (termina en .apps.googleusercontent.com)', getClientId())?.trim();
  if (v !== undefined) localStorage.setItem('googleClientId', v);
};
let syncing = false;
$('#btn-sync').onclick = async () => {
  if (syncing) return;
  if (!navigator.onLine) return toast('Sin conexión: se sincroniza cuando haya internet.');
  if (!getClientId()) {
    toast('Falta configurar el ID de cliente de Google (menú ☰).', 4000);
    return;
  }
  syncing = true;
  save.flush(view.board);
  try {
    const r = await sync(getClientId(), (s) => toast(s, 0));
    imgCache.clear();
    if (r.changedBoards.has(view.board.id)) {
      const b = await getBoard(view.board.id);
      if (b?.deleted) {
        const rest = await listBoards();
        await openBoard((rest[0] ?? (await newBoard('Pizarra 1'))).id);
      } else await openBoard(view.board.id);
    } else await openBoard(view.board.id);
    toast(`Sincronizado: ${r.up} subidos, ${r.down} descargados`);
  } catch (err) {
    console.error(err);
    toast(`Error de sincronización: ${(err as Error).message}`, 6000);
  } finally {
    syncing = false;
  }
};

// ---------- Inicio ----------
(async () => {
  setTool('pen');
  const boards = await listBoards();
  const last = localStorage.getItem('lastBoard');
  const start = boards.find((b) => b.id === last) ?? boards[0] ?? (await newBoard('Pizarra 1'));
  await openBoard(start.id);
})();
