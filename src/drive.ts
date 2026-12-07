/**
 * Sincronización con Google Drive (alcance drive.file: la app solo ve los archivos que ella misma creó).
 *
 * En Drive, dentro de la carpeta "Pizarra infinita":
 *   board-<id>.json   una pizarra (appProperties: kind=board, boardId, updatedAt)
 *   asset-<sha256>    un PDF rasterizado o una foto (appProperties: kind=asset, hash)
 *
 * Regla de conflictos: por pizarra gana la versión con updatedAt más reciente.
 * Los assets son inmutables (su nombre es su hash), así que nunca entran en conflicto.
 */
import { getAsset, getBoard, kvGet, kvSet, listAssetIds, listBoards, putAssetWithId, putBoard } from './db';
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

let token: { value: string; exp: number } | null = null;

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
  if (token && Date.now() < token.exp - 60_000) return token.value;
  await loadGis();
  return new Promise((res, rej) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (r: any) => {
        if (r.error) return rej(new Error(r.error_description || r.error));
        token = { value: r.access_token, exp: Date.now() + Number(r.expires_in) * 1000 };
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
  if (!r.ok) throw new Error(`Drive ${r.status}: ${await r.text()}`);
  return r;
}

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

export interface SyncResult {
  up: number;
  down: number;
  changedBoards: Set<string>;
}

export async function sync(clientId: string, onStatus: (s: string) => void): Promise<SyncResult> {
  onStatus('Conectando con Google…');
  await getToken(clientId);
  const folder = await ensureFolder();
  onStatus('Comparando…');
  const remote = await listFolder(folder);
  const rBoards = new Map<string, DriveFile>();
  const rAssets = new Set<string>();
  for (const f of remote) {
    const p = f.appProperties || {};
    if (p.kind === 'board' && p.boardId) rBoards.set(p.boardId, f);
    else if (p.kind === 'asset' && p.hash) rAssets.add(p.hash);
  }
  const res: SyncResult = { up: 0, down: 0, changedBoards: new Set() };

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

  // 2) Pizarras: gana la más reciente.
  const local = new Map((await listBoards(true)).map((b) => [b.id, b]));
  const ids = new Set([...local.keys(), ...rBoards.keys()]);
  for (const id of ids) {
    const l = local.get(id);
    const r = rBoards.get(id);
    const rTime = Number(r?.appProperties?.updatedAt || 0);
    if (l && (!r || l.updatedAt > rTime)) {
      onStatus(`Subiendo pizarra "${l.name}"…`);
      const { view: _v, ...data } = l; // la vista (zoom/posición) es propia de cada dispositivo
      const meta: Record<string, unknown> = {
        name: `board-${id}.json`,
        appProperties: { kind: 'board', boardId: id, updatedAt: String(l.updatedAt) },
      };
      if (!r) meta.parents = [folder];
      await upload(meta, new Blob([JSON.stringify(data)], { type: 'application/json' }), r?.id);
      res.up++;
    } else if (r && (!l || rTime > l.updatedAt)) {
      onStatus('Descargando pizarra…');
      const data: Board = await (await api(`/files/${r.id}?alt=media`)).json();
      const cur = await getBoard(id);
      await putBoard({ ...data, view: cur?.view });
      res.changedBoards.add(id);
      res.down++;
    }
  }

  // 3) Descargar assets que usan las pizarras locales y no están en este dispositivo.
  const have = new Set(await listAssetIds());
  const need = new Set<string>();
  for (const b of await listBoards()) for (const it of b.items) if (it.type === 'image' && !have.has(it.asset)) need.add(it.asset);
  const byHash = new Map(remote.filter((f) => f.appProperties?.kind === 'asset').map((f) => [f.appProperties!.hash, f.id]));
  let i = 0;
  for (const h of need) {
    const fid = byHash.get(h);
    if (!fid) continue;
    onStatus(`Descargando archivos ${++i}/${need.size}…`);
    const blob = await (await api(`/files/${fid}?alt=media`)).blob();
    await putAssetWithId(h, blob);
    res.down++;
  }
  await kvSet('lastSync', Date.now());
  return res;
}
