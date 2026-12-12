/**
 * Sincronización con Google Drive (alcance drive.file: la app solo ve los archivos que ella misma creó).
 *
 * En Drive, dentro de la carpeta "Pizarra infinita":
 *   board-<id>.json   una pizarra (appProperties: kind=board, boardId, updatedAt)
 *   asset-<sha256>    un PDF rasterizado o una foto (appProperties: kind=asset, hash)
 *
 * Conflictos: si una pizarra cambió en los dos dispositivos desde la última sincronización,
 * se fusiona por elemento (ver merge.ts). Para eso cada dispositivo guarda, por pizarra,
 * la "base": lo que había en Drive la última vez que sincronizó (kv "syncBase:<id>").
 * Los assets son inmutables (su nombre es su hash), así que nunca entran en conflicto.
 */
import { getAsset, kvGet, kvSet, listAssetIds, listBoards, putAssetWithId } from './db';
import { baseOf, merge3, type SyncBase } from './merge';
import type { Board } from './types';

declare global {
  interface Window {
    google?: any;
  }
}

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_NAME = 'Pizarra infinita';

const TOKEN_KEY = 'driveToken';
// El token dura ~1 h. Se guarda para no tener que reconectar al recargar la app.
let token: { value: string; exp: number } | null = (() => {
  try {
    return JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
  } catch {
    return null;
  }
})();

/** true si hay un token vigente: se puede sincronizar sin abrir la ventana de Google. */
export function hasValidToken(): boolean {
  return !!token && Date.now() < token.exp - 60_000;
}

function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.onload = () => res();
    s.onerror = () => rej(new Error('No se pudo cargar Google Identity Services (¿sin internet?)'));
    document.head.appendChild(s);
  });
}

async function getToken(clientId: string): Promise<string> {
  if (hasValidToken()) return token!.value;
  await loadGis();
  return new Promise((res, rej) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (r: any) => {
        if (r.error) return rej(new Error(r.error_description || r.error));
        token = { value: r.access_token, exp: Date.now() + Number(r.expires_in) * 1000 };
        localStorage.setItem(TOKEN_KEY, JSON.stringify(token));
        res(token.value);
      },
      error_callback: (err: any) => rej(new Error(err?.message || err?.type || 'Inicio de sesión cancelado')),
    });
    client.requestAccessToken({ prompt: '' });
  });
}

async function api(path: string, init: RequestInit = {}, base = API): Promise<Response> {
  const r = await fetch(base + path, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${token!.value}` },
  });
  if (r.status === 401) {
    token = null;
    localStorage.removeItem(TOKEN_KEY);
    throw new AuthError('La sesión de Google venció');
  }
  if (!r.ok) throw new Error(`Drive ${r.status}: ${await r.text()}`);
  return r;
}

export class AuthError extends Error {}

interface DriveFile {
  id: string;
  name: string;
  appProperties?: Record<string, string>;
}

async function ensureFolder(): Promise<string> {
  const cached = await kvGet<string>('driveFolderId');
  if (cached) {
    try {
      const f = await (await api(`/files/${cached}?fields=id,trashed`)).json();
      if (!f.trashed) return cached;
    } catch { /* la carpeta ya no existe */ }
  }
  const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const found = await (await api(`/files?q=${q}&fields=files(id)`)).json();
  let id: string = found.files?.[0]?.id;
  if (!id) {
    const created = await (
      await api('/files?fields=id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
      })
    ).json();
    id = created.id;
  }
  await kvSet('driveFolderId', id);
  return id;
}

async function listFolder(folder: string): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let pageToken = '';
  const q = encodeURIComponent(`'${folder}' in parents and trashed=false`);
  do {
    const r = await (
      await api(`/files?q=${q}&pageSize=1000&fields=nextPageToken,files(id,name,appProperties)${pageToken ? `&pageToken=${pageToken}` : ''}`)
    ).json();
    out.push(...r.files);
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  return out;
}

function multipart(meta: object, body: Blob): { body: Blob; type: string } {
  const b = 'pizarra' + Math.random().toString(36).slice(2);
  return {
    type: `multipart/related; boundary=${b}`,
    body: new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${b}\r\nContent-Type: ${body.type || 'application/octet-stream'}\r\n\r\n`,
      body,
      `\r\n--${b}--`,
    ]),
  };
}

async function upload(meta: Record<string, unknown>, blob: Blob, existingId?: string) {
  const m = multipart(meta, blob);
  const path = existingId ? `/files/${existingId}?uploadType=multipart` : '/files?uploadType=multipart';
  await api(path, { method: existingId ? 'PATCH' : 'POST', headers: { 'Content-Type': m.type }, body: m.body }, UPLOAD);
}

async function uploadBoard(b: Board, folder: string, existingId?: string) {
  const { view: _v, ...data } = b; // la vista (zoom/posición) es propia de cada dispositivo
  const meta: Record<string, unknown> = {
    name: `board-${b.id}.json`,
    appProperties: { kind: 'board', boardId: b.id, updatedAt: String(b.updatedAt) },
  };
  if (!existingId) meta.parents = [folder];
  await upload(meta, new Blob([JSON.stringify(data)], { type: 'application/json' }), existingId);
}

const baseKey = (id: string) => `syncBase:${id}`;


export interface SyncOptions {
  /** false: si no hay token vigente, falla con AuthError en vez de abrir la ventana de Google. */
  interactive: boolean;
  onStatus: (s: string) => void;
  /**
   * Guarda localmente la versión fusionada `next` de una pizarra. `read` es la versión local que
   * se usó para fusionar: si la pizarra cambió después (se siguió dibujando durante la sincronización),
   * quien la aplica debe fusionar esos cambios nuevos encima (merge3(baseOf(read), actual, next)).
   */
  apply: (read: Board | undefined, next: Board) => Promise<void>;
  /**
   * Primera sincronización de este dispositivo: descarta la pizarra vacía que la app creó sola al arrancar,
   * para que no quede una "Pizarra 1" duplicada. Devuelve false si ya no está vacía (no se descarta).
   */
  discardEmpty: (id: string) => Promise<boolean>;
}

const DEFAULT_NAME = 'Pizarra 1';

export interface SyncResult {
  up: number;
  down: number;
  conflicts: number;
  /** assets descargados en esta pasada */
  newAssets: Set<string>;
}

export async function sync(clientId: string, opt: SyncOptions): Promise<SyncResult> {
  const { onStatus } = opt;
  if (!opt.interactive && !hasValidToken()) throw new AuthError('Hay que reconectar Google Drive');
  onStatus('Conectando con Google…');
  await getToken(clientId);
  const folder = await ensureFolder();
  onStatus('Comparando…');
  const remote = await listFolder(folder);
  const rBoards = new Map<string, DriveFile>();
  const rAssets = new Map<string, string>(); // hash → id del archivo
  for (const f of remote) {
    const p = f.appProperties || {};
    if (p.kind === 'board' && p.boardId) rBoards.set(p.boardId, f);
    else if (p.kind === 'asset' && p.hash) rAssets.set(p.hash, f.id);
  }
  const res: SyncResult = { up: 0, down: 0, conflicts: 0, newAssets: new Set() };

  // 1) Subir assets que faltan en Drive (antes que las pizarras que los usan).
  const localAssets = await listAssetIds();
  const toUp = localAssets.filter((h) => !rAssets.has(h));
  for (const [i, h] of toUp.entries()) {
    onStatus(`Subiendo archivos ${i + 1}/${toUp.length}…`);
    const a = await getAsset(h);
    if (!a) continue;
    await upload({ name: `asset-${h}`, parents: [folder], appProperties: { kind: 'asset', hash: h } }, a.blob);
    res.up++;
  }

  // 2) Pizarras. Se compara cada lado contra la base para saber quién cambió.
  const pending: { read: Board | undefined; next: Board }[] = [];
  const local = new Map((await listBoards(true)).map((b) => [b.id, b]));

  // Primera vez que este dispositivo sincroniza y Drive ya tiene pizarras: la "Pizarra 1" vacía
  // creada automáticamente al abrir la app no se sube (sería un duplicado vacío). Solo si está vacía.
  const firstSync = (await kvGet<number>('lastSync')) === undefined;
  if (firstSync && rBoards.size > 0) {
    for (const b of [...local.values()]) {
      if (b.name === DEFAULT_NAME && !b.deleted && b.items.length === 0 && !rBoards.has(b.id) && (await opt.discardEmpty(b.id))) {
        local.delete(b.id);
      }
    }
  }
  for (const id of new Set([...local.keys(), ...rBoards.keys()])) {
    const l = local.get(id);
    const r = rBoards.get(id);
    const rTime = Number(r?.appProperties?.updatedAt || 0);
    const base = await kvGet<SyncBase>(baseKey(id));

    if (l && r && l.updatedAt === rTime) {
      if (!base || base.updatedAt !== rTime) await kvSet(baseKey(id), baseOf(l));
      continue; // ya sincronizada
    }
    const lChanged = !base || !l || l.updatedAt !== base.updatedAt;
    const rChanged = !base || !r || rTime !== base.updatedAt;

    if (l && (!r || !rChanged)) {
      // Solo cambió la local: subir.
      if (r && !(await remoteUnchanged(r.id, rTime))) continue; // alguien subió recién: se resuelve en la próxima pasada
      onStatus(`Subiendo pizarra "${l.name}"…`);
      await uploadBoard(l, folder, r?.id);
      await kvSet(baseKey(id), baseOf(l));
      res.up++;
      continue;
    }
    if (!r) continue;

    onStatus('Descargando pizarra…');
    const data: Board = await (await api(`/files/${r.id}?alt=media`)).json();
    data.updatedAt = rTime;
    res.down++;
    if (!l || !lChanged) {
      // Solo cambió la remota: bajar.
      pending.push({ read: l, next: { ...data, view: l?.view } });
      continue;
    }
    // Cambiaron las dos: fusionar, subir el resultado y aplicarlo acá.
    const m = merge3(base, l, data);
    res.conflicts += m.conflicts;
    if (!(await remoteUnchanged(r.id, rTime))) continue;
    onStatus(`Subiendo pizarra "${m.board.name}"…`);
    await uploadBoard(m.board, folder, r.id);
    res.up++;
    pending.push({ read: l, next: m.board });
  }

  // 3) Descargar assets que faltan en este dispositivo (de las pizarras locales y de las que se van a aplicar).
  const have = new Set(await listAssetIds());
  const need = new Set<string>();
  const boards = [...(await listBoards()), ...pending.map((p) => p.next).filter((b) => !b.deleted)];
  for (const b of boards) for (const it of b.items) if (it.type === 'image' && !have.has(it.asset)) need.add(it.asset);
  let i = 0;
  for (const h of need) {
    const fid = rAssets.get(h);
    if (!fid) continue;
    onStatus(`Descargando archivos ${++i}/${need.size}…`);
    const blob = await (await api(`/files/${fid}?alt=media`)).blob();
    await putAssetWithId(h, blob);
    res.newAssets.add(h);
    res.down++;
  }

  // 4) Aplicar localmente. La base se guarda recién después de aplicar: si algo falla en el medio,
  //    la próxima pasada vuelve a fusionar en lugar de pisar cambios.
  for (const p of pending) {
    await opt.apply(p.read, p.next);
    await kvSet(baseKey(p.next.id), baseOf(p.next));
  }

  await kvSet('lastSync', Date.now());
  return res;
}

/** Verifica justo antes de subir que nadie haya modificado el archivo desde que se listó. */
async function remoteUnchanged(fileId: string, rTime: number): Promise<boolean> {
  const f = await (await api(`/files/${fileId}?fields=appProperties`)).json();
  return Number(f.appProperties?.updatedAt || 0) === rTime;
}
