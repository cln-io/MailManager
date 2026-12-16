/**
 * The storage status of this boot (src/storage/split.ts), kept beside the open config.db connection so the diagnose
 * report, the storage route and the bundle read the same facts without widening Deps.
 */
import { dbsOf, type Databases, type Db } from '../db.js';
import type { StorageStatus } from './split.js';

const byConfigDb = new WeakMap<Db, StorageStatus>();

export function setStorageStatus(dbs: Databases, status: StorageStatus): void {
  byConfigDb.set(dbs.config, status);
}

export function storageStatusOf(deps: { db: Db; dbs?: Databases }): StorageStatus | null {
  try { return byConfigDb.get(dbsOf(deps).config) ?? null; } catch { return null; }
}
