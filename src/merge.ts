/**
 * Fusión de tres vías de una pizarra, por elemento (trazo o imagen).
 *
 * "base" es lo que este dispositivo sabe que había en Drive en la última sincronización.
 * Se guarda compacto: solo un hash por elemento, que alcanza para saber qué cambió de cada lado.
 *
 * Reglas (nunca se pierde un elemento que alguien haya creado o modificado):
 *  - Cambió de un solo lado → gana ese lado.
 *  - Cambió distinto de los dos lados → se conserva el local y se agrega una copia del remoto.
 *  - Borrado de un lado y sin cambios del otro → se borra.
 *  - Borrado de un lado y modificado del otro → se conserva el modificado.
 *  - Sin base (primera sincronización con esta versión) → unión de ambos lados;
 *    si un mismo elemento difiere, gana el de la pizarra más reciente.
 */
import type { Board, Item } from './types';
import { uid } from './util';

export interface SyncBase {
  updatedAt: number;
  name: string;
  deleted: boolean;
  /** id del elemento → hash de su contenido */
  items: Record<string, string>;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',') + '}';
  }
  return JSON.stringify(v) ?? 'null';
}

/** cyrb53: hash no criptográfico de 53 bits; alcanza para detectar cambios. */
function cyrb53(s: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export const itemHash = (it: Item): string => cyrb53(stable(it));

export function baseOf(b: Board): SyncBase {
  const items: Record<string, string> = {};
  for (const it of b.items) items[it.id] = itemHash(it);
  return { updatedAt: b.updatedAt, name: b.name, deleted: !!b.deleted, items };
}

/** true si el contenido (nombre, borrado o elementos) difiere de la base. */
function differs(b: Board, base: SyncBase): boolean {
  if (b.name !== base.name || !!b.deleted !== base.deleted) return true;
  if (b.items.length !== Object.keys(base.items).length) return true;
  return b.items.some((it) => base.items[it.id] !== itemHash(it));
}

/** Igualdad de contenido (sin mirar updatedAt ni la vista). */
export function sameContent(a: Board, b: Board): boolean {
  return differs(a, baseOf(b)) === false;
}

export interface MergeResult {
  board: Board;
  /** elementos modificados de los dos lados (se duplicaron) */
  conflicts: number;
}

/** Fusiona local y remoto. El resultado conserva la vista local y un updatedAt nuevo, mayor que ambos. */
export function merge3(base: SyncBase | undefined, local: Board, remote: Board): MergeResult {
  const updatedAt = Math.max(Date.now(), local.updatedAt + 1, remote.updatedAt + 1);
  const localNewer = local.updatedAt >= remote.updatedAt;
  const out = (b: Board, conflicts = 0): MergeResult => ({ board: { ...b, updatedAt, view: local.view }, conflicts });

  // Pizarra borrada de algún lado.
  if (local.deleted || remote.deleted) {
    if (local.deleted && remote.deleted) return out(localNewer ? local : remote);
    const alive = local.deleted ? remote : local;
    const dead = local.deleted ? local : remote;
    // Se resucita si el lado vivo tiene cambios que el otro no vio.
    const keep = base ? differs(alive, base) : alive.updatedAt > dead.updatedAt;
    return out(keep ? { ...alive, deleted: undefined } : dead);
  }

  const name = base ? (local.name !== base.name ? local.name : remote.name) : localNewer ? local.name : remote.name;
  const L = new Map(local.items.map((it) => [it.id, it]));
  const R = new Map(remote.items.map((it) => [it.id, it]));
  const B = base?.items;
  const chosen = new Map<string, Item>();
  const extra: Item[] = []; // copias por conflicto
  let conflicts = 0;

  for (const id of new Set([...L.keys(), ...R.keys()])) {
    const l = L.get(id), r = R.get(id), b = B?.[id];
    if (l && r) {
      const hl = itemHash(l), hr = itemHash(r);
      if (hl === hr) chosen.set(id, l);
      else if (!B) chosen.set(id, localNewer ? l : r);
      else if (hl === b) chosen.set(id, r);
      else if (hr === b) chosen.set(id, l);
      else {
        chosen.set(id, l);
        extra.push({ ...structuredClone(r), id: uid() });
        conflicts++;
      }
    } else if (l) {
      // Falta en remoto: si estaba en la base, lo borraron allá; se borra solo si acá no se tocó.
      if (b === undefined || itemHash(l) !== b) chosen.set(id, l);
    } else if (r) {
      if (b === undefined || itemHash(r) !== b) chosen.set(id, r);
    }
  }

  // Orden (z): el local, intercalando los que vienen solo del remoto después de su vecino anterior.
  const items: Item[] = local.items.filter((it) => chosen.has(it.id)).map((it) => chosen.get(it.id)!);
  const placed = new Set(items.map((it) => it.id));
  let prev: string | null = null;
  for (const it of remote.items) {
    if (chosen.has(it.id) && !placed.has(it.id)) {
      const at = prev === null ? 0 : items.findIndex((x) => x.id === prev) + 1;
      items.splice(at, 0, chosen.get(it.id)!);
      placed.add(it.id);
    }
    if (placed.has(it.id)) prev = it.id;
  }
  items.push(...extra);

  return out({ id: local.id, name, updatedAt, items }, conflicts);
}
