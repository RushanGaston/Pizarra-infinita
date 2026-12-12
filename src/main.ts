import './style.css';
import { registerSW } from 'virtual:pwa-register';
import { BoardView, type Tool } from './board';
import { deleteBoard, getAsset, getBoard, kvGet, listBoards, putBoard } from './db';
import { AuthError, hasValidToken, sync } from './drive';
import { assetToPng, editImage, type EditMode } from './imageedit';
import { baseOf, merge3, sameContent } from './merge';
import { importImage, importPdf, type Imported } from './importers';
import type { Board, Item } from './types';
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
view.onChange = (b) => {
  save(b);
  localChanged();
};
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
  localChanged();
  return b;
}

async function openBoard(id: string) {
  // No volver a guardar la pizarra vacía que la sincronización acaba de descartar.
  if (view.board && !(view.board.id === discardedId && !view.board.items.length)) save.flush(view.board);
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
        localChanged();
        if (cur === view.board) $('#board-name').textContent = n;
        renderList();
      };
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`¿Eliminar "${b.name}"? No se puede deshacer.`)) return;
        // Se marca como eliminada (en vez de borrarla) para que la eliminación se sincronice.
        await putBoard({ id: b.id, name: b.name, updatedAt: Date.now(), deleted: true, items: [] });
        localChanged();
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
function deleteSel() {
  if (view.selectionLocked) return toast('Está bloqueado: desbloquealo (🔓) para eliminarlo.');
  view.deleteSelected();
}
$('#btn-delete').onclick = deleteSel;
const lockBtn = $<HTMLButtonElement>('#btn-lock');
function updateLockBtn() {
  const locked = view.selectionLocked;
  lockBtn.disabled = !view.hasSelection;
  lockBtn.textContent = locked ? '🔓' : '🔒';
  lockBtn.title = locked ? 'Desbloquear selección' : 'Bloquear selección (no se puede mover, borrar ni modificar)';
}
lockBtn.onclick = () => {
  view.toggleLockSelected();
  updateLockBtn();
  toast(view.selectionLocked ? 'Bloqueado' : 'Desbloqueado');
};
$('#stage').addEventListener('selectionchange', () => {
  $<HTMLButtonElement>('#btn-delete').disabled = !view.hasSelection || view.selectionLocked;
  $<HTMLButtonElement>('#btn-copy').disabled = !view.hasSelection;
  updateLockBtn();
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
  } else if ((e.ctrlKey || e.metaKey) && k === 'c' && view.hasSelection) {
    e.preventDefault();
    copySel();
  } else if (k === 'delete' || k === 'backspace') deleteSel();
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
const imgButtons = ['#btn-crop', '#btn-crop-rect', '#btn-perspective'];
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
$('#btn-crop-rect').onclick = () => runEdit('rect');
// Doble clic/toque sobre una imagen: recorte rectangular.
$('#stage').addEventListener('imagedouble', () => runEdit('rect'));
$('#btn-perspective').onclick = () => runEdit('perspective');

// ---------- Copiar y pegar ----------
// La copia de dibujos/imágenes se guarda acá (sirve entre pizarras). Al portapapeles del sistema va
// una marca de texto con la clave de la copia y, si es una sola imagen, también la imagen como PNG
// (para pegarla en otra app). Al pegar: si el portapapeles tiene la marca, se pega la copia interna;
// si tiene una imagen de otro lado, se importa.
let clip: { items: Item[]; key: string; n: number } | null = null;

async function copySel() {
  const items = view.copySelection();
  if (!items.length) return;
  clip = { items, key: uid(), n: 0 };
  toast(items.length === 1 ? 'Copiado' : `Copiados: ${items.length} elementos`);
  try {
    const data: Record<string, Blob | Promise<Blob>> = {
      'text/plain': new Blob([`Pizarra infinita · copia ${clip.key}`], { type: 'text/plain' }),
    };
    if (items.length === 1 && items[0].type === 'image') data['image/png'] = assetToPng(items[0].asset);
    await navigator.clipboard.write([new ClipboardItem(data)]);
  } catch {
    /* sin acceso al portapapeles del sistema: igual queda la copia interna */
  }
}

function pasteClip() {
  if (!clip) return;
  clip.n++;
  const nodes = view.pasteItems(clip.items, clip.n);
  if (view.tool !== 'select' && view.tool !== 'lasso') setTool('select');
  view.selectNodes(nodes);
}

$('#btn-copy').onclick = copySel;
$('#btn-paste').onclick = async () => {
  const files: File[] = [];
  let mine = false;
  try {
    for (const ci of await navigator.clipboard.read()) {
      if (clip && ci.types.includes('text/plain') && (await (await ci.getType('text/plain')).text()).includes(clip.key)) mine = true;
      const t = ci.types.find((x) => x.startsWith('image/'));
      if (t) files.push(new File([await ci.getType(t)], 'pegado', { type: t }));
    }
  } catch {
    /* sin permiso para leer el portapapeles: se usa la copia interna */
  }
  if (mine || (!files.length && clip)) return pasteClip();
  if (files.length) return importFiles(files);
  toast('No hay nada para pegar.');
};
document.addEventListener('paste', (e) => {
  if ((e.target as HTMLElement).tagName === 'INPUT') return;
  const text = e.clipboardData?.getData('text/plain') ?? '';
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/') || f.type === 'application/pdf');
  if (clip && (text.includes(clip.key) || (!text && !files.length))) {
    e.preventDefault();
    return pasteClip();
  }
  if (!files.length) return;
  e.preventDefault();
  importFiles(files);
});

// ---------- Google Drive ----------
// Sincronización automática: al abrir la app, al volver la conexión, al volver a la app,
// unos segundos después de cada cambio y cada 30 s mientras está abierta. Necesita un token de
// Google vigente (~1 h); cuando vence, Google exige un toque para renovarlo (no se puede abrir
// su ventana sin que el usuario toque algo), así que el botón muestra ⚠ hasta que se toque.
function getClientId() {
  return localStorage.getItem('googleClientId') || import.meta.env.VITE_GOOGLE_CLIENT_ID || '';
}
$('#btn-client-id').onclick = () => {
  const v = prompt('ID de cliente OAuth de Google (termina en .apps.googleusercontent.com)', getClientId())?.trim();
  if (v !== undefined) localStorage.setItem('googleClientId', v);
};

type SyncState = 'off' | 'idle' | 'pending' | 'syncing' | 'auth' | 'offline' | 'error';
const SYNC_UI: Record<SyncState, [string, string]> = {
  off: ['⟳ Drive', 'Sincronizar con Google Drive'],
  idle: ['✓ Drive', 'Sincronizado con Google Drive'],
  pending: ['● Drive', 'Hay cambios sin sincronizar'],
  syncing: ['⟳ Drive', 'Sincronizando…'],
  auth: ['⚠ Drive', 'La sesión de Google venció: tocá para reconectar y sincronizar'],
  offline: ['⊘ Drive', 'Sin conexión: se sincroniza sola cuando vuelva internet'],
  error: ['⚠ Drive', 'Error de sincronización: tocá para reintentar'],
};
const syncBtn = $<HTMLButtonElement>('#btn-sync');
let syncState: SyncState = 'off';
function setSyncState(st: SyncState, detail = '') {
  syncState = st;
  syncBtn.textContent = SYNC_UI[st][0];
  syncBtn.title = SYNC_UI[st][1] + (detail ? `\n${detail}` : '');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Aplica una versión de pizarra que vino de la sincronización, sin pisar lo que se dibujó mientras tanto. */
async function applySynced(read: Board | undefined, next: Board) {
  if (view.board?.id !== next.id) {
    const cur = await getBoard(next.id);
    const changed = cur && read && cur.updatedAt !== read.updatedAt;
    const final = changed ? merge3(baseOf(read), cur, next).board : next;
    final.view = cur?.view;
    await putBoard(final);
    if (changed) localChanged();
    return;
  }
  while (view.busy) await sleep(200); // no recargar en medio de un trazo
  const cur = view.board;
  const changed = read && cur.updatedAt !== read.updatedAt;
  const final = changed ? merge3(baseOf(read), cur, next).board : next;
  final.view = { ...view.view };
  if (sameContent(final, cur)) {
    cur.updatedAt = final.updatedAt;
    save.flush(cur);
  } else if (final.deleted) {
    await putBoard(final);
    const rest = await listBoards();
    await openBoard((rest[0] ?? (await newBoard('Pizarra 1'))).id);
  } else {
    save.flush(final); // también cancela un guardado pendiente de la versión anterior
    view.load(final);
    $('#board-name').textContent = final.name;
  }
  if (changed) localChanged();
}

/** Descarta la pizarra vacía autocreada (primera sincronización). No la toca si ya tiene algo. */
async function discardEmpty(id: string): Promise<boolean> {
  if (view.board?.id === id) {
    while (view.busy) await sleep(200);
    if (view.board.items.length) return false;
  }
  const b = await getBoard(id);
  if (!b || b.items.length) return false;
  if (view.board?.id === id) {
    save.cancel();
    pendingSwitch = true;
    discardedId = id; // se abre otra pizarra al terminar, cuando ya bajaron las de Drive
  }
  await deleteBoard(id);
  return true;
}
let pendingSwitch = false;
let discardedId = '';

let syncing = false;
let syncAgain = false;
let dirtySince = 0; // momento del primer cambio todavía no sincronizado (0 = ninguno)
let syncTimer: number | undefined;

function scheduleSync(ms: number) {
  clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => runSync(false), ms);
}

/** Se llama tras cada cambio local: sincroniza 8 s después del último cambio, o a lo sumo 60 s después del primero. */
function localChanged() {
  const now = Date.now();
  if (!dirtySince) dirtySince = now;
  if (syncState === 'idle') setSyncState('pending');
  scheduleSync(Math.max(0, Math.min(8_000, dirtySince + 60_000 - now)));
}

async function runSync(interactive: boolean) {
  if (!getClientId()) {
    if (interactive) toast('Falta configurar el ID de cliente de Google (menú ☰).', 4000);
    return setSyncState('off');
  }
  if (!navigator.onLine) {
    if (interactive) toast('Sin conexión: se sincroniza cuando haya internet.');
    return setSyncState('offline');
  }
  if (syncing) {
    syncAgain = true;
    return;
  }
  // Automática: solo si alguna vez se conectó a mano y hay un token vigente (no se puede abrir la ventana de Google sola).
  if (!interactive && !localStorage.getItem('driveConnected')) return;
  if (!interactive && !hasValidToken()) return setSyncState('auth');
  if (!view.board) return;
  syncing = true;
  clearTimeout(syncTimer);
  dirtySince = 0;
  setSyncState('syncing');
  save.flush(view.board);
  try {
    const r = await sync(getClientId(), { interactive, onStatus: interactive ? (s) => toast(s, 0) : () => {}, apply: applySynced, discardEmpty });
    localStorage.setItem('driveConnected', '1');
    if (pendingSwitch) {
      pendingSwitch = false;
      const rest = (await listBoards()).sort((a, b) => b.updatedAt - a.updatedAt);
      await openBoard((rest[0] ?? (await newBoard('Pizarra 1'))).id);
    }
    // Imágenes que recién llegaron y la pizarra abierta ya mostraba como recuadro gris.
    if (r.newAssets.size && view.board.items.some((it) => it.type === 'image' && r.newAssets.has(it.asset))) {
      while (view.busy) await sleep(200);
      view.board.view = { ...view.view };
      view.load(view.board);
    }
    if (r.conflicts) toast(`${r.conflicts} elemento(s) se modificaron en los dos dispositivos: se conservaron las dos versiones.`, 6000);
    else if (interactive) toast(`Sincronizado: ${r.up} subidos, ${r.down} descargados`);
    setSyncState(dirtySince ? 'pending' : 'idle');
    if (!$('#drawer').hidden) renderList();
  } catch (err) {
    if (err instanceof AuthError) {
      setSyncState('auth');
      if (interactive) toast('La sesión de Google venció: tocá ⚠ Drive otra vez.', 4000);
    } else {
      console.error(err);
      setSyncState(navigator.onLine ? 'error' : 'offline', (err as Error).message);
      if (interactive) toast(`Error de sincronización: ${(err as Error).message}`, 6000);
    }
  } finally {
    syncing = false;
    if (syncAgain) {
      syncAgain = false;
      scheduleSync(1000);
    }
  }
}

syncBtn.onclick = () => runSync(true);
window.addEventListener('online', () => runSync(false));
window.addEventListener('offline', () => setSyncState('offline'));
// Al volver a la app se trae lo nuevo; al salir se intenta subir lo pendiente.
document.addEventListener('visibilitychange', () => runSync(false));
setInterval(() => !document.hidden && runSync(false), 30_000);

// ---------- Inicio ----------
(async () => {
  setTool('pen');
  const boards = await listBoards();
  const last = localStorage.getItem('lastBoard');
  const start = boards.find((b) => b.id === last) ?? boards[0] ?? (await newBoard('Pizarra 1'));
  await openBoard(start.id);
  runSync(false);
})();
