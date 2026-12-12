import { openDB, type DBSchema } from 'idb';
import type { Board } from './types';
import { sha256Hex } from './util';

export interface Asset {
  id: string;
  blob: Blob;
}

interface Schema extends DBSchema {
  boards: { key: string; value: Board };
  assets: { key: string; value: Asset };
  kv: { key: string; value: unknown };
}

const dbp = openDB<Schema>('pizarra-infinita', 1, {
  upgrade(db) {
    db.createObjectStore('boards', { keyPath: 'id' });
    db.createObjectStore('assets', { keyPath: 'id' });
    db.createObjectStore('kv');
  },
});

export async function listBoards(includeDeleted = false): Promise<Board[]> {
  const all = await (await dbp).getAll('boards');
  return includeDeleted ? all : all.filter((b) => !b.deleted);
}

export async function getBoard(id: string) {
  return (await dbp).get('boards', id);
}

export async function putBoard(b: Board) {
  await (await dbp).put('boards', structuredClone(b));
}

export async function deleteBoard(id: string) {
  await (await dbp).delete('boards', id);
}

/** Guarda el archivo y devuelve su hash (id). Si ya existe no lo duplica. */
export async function putAsset(blob: Blob): Promise<string> {
  const id = await sha256Hex(blob);
  const db = await dbp;
  if (!(await db.getKey('assets', id))) await db.put('assets', { id, blob });
  return id;
}

export async function putAssetWithId(id: string, blob: Blob) {
  await (await dbp).put('assets', { id, blob });
}

export async function getAsset(id: string) {
  return (await dbp).get('assets', id);
}

export async function listAssetIds(): Promise<string[]> {
  return (await dbp).getAllKeys('assets');
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await (await dbp).get('kv', key)) as T | undefined;
}

export async function kvSet(key: string, value: unknown) {
  await (await dbp).put('kv', value, key);
}
