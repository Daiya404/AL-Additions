import { randomString, sleep } from '../../utils/helpers';
import type { FeatureContext, Logger, StorageScope } from '../../types';
import { TYPES, SyncMediaType, SyncProgress, FlaggedError, PendingDelete } from './types';

// In-memory fallback allows unit tests and pre-setup helpers to operate before ctx.storage is bound.
const fallbackMemory = new Map<string, any>();
const fallbackStorage: StorageScope = {
  get: <T = any>(key: string, def?: T): T =>
    (fallbackMemory.has(key) ? fallbackMemory.get(key) : def) as T,
  set: (key: string, val: any): void => {
    fallbackMemory.set(key, val);
  },
  del: (key: string): void => {
    fallbackMemory.delete(key);
  },
  clear: (): void => {
    fallbackMemory.clear();
  },
  watch: () => () => {}
};

let activeStorage: StorageScope | null = null;
/**
 * Binds the active module-scoped storage backend.
 * @param storage Storage scope to bind, or `null` on teardown to restore the in-memory fallback.
 */
export function setSyncStorage(storage: StorageScope | null): void {
  activeStorage = storage;
}
const scoped = (): StorageScope => activeStorage ?? fallbackStorage;

/** Scoped key-value wrapper over `ctx.storage` (or in-memory fallback). */
export const syncStore = {
  get: <T>(k: string, d?: T): T => scoped().get<T>(k, d),
  set: <T>(k: string, v: T): void => scoped().set(k, v),
  del: (k: string): void => scoped().del(k),
  jsonGet: <T>(k: string, d: T): T => {
    const raw = scoped().get<any>(k, null);
    if (raw == null) return d;
    // Storage backends may return either legacy JSON strings or pre-parsed objects.
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return d;
      }
    }
    return raw as T;
  },
  jsonSet: <T>(k: string, v: T): void => scoped().set(k, v),
  clearKnown: (): void => {
    scoped().clear();
  }
};

/** Sets the module logger instance used by sync diagnostics. */
export let syncLog: Logger<true> | null = null;
export function setSyncLog(log: Logger<true> | null): void {
  syncLog = log;
}

/** Sets the AniList GraphQL client used by sync engine and audit helpers. */
export let syncApi: FeatureContext['api'] | null = null;
export function setSyncApi(api: FeatureContext['api'] | null): void {
  syncApi = api;
}

type SettingGetter = <T = any>(key: string) => T;
const defaultSyncGet: SettingGetter = <T = any>(key: string): T => {
  if (key === 'syncScoreRounding') return 'round' as T;
  if (key === 'syncMode') return 'update' as T;
  if (key === 'syncIntervalAnime' || key === 'syncIntervalManga') return 6 as T;
  if (key === 'syncEnabled') return true as T;
  return false as T;
};
export let syncGet: SettingGetter = defaultSyncGet;
/**
 * Overrides the settings reader used by sync helpers.
 * @param getter Settings reader callback, or `null` to restore safe defaults.
 */
export function setSyncGet(getter: SettingGetter | null): void {
  syncGet = getter ?? defaultSyncGet;
}

/** Negative ID-lookup miss TTL (7 days in ms) before retrying MAL search. */
export const ID_MISS_TTL_MS = 7 * 86400e3;
/** Suppression TTL (45 days in ms) for MAL-normalized or rejected entries. */
const SETTLED_TTL_MS = 45 * 86400e3;
/** Lease window (45s in ms) after which another tab's stale sync lock can be reclaimed. */
const LOCK_STALE_MS = 45e3;
/** Heartbeat interval (10s in ms) keeping the cross-tab sync lock fresh. */
const LOCK_HEARTBEAT_MS = 10e3;
const TAB_ID = randomString(10);
const LOCK_KEY = 'lock_heartbeat';

export const progress: SyncProgress = { phase: 'idle', done: 0, total: 0, changed: 0 };
export const syncStatus = { syncing: false, cancelled: false, autoSyncRetryAfter: 0 };

const progressListeners = new Set<(force: boolean) => void>();
const stateListeners = new Set<() => void>();
/**
 * Subscribes to progress bar updates.
 * @param cb Listener invoked with `force` when progress updates are broadcast.
 * @returns Unsubscribe callback.
 */
export const onProgressChange = (cb: (force: boolean) => void): (() => void) => {
  progressListeners.add(cb);
  return () => {
    progressListeners.delete(cb);
  };
};
/**
 * Subscribes to high-level sync status transitions.
 * @param cb Listener invoked when sync state changes.
 * @returns Unsubscribe callback.
 */
export const onStateChange = (cb: () => void): (() => void) => {
  stateListeners.add(cb);
  return () => {
    stateListeners.delete(cb);
  };
};
/**
 * Broadcasts progress changes to a snapshot of listeners (safe if a callback unsubscribes itself).
 * @param force When `true`, instructs listeners to render immediately without throttling.
 */
export const notifyProgress = (force = false): void => {
  for (const cb of [...progressListeners]) cb(force);
};
/** Broadcasts sync status changes to a snapshot of listeners. */
export const notifyState = (): void => {
  for (const cb of [...stateListeners]) cb();
};

/**
 * Advances the checked entry counter and schedules a progress UI update.
 * @param n Number of entries to add to `progress.done`; defaults to `1`.
 */
export const markDone = (n = 1): void => {
  progress.done += n;
  notifyProgress();
};

/** Throws a `cancelled` `FlaggedError` if the user requested sync stop. */
export const checkCancel = (): void => {
  if (syncStatus.cancelled) {
    const e: FlaggedError = new Error('Sync stopped.');
    e.cancelled = true;
    throw e;
  }
};

// Keep positive MAL IDs indefinitely; expire negative misses (m === 0) after ID_MISS_TTL_MS.
const pruneIds = (d: Record<string, any>): void => {
  for (const k of Object.keys(d)) {
    const r = d[k];
    if (!r || typeof r !== 'object' || (!(r.m > 0) && !(Date.now() - r.t < ID_MISS_TTL_MS))) delete d[k];
  }
};
// Settled records are [updatedAt, fingerprint | 'dead', savedAtMs] tuples.
const pruneSettled = (d: Record<string, any>): void => {
  for (const k of Object.keys(d)) {
    const r = d[k];
    if (!Array.isArray(r) || !(Date.now() - r[2] < SETTLED_TTL_MS)) delete d[k];
  }
};

type PersistentFactory = <T extends Record<string, any>>(
  key: string,
  prune?: (data: T) => void
) => { data: T; save: () => void };

const makeEmptyStore = () => ({ data: {} as Record<string, any>, save: () => {} });

export const stores: Record<SyncMediaType, { ids: any; settled: any }> = {
  ANIME: { ids: makeEmptyStore(), settled: makeEmptyStore() },
  MANGA: { ids: makeEmptyStore(), settled: makeEmptyStore() }
};

export let syncStoresInitialized = false;

/**
 * Binds persistent `idmap_*` and `settled_*` caches for both media types.
 * @param createPersistent Factory creating a pruned persistent cache for a storage key.
 */
export function initSyncStores(createPersistent: PersistentFactory): void {
  for (const t of TYPES) {
    stores[t].ids = createPersistent<Record<string, any>>(`idmap_${t}`, pruneIds);
    stores[t].settled = createPersistent<Record<string, any>>(`settled_${t}`, pruneSettled);
  }
  syncStoresInitialized = true;
}

/** Resets persistent store handles to inert in-memory placeholders on module disposal. */
export function resetSyncStores(): void {
  syncStoresInitialized = false;
  for (const t of TYPES) {
    stores[t].ids = makeEmptyStore();
    stores[t].settled = makeEmptyStore();
  }
}

/**
 * Empties an in-memory persistent cache. Pass `persist = false` when clearing
 * storage wholesale so a debounced `save()` does not write `{}` back after deletion.
 * @param c Persistent cache handle whose `data` map will be emptied.
 * @param persist When `true`, saves the cleared cache; when `false`, cancels pending saves.
 */
export const clearCache = (c: { data: Record<string, any>; save: () => void; cancel?: () => void }, persist = true): void => {
  for (const k of Object.keys(c.data)) delete c.data[k];
  if (persist) c.save();
  else c.cancel?.();
};

export const PENDING_DELETES_KEY = 'pending_deletes';

/**
 * Reads queued Exact Match deletions awaiting MAL confirmation and removal.
 * @returns Queued pending deletion entries.
 */
export function getPendingDeletes(): PendingDelete[] {
  return syncStore.jsonGet<PendingDelete[]>(PENDING_DELETES_KEY, []);
}

/**
 * Enqueues a pending deletion, deduplicating by `(mediaId, type)`.
 * @param del Pending deletion record to append after removing any existing entry for the same media.
 */
export function addPendingDelete(del: PendingDelete): void {
  const list = getPendingDeletes().filter((p) => !(p.mediaId === del.mediaId && p.type === del.type));
  list.push(del);
  syncStore.jsonSet(PENDING_DELETES_KEY, list);
}

/**
 * Removes a queued deletion for `(mediaId, type)` if present.
 * @param mediaId AniList media ID to remove.
 * @param type Media list type (`ANIME` or `MANGA`).
 */
export function removePendingDelete(mediaId: number, type: SyncMediaType): void {
  const list = getPendingDeletes().filter((p) => !(p.mediaId === mediaId && p.type === type));
  syncStore.jsonSet(PENDING_DELETES_KEY, list);
}

/**
 * Clears queued deletions for one media type, or deletes the entire queue key.
 * @param type Optional media type to filter out; omit to remove all queued deletions.
 */
export function clearPendingDeletes(type?: SyncMediaType): void {
  if (type) {
    const list = getPendingDeletes().filter((p) => p.type !== type);
    syncStore.jsonSet(PENDING_DELETES_KEY, list);
  } else {
    syncStore.del(PENDING_DELETES_KEY);
  }
}

/** Clears account-specific sync watermarks, suppression state, retry timers, and pending deletes. */
export function resetAccountState(): void {
  for (const t of TYPES) {
    for (const k of ['last_sync', 'last_run', 'last_compare']) syncStore.del(`${k}_${t}`);
    clearCache(stores[t].settled);
  }
  syncStore.del('sync_retry_at');
  syncStore.del(PENDING_DELETES_KEY);
}

let heartbeat: ReturnType<typeof setInterval> | null = null;
/** Monotonic generation counter incremented on setup/cleanup to invalidate stale async runs. */
export let syncEpoch = 0;
let lockRunToken = 0;

/**
 * Advances `syncEpoch` so in-flight runs from an older module lifecycle self-abort.
 * @returns The incremented epoch generation value.
 */
export function bumpSyncEpoch(): number {
  return ++syncEpoch;
}

/**
 * Acquires the cross-tab sync lock using a heartbeat lease and a 250ms post-write
 * verification window to detect simultaneous multi-tab acquisition races or module disposal.
 * @param expectedEpoch Module generation expected to own the lock; defaults to the current `syncEpoch`.
 * @returns `true` if this tab acquired and still owns the lock after the contention window.
 */
export async function acquireLock(expectedEpoch = syncEpoch): Promise<boolean> {
  if (expectedEpoch !== syncEpoch) return false;
  const lock = syncStore.jsonGet<any>(LOCK_KEY, null);
  if (lock && lock.tab !== TAB_ID && Number.isFinite(lock.at) && Date.now() - lock.at < LOCK_STALE_MS) return false;
  const token = ++lockRunToken;
  const beat = () => {
    // Stop heartbeating immediately if the module reloaded or a newer lock attempt started.
    if (expectedEpoch !== syncEpoch || token !== lockRunToken) {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      return;
    }
    syncStore.jsonSet(LOCK_KEY, { at: Date.now(), tab: TAB_ID });
  };
  beat();
  await sleep(250);
  // Re-check epoch/token and storage ownership after the contention window.
  if (expectedEpoch !== syncEpoch || token !== lockRunToken) return false;
  if (syncStore.jsonGet<any>(LOCK_KEY, null)?.tab !== TAB_ID) return false;
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = setInterval(beat, LOCK_HEARTBEAT_MS);
  return true;
}

/**
 * Stops the lock heartbeat and deletes `LOCK_KEY` only if this tab owns it and
 * `expectedEpoch` (when supplied) still matches the current module generation.
 * @param expectedEpoch Optional generation guard preventing a stale run from releasing a newer lock.
 */
export function releaseLock(expectedEpoch?: number): void {
  if (expectedEpoch !== undefined && expectedEpoch !== syncEpoch) return;
  lockRunToken++;
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (syncStore.jsonGet<any>(LOCK_KEY, null)?.tab === TAB_ID) syncStore.del(LOCK_KEY);
}