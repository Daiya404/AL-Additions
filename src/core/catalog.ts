import type {
  AniListClient,
  CatalogApi,
  CatalogEntity,
  CatalogHandle,
  CatalogSchemaMap,
  CatalogSelectionFor,
  CatalogStats,
  CatalogSubscribeOptions,
  CleanupFn
} from '../types';
import { createCoreLogger, raceWithSignal } from '../utils/helpers';
import { CoreHooks } from './bus';
import {
  buildCatalogHydrateQuery,
  buildCatalogPageQuery,
  diffSelectionTree,
  extractCatalogEntitiesFromGql,
  listSelectionLeafPaths,
  mergeSelectionTrees,
  normalizeCatalogSelection,
  projectRecordToTree,
  pruneDataToTree,
  selectionTreeFromLeafPaths,
  type ExtractedCatalogRecord,
  type SelectionTree
} from './gqlTree';

const catalogLog = createCoreLogger('core');

const DB_NAME = 'ala_catalog_v1';
const DB_VERSION = 1;
const META_STORE = '_meta';

const ENTITY_STORE_MAP: Record<CatalogEntity, string> = {
  'Media:ANIME': 'media_anime',
  'Media:MANGA': 'media_manga',
  Character: 'character',
  Staff: 'staff',
  User: 'user',
  Studio: 'studio'
};

const ALL_ENTITIES = Object.keys(ENTITY_STORE_MAP) as CatalogEntity[];
const SEEDABLE_ENTITIES = new Set<CatalogEntity>(['Media:ANIME', 'Media:MANGA', 'Character', 'Staff']);

const DEFAULT_FLUSH_DELAY_MS = 120;
const DEFAULT_MAINTENANCE_INITIAL_MS = 350;
const DEFAULT_MAINTENANCE_STEP_MS = 1400;
const DELTA_INTERVAL_MS = 24 * 60 * 60_000;
const STALE_ACTIVE_TTL_MS = 12 * 60 * 60_000;
const STALE_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60_000;
const PAGE_SIZE = 50;

/** IndexedDB row record for a cached AniList entity. */
export interface StoredCatalogRow {
  id: number;
  data: Record<string, unknown>;
  /** Hex-encoded bigint bitmask of populated leaf paths indexed by `StoredCatalogMeta.pathToBit`. */
  mask: string;
  /** Epoch ms timestamp of the last merged write for staleness TTL checks. */
  updatedAt: number;
  status?: string;
}

/** Per-entity metadata persisted in `_meta` tracking bitmask assignments, seeding progress, and compaction. */
export interface StoredCatalogMeta {
  entity: CatalogEntity;
  pathToBit: Record<string, number>;
  maxSeenId: number;
  nextSeedPage: number;
  seedFloorReached: boolean;
  lastDeltaAt: number;
  compactionPending: boolean;
}

interface CatalogPersistence {
  loadMeta(entity: CatalogEntity): Promise<StoredCatalogMeta | null>;
  saveMeta(meta: StoredCatalogMeta): Promise<void>;
  getAllRows(entity: CatalogEntity): Promise<StoredCatalogRow[]>;
  getRowsByIds(entity: CatalogEntity, ids: readonly number[]): Promise<StoredCatalogRow[]>;
  putRows(entity: CatalogEntity, rows: readonly StoredCatalogRow[]): Promise<void>;
  clearEntity(entity: CatalogEntity): Promise<void>;
  close(): void;
}

function defaultMeta(entity: CatalogEntity): StoredCatalogMeta {
  return {
    entity,
    pathToBit: {},
    maxSeenId: 0,
    nextSeedPage: 1,
    seedFloorReached: false,
    lastDeltaAt: 0,
    compactionPending: false
  };
}

function createMemoryPersistence(): CatalogPersistence {
  const metas = new Map<CatalogEntity, StoredCatalogMeta>();
  const rowsByEntity = new Map<CatalogEntity, Map<number, StoredCatalogRow>>();

  const getStore = (entity: CatalogEntity): Map<number, StoredCatalogRow> => {
    let map = rowsByEntity.get(entity);
    if (!map) {
      map = new Map();
      rowsByEntity.set(entity, map);
    }
    return map;
  };

  return {
    async loadMeta(entity) {
      const m = metas.get(entity);
      return m ? { ...m, pathToBit: { ...m.pathToBit } } : null;
    },
    async saveMeta(meta) {
      metas.set(meta.entity, { ...meta, pathToBit: { ...meta.pathToBit } });
    },
    async getAllRows(entity) {
      return Array.from(getStore(entity).values()).map((r) => ({ ...r }));
    },
    async getRowsByIds(entity, ids) {
      const store = getStore(entity);
      const out: StoredCatalogRow[] = [];
      for (const id of ids) {
        const row = store.get(id);
        if (row) out.push({ ...row });
      }
      return out;
    },
    async putRows(entity, rows) {
      const store = getStore(entity);
      for (const row of rows) {
        store.set(row.id, { ...row });
      }
    },
    async clearEntity(entity) {
      rowsByEntity.delete(entity);
      metas.delete(entity);
    },
    close() {}
  };
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function createIndexedDbPersistence(idbFactory: IDBFactory): CatalogPersistence {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const fallback = createMemoryPersistence();
  let useFallback = false;

  const openDb = (): Promise<IDBDatabase> => {
    if (useFallback) return Promise.reject(new Error('IDB fallback active'));
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const req = idbFactory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(META_STORE)) {
            db.createObjectStore(META_STORE, { keyPath: 'entity' });
          }
          for (const storeName of Object.values(ENTITY_STORE_MAP)) {
            if (!db.objectStoreNames.contains(storeName)) {
              db.createObjectStore(storeName, { keyPath: 'id' });
            }
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            // Release connection immediately so schema upgrades in another tab do not block.
            try {
              db.close();
            } catch {}
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error ?? new Error('Failed to open catalog database'));
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });
    return dbPromise;
  };

  const withFallback = async <T>(op: (db: IDBDatabase) => Promise<T>, fb: () => Promise<T>): Promise<T> => {
    if (useFallback) return fb();
    try {
      const db = await openDb();
      return await op(db);
    } catch (err) {
      catalogLog.warn('IndexedDB unavailable, falling back to memory catalog:', err);
      useFallback = true;
      return fb();
    }
  };

  return {
    loadMeta(entity) {
      return withFallback(
        async (db) => {
          const tx = db.transaction(META_STORE, 'readonly');
          const res = await reqToPromise(tx.objectStore(META_STORE).get(entity));
          return (res as StoredCatalogMeta | undefined) ?? null;
        },
        () => fallback.loadMeta(entity)
      );
    },
    saveMeta(meta) {
      return withFallback(
        async (db) => {
          const tx = db.transaction(META_STORE, 'readwrite');
          tx.objectStore(META_STORE).put(meta);
          await txDone(tx);
        },
        () => fallback.saveMeta(meta)
      );
    },
    getAllRows(entity) {
      const storeName = ENTITY_STORE_MAP[entity];
      return withFallback(
        async (db) => {
          const tx = db.transaction(storeName, 'readonly');
          const rows = await reqToPromise(tx.objectStore(storeName).getAll());
          return Array.isArray(rows) ? (rows as StoredCatalogRow[]) : [];
        },
        () => fallback.getAllRows(entity)
      );
    },
    getRowsByIds(entity, ids) {
      const storeName = ENTITY_STORE_MAP[entity];
      return withFallback(
        async (db) => {
          if (ids.length === 0) return [];
          const tx = db.transaction(storeName, 'readonly');
          const store = tx.objectStore(storeName);
          const loaded = await Promise.all(ids.map((id) => reqToPromise(store.get(id))));
          return loaded.filter((r): r is StoredCatalogRow => Boolean(r));
        },
        () => fallback.getRowsByIds(entity, ids)
      );
    },
    putRows(entity, rows) {
      const storeName = ENTITY_STORE_MAP[entity];
      return withFallback(
        async (db) => {
          if (rows.length === 0) return;
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          for (const row of rows) {
            store.put(row);
          }
          await txDone(tx);
        },
        () => fallback.putRows(entity, rows)
      );
    },
    clearEntity(entity) {
      const storeName = ENTITY_STORE_MAP[entity];
      return withFallback(
        async (db) => {
          const tx = db.transaction([storeName, META_STORE], 'readwrite');
          tx.objectStore(storeName).clear();
          tx.objectStore(META_STORE).delete(entity);
          await txDone(tx);
        },
        () => fallback.clearEntity(entity)
      );
    },
    close() {
      if (dbPromise) {
        dbPromise.then((db) => db.close()).catch(() => {});
        dbPromise = null;
      }
      fallback.close();
    }
  };
}

function parseHexMask(hex: string | undefined): bigint {
  if (!hex) return 0n;
  try {
    return BigInt(`0x${hex}`);
  } catch {
    return 0n;
  }
}

function maskToHex(mask: bigint): string {
  return mask.toString(16);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

/**
 * Merges keyed sub-arrays (`tags`, `externalLinks`, connection `nodes`) by identity so partial projections do not clobber fields from richer queries.
 * @param prevArr Existing array value from the cached row.
 * @param nextArr Incoming array of object items to merge in.
 * @param keyFn Extracts a stable merge key per item, or `null` to skip matching.
 * @returns Merged shallow-cloned array preserving keys from matching prior entries.
 */
function mergeKeyedObjectArray(
  prevArr: unknown,
  nextArr: Record<string, unknown>[],
  keyFn: (item: Record<string, unknown>) => string | number | null
): Record<string, unknown>[] {
  if (!Array.isArray(prevArr) || prevArr.length === 0) {
    return nextArr.map((item) => ({ ...item }));
  }
  const prevMap = new Map<string | number, Record<string, unknown>>();
  for (const prev of prevArr) {
    if (!isPlainObject(prev)) continue;
    const k = keyFn(prev);
    if (k !== null && k !== '') prevMap.set(k, prev);
  }
  return nextArr.map((nextItem) => {
    const k = keyFn(nextItem);
    const prevItem = k !== null && k !== '' ? prevMap.get(k) : undefined;
    return prevItem ? { ...prevItem, ...nextItem } : { ...nextItem };
  });
}

function mergeNodeData(
  prev: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...prev };
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    if (val === null) {
      out[key] = null;
      continue;
    }
    if (Array.isArray(val)) {
      if (key === 'tags') {
        out[key] = mergeKeyedObjectArray(prev[key], val as Record<string, unknown>[], (t) =>
          typeof t.name === 'string' ? t.name : null
        );
      } else if (key === 'externalLinks') {
        out[key] = mergeKeyedObjectArray(prev[key], val as Record<string, unknown>[], (l) =>
          typeof l.id === 'number'
            ? l.id
            : typeof l.url === 'string'
              ? l.url
              : `${l.site || ''}:${l.type || ''}`
        );
      } else {
        out[key] = val.map((item) => (isPlainObject(item) ? { ...item } : item));
      }
      continue;
    }
    if (isPlainObject(val)) {
      if (key === 'studios' || key === 'characters') {
        const prevContainer = isPlainObject(prev[key]) ? (prev[key] as Record<string, unknown>) : {};
        const nextNodes = Array.isArray(val.nodes) ? (val.nodes as Record<string, unknown>[]) : null;
        if (nextNodes) {
          out[key] = {
            ...prevContainer,
            ...val,
            nodes: mergeKeyedObjectArray(prevContainer.nodes, nextNodes, (n) =>
              typeof n.id === 'number' ? n.id : null
            )
          };
          continue;
        }
      }
      const prevObj = isPlainObject(prev[key]) ? (prev[key] as Record<string, unknown>) : {};
      out[key] = mergeNodeData(prevObj, val);
      continue;
    }
    out[key] = val;
  }
  return out;
}

/** Options for constructing an isolated catalog engine instance (injectable persistence/clock/network for tests). */
export interface CatalogEngineOptions {
  persistence?: CatalogPersistence;
  idbFactory?: IDBFactory;
  getApi?: () => Pick<AniListClient, 'query' | 'resumeAt'> | null;
  hooks?: {
    onGqlFetch: (cb: (ev: { phase: string; ok?: boolean; errors?: readonly any[]; query: string; variables: Record<string, any>; data?: any }) => void) => CleanupFn;
  };
  flushDelayMs?: number;
  maintenanceInitialMs?: number;
  maintenanceStepMs?: number;
  now?: () => number;
  isPageVisible?: () => boolean;
  isOnline?: () => boolean;
}

interface SubscriberRecord {
  id: number;
  entity: CatalogEntity;
  tree: SelectionTree;
  leafPaths: string[];
  seedTop: number;
  active: boolean;
  updateListeners: Set<() => void>;
}

interface BucketRuntime {
  entity: CatalogEntity;
  subscribers: Set<SubscriberRecord>;
  activeTree: SelectionTree;
  activeMask: bigint;
  requiredPaths: string[];
  meta: StoredCatalogMeta | null;
  metaLoaded: Promise<StoredCatalogMeta> | null;
  rowsCache: Map<number, StoredCatalogRow> | null;
  rowsLoaded: Promise<Map<number, StoredCatalogRow>> | null;
  pendingWrites: Map<number, StoredCatalogRow>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  inFlightHydrates: Map<string, Promise<void>>;
  lastRefreshScanAt: number;
}

/** Extended `CatalogApi` exposing lifecycle control for core bootstrap and unit tests. */
export interface CatalogEngine extends CatalogApi {
  configure(opts: { getApi?: () => Pick<AniListClient, 'query' | 'resumeAt'> | null }): void;
  runMaintenanceCycle(): Promise<void>;
  flushAll(): Promise<void>;
  dispose(): void;
}

/**
 * Creates a shared IndexedDB-backed entity catalog that passively harvests AniList GraphQL responses,
 * coalesces per-subscriber field selections into per-entity bitmasks, and runs throttled background maintenance.
 * @param options Injectable persistence, clock, client lookup, and scheduling overrides.
 * @returns Catalog engine instance with lifecycle controls.
 */
export function createCatalogEngine(options: CatalogEngineOptions = {}): CatalogEngine {
  const persistence: CatalogPersistence =
    options.persistence ??
    (options.idbFactory
      ? createIndexedDbPersistence(options.idbFactory)
      : typeof indexedDB !== 'undefined'
        ? createIndexedDbPersistence(indexedDB)
        : createMemoryPersistence());

  let getApi = options.getApi ?? (() => null);
  const hooks = options.hooks ?? CoreHooks;
  const flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
  const maintInitialMs = options.maintenanceInitialMs ?? DEFAULT_MAINTENANCE_INITIAL_MS;
  const maintStepMs = options.maintenanceStepMs ?? DEFAULT_MAINTENANCE_STEP_MS;
  const nowFn = options.now ?? (() => Date.now());
  const isOnline = options.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const isPageVisible =
    options.isPageVisible ??
    (() => typeof document === 'undefined' || document.visibilityState !== 'hidden');

  const buckets = new Map<CatalogEntity, BucketRuntime>();
  const activeTrees = new Map<CatalogEntity, SelectionTree>();
  const internalQueries = new Set<string>();
  let nextSubId = 1;
  let gqlUnsub: CleanupFn | null = null;
  let maintTimer: ReturnType<typeof setTimeout> | null = null;
  let maintRunning = false;
  let disposed = false;

  const getBucket = (entity: CatalogEntity): BucketRuntime => {
    let b = buckets.get(entity);
    if (!b) {
      b = {
        entity,
        subscribers: new Set(),
        activeTree: {},
        activeMask: 0n,
        requiredPaths: [],
        meta: null,
        metaLoaded: null,
        rowsCache: null,
        rowsLoaded: null,
        pendingWrites: new Map(),
        flushTimer: null,
        inFlightHydrates: new Map(),
        lastRefreshScanAt: 0
      };
      buckets.set(entity, b);
    }
    return b;
  };

  const ensureMeta = async (bucket: BucketRuntime): Promise<StoredCatalogMeta> => {
    if (bucket.meta) return bucket.meta;
    if (!bucket.metaLoaded) {
      bucket.metaLoaded = persistence
        .loadMeta(bucket.entity)
        .then((loaded) => {
          const meta = loaded ?? defaultMeta(bucket.entity);
          bucket.meta = meta;
          return meta;
        })
        .catch(() => {
          const meta = defaultMeta(bucket.entity);
          bucket.meta = meta;
          return meta;
        });
    }
    return bucket.metaLoaded;
  };

  const ensureRowsCache = async (bucket: BucketRuntime): Promise<Map<number, StoredCatalogRow>> => {
    if (bucket.rowsCache) return bucket.rowsCache;
    if (!bucket.rowsLoaded) {
      bucket.rowsLoaded = persistence
        .getAllRows(bucket.entity)
        .then((rows) => {
          const map = new Map<number, StoredCatalogRow>();
          for (const row of rows) map.set(row.id, row);
          // Overlay writes buffered while IndexedDB read was in flight so newer data is not lost.
          for (const [id, pending] of bucket.pendingWrites.entries()) {
            map.set(id, pending);
          }
          bucket.rowsCache = map;
          return map;
        })
        .catch(() => {
          const map = new Map<number, StoredCatalogRow>(bucket.pendingWrites);
          bucket.rowsCache = map;
          return map;
        });
    }
    return bucket.rowsLoaded;
  };

  const maskForPaths = (meta: StoredCatalogMeta, paths: readonly string[]): { mask: bigint; metaChanged: boolean } => {
    let mask = 0n;
    let metaChanged = false;
    let nextBit = Object.values(meta.pathToBit).reduce((max, b) => (b >= max ? b + 1 : max), 0);

    for (const path of paths) {
      let bit = meta.pathToBit[path];
      if (bit === undefined) {
        bit = nextBit++;
        meta.pathToBit[path] = bit;
        metaChanged = true;
      }
      mask |= 1n << BigInt(bit);
    }
    return { mask, metaChanged };
  };

  const pathsCoveredByMask = (meta: StoredCatalogMeta, maskHex: string | undefined): string[] => {
    const mask = parseHexMask(maskHex);
    if (mask === 0n) return [];
    const covered: string[] = [];
    for (const [path, bit] of Object.entries(meta.pathToBit)) {
      if ((mask & (1n << BigInt(bit))) !== 0n) {
        covered.push(path);
      }
    }
    return covered;
  };

  const recomputeBucket = async (bucket: BucketRuntime, hadRemovals = false): Promise<void> => {
    const trees = [...bucket.subscribers].filter((s) => s.active).map((s) => s.tree);
    if (trees.length === 0) {
      bucket.activeTree = {};
      bucket.activeMask = 0n;
      bucket.requiredPaths = [];
      activeTrees.delete(bucket.entity);
      const meta = await ensureMeta(bucket);
      if (hadRemovals && Object.keys(meta.pathToBit).length > 0) {
        meta.compactionPending = true;
        await persistence.saveMeta(meta);
      }
      return;
    }

    const activeTree = mergeSelectionTrees(trees);
    const leafPaths = listSelectionLeafPaths(activeTree);
    bucket.activeTree = activeTree;
    bucket.requiredPaths = leafPaths;
    activeTrees.set(bucket.entity, activeTree);

    const meta = await ensureMeta(bucket);
    const prevBitCount = Object.keys(meta.pathToBit).length;
    const { mask, metaChanged } = maskForPaths(meta, leafPaths);
    bucket.activeMask = mask;

    if (hadRemovals && Object.keys(meta.pathToBit).some((p) => !leafPaths.includes(p))) {
      meta.compactionPending = true;
    }
    if (metaChanged || prevBitCount !== Object.keys(meta.pathToBit).length || meta.compactionPending) {
      await persistence.saveMeta(meta);
    }
  };

  const notifyBucketUpdate = (bucket: BucketRuntime): void => {
    for (const sub of [...bucket.subscribers]) {
      if (!sub.active) continue;
      for (const cb of [...sub.updateListeners]) {
        if (!sub.active) break;
        try {
          cb();
        } catch (err) {
          catalogLog.error('Catalog subscriber onUpdate failed:', err);
        }
      }
    }
  };

  const flushBucket = async (bucket: BucketRuntime): Promise<void> => {
    if (bucket.flushTimer !== null) {
      clearTimeout(bucket.flushTimer);
      bucket.flushTimer = null;
    }
    if (bucket.pendingWrites.size === 0) return;
    const batch = Array.from(bucket.pendingWrites.values());
    bucket.pendingWrites.clear();
    await persistence.putRows(bucket.entity, batch);
  };

  const scheduleFlush = (bucket: BucketRuntime): void => {
    if (disposed || bucket.flushTimer !== null) return;
    bucket.flushTimer = setTimeout(() => {
      bucket.flushTimer = null;
      void flushBucket(bucket);
    }, flushDelayMs);
  };

  const applyExtractedRecords = async (
    records: readonly ExtractedCatalogRecord[],
    immediatePersist = false
  ): Promise<boolean> => {
    let anyModified = false;
    const touchedBuckets = new Set<BucketRuntime>();
    const ts = nowFn();

    const byEntity = new Map<CatalogEntity, ExtractedCatalogRecord[]>();
    for (const rec of records) {
      let arr = byEntity.get(rec.entity);
      if (!arr) {
        arr = [];
        byEntity.set(rec.entity, arr);
      }
      arr.push(rec);
    }

    for (const [entity, items] of byEntity.entries()) {
      const bucket = buckets.get(entity);
      if (!bucket || bucket.subscribers.size === 0) continue;

      const meta = await ensureMeta(bucket);
      const rows = await ensureRowsCache(bucket);
      let metaDirty = false;

      for (const item of items) {
        const { mask: patchMask, metaChanged } = maskForPaths(meta, item.resolvedPaths);
        if (metaChanged) metaDirty = true;
        if (item.id > meta.maxSeenId) {
          meta.maxSeenId = item.id;
          metaDirty = true;
        }

        const existing = bucket.pendingWrites.get(item.id) ?? rows.get(item.id);
        const prevMask = parseHexMask(existing?.mask);
        const nextMask = prevMask | patchMask;
        const mergedData = existing ? mergeNodeData(existing.data, item.data) : mergeNodeData({}, item.data);
        const nextStatus = item.status ?? (typeof mergedData.status === 'string' ? mergedData.status : existing?.status);

        const row: StoredCatalogRow = {
          id: item.id,
          data: mergedData,
          mask: maskToHex(nextMask),
          updatedAt: ts,
          ...(nextStatus ? { status: nextStatus } : {})
        };

        rows.set(item.id, row);
        bucket.pendingWrites.set(item.id, row);
        anyModified = true;
        touchedBuckets.add(bucket);
      }

      if (metaDirty) {
        await persistence.saveMeta(meta);
      }
      if (immediatePersist) {
        await flushBucket(bucket);
      } else if (bucket.pendingWrites.size > 0) {
        scheduleFlush(bucket);
      }
    }

    for (const bucket of touchedBuckets) {
      notifyBucketUpdate(bucket);
    }

    return anyModified;
  };

  const handleGqlFetch = (ev: {
    phase: string;
    ok?: boolean;
    errors?: readonly any[];
    query: string;
    variables: Record<string, any>;
    data?: any;
  }): void => {
    if (disposed || ev.phase !== 'response' || !ev.ok || ev.errors?.length || !ev.data) return;
    if (activeTrees.size === 0) return;
    // Skip responses from the catalog's own seeding/hydration queries (which apply records directly).
    const sig = `${ev.query}\u0000${JSON.stringify(ev.variables || {})}`;
    if (internalQueries.has(sig)) return;

    const extracted = extractCatalogEntitiesFromGql(ev.query, ev.variables, ev.data, activeTrees);
    if (extracted.length > 0) {
      catalogLog.debug('Catalog passive harvest:', extracted.length, 'records');
      void applyExtractedRecords(extracted, false);
    }
  };

  const syncGqlListener = (): void => {
    const hasSubs = [...buckets.values()].some((b) => [...b.subscribers].some((s) => s.active));
    if (hasSubs && !gqlUnsub && !disposed) {
      gqlUnsub = hooks.onGqlFetch(handleGqlFetch);
    } else if (!hasSubs && gqlUnsub) {
      gqlUnsub();
      gqlUnsub = null;
    }
  };

  const runInternalQuery = async <T = any>(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> => {
    const api = getApi();
    if (!api) {
      throw new Error('Catalog API client not configured');
    }
    const sig = `${query}\u0000${JSON.stringify(variables || {})}`;
    internalQueries.add(sig);
    try {
      return await api.query<T>(query, variables, { signal });
    } finally {
      internalQueries.delete(sig);
    }
  };

  const hydrateBucketIds = async (
    bucket: BucketRuntime,
    tree: SelectionTree,
    ids: readonly number[],
    opts?: { forceFresh?: boolean; signal?: AbortSignal }
  ): Promise<void> => {
    const uniqueIds = Array.from(
      new Set(ids.filter((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0))
    );
    if (uniqueIds.length === 0) return;

    const rows = await ensureRowsCache(bucket);
    const meta = await ensureMeta(bucket);
    const { mask: requiredMask } = maskForPaths(meta, listSelectionLeafPaths(tree));

    const targetIds = opts?.forceFresh
      ? uniqueIds
      : uniqueIds.filter((id) => {
          const row = bucket.pendingWrites.get(id) ?? rows.get(id);
          if (!row) return true;
          return (parseHexMask(row.mask) & requiredMask) !== requiredMask;
        });

    if (targetIds.length === 0) return;

    const sortedKey = `${[...targetIds].sort((a, b) => a - b).join(',')}:${listSelectionLeafPaths(tree).join(',')}`;
    const existingFlight = bucket.inFlightHydrates.get(sortedKey);
    if (existingFlight) {
      // Waiter-isolated abort: one caller aborting does not cancel the shared hydrate flight.
      await raceWithSignal(existingFlight, opts?.signal);
      return;
    }

    const flight = (async () => {
      const mergedQueryTree = mergeSelectionTrees([bucket.activeTree, tree]);
      const query = buildCatalogHydrateQuery(bucket.entity, mergedQueryTree);

      for (let i = 0; i < targetIds.length; i += PAGE_SIZE) {
        if (opts?.signal?.aborted || disposed) break;
        const chunk = targetIds.slice(i, i + PAGE_SIZE);
        const vars: Record<string, unknown> = {
          ids: chunk,
          perPage: chunk.length
        };
        if (bucket.entity === 'Media:ANIME') vars.type = 'ANIME';
        else if (bucket.entity === 'Media:MANGA') vars.type = 'MANGA';

        const data = await runInternalQuery<any>(query, vars, opts?.signal);
        const singleMap = new Map<CatalogEntity, SelectionTree>([[bucket.entity, mergedQueryTree]]);
        const extracted = extractCatalogEntitiesFromGql(query, vars, data, singleMap);
        if (extracted.length > 0) {
          await applyExtractedRecords(extracted, true);
        }
      }
    })();

    bucket.inFlightHydrates.set(sortedKey, flight);
    try {
      await raceWithSignal(flight, opts?.signal);
    } finally {
      if (bucket.inFlightHydrates.get(sortedKey) === flight) {
        bucket.inFlightHydrates.delete(sortedKey);
      }
    }
  };

  const compactBucket = async (bucket: BucketRuntime): Promise<boolean> => {
    const meta = await ensureMeta(bucket);
    if (!meta.compactionPending) return false;

    const rows = await ensureRowsCache(bucket);
    const hasActiveSubs = [...bucket.subscribers].some((s) => s.active);
    if (!hasActiveSubs) {
      await persistence.clearEntity(bucket.entity);
      bucket.rowsCache = new Map();
      bucket.meta = defaultMeta(bucket.entity);
      catalogLog.debug('Catalog cleared unsubscribed store:', bucket.entity);
      return true;
    }

    const changedRows: StoredCatalogRow[] = [];
    for (const [id, row] of rows.entries()) {
      const { data: nextData, pruned } = pruneDataToTree(row.data, bucket.activeTree);
      const oldMask = parseHexMask(row.mask);
      const nextMask = oldMask & bucket.activeMask;
      if (pruned || nextMask !== oldMask) {
        const updated: StoredCatalogRow = {
          ...row,
          data: nextData,
          mask: maskToHex(nextMask)
        };
        rows.set(id, updated);
        changedRows.push(updated);
      }
    }

    if (changedRows.length > 0) {
      await persistence.putRows(bucket.entity, changedRows);
    }

    const nextPathMap: Record<string, number> = {};
    for (const path of bucket.requiredPaths) {
      if (meta.pathToBit[path] !== undefined) {
        nextPathMap[path] = meta.pathToBit[path];
      }
    }
    meta.pathToBit = nextPathMap;
    meta.compactionPending = false;
    await persistence.saveMeta(meta);
    catalogLog.debug('Catalog compacted', bucket.entity, 'pruned rows:', changedRows.length);
    return changedRows.length > 0;
  };

  const effectiveSeedTop = (bucket: BucketRuntime): number => {
    let max = 0;
    for (const sub of bucket.subscribers) {
      if (sub.active && sub.seedTop > max) max = sub.seedTop;
    }
    return max;
  };

  const maintainBucket = async (bucket: BucketRuntime): Promise<'did-work' | 'did-network' | 'idle'> => {
    const meta = await ensureMeta(bucket);
    if (meta.compactionPending) {
      await compactBucket(bucket);
      return 'did-work';
    }

    if (bucket.subscribers.size === 0) return 'idle';
    if (!getApi() || !isOnline() || !isPageVisible()) return 'idle';

    const api = getApi()!;
    if (api.resumeAt() > nowFn()) return 'idle';

    const rows = await ensureRowsCache(bucket);
    const requiredMask = bucket.activeMask;

    if (requiredMask !== 0n && rows.size > 0) {
      const incompleteRows: StoredCatalogRow[] = [];
      for (const row of rows.values()) {
        if ((parseHexMask(row.mask) & requiredMask) !== requiredMask) {
          incompleteRows.push(row);
          if (incompleteRows.length >= PAGE_SIZE) break;
        }
      }
      if (incompleteRows.length > 0) {
        const missingTrees = incompleteRows.map((row) => {
          const coveredPaths = pathsCoveredByMask(meta, row.mask);
          const coveredTree = selectionTreeFromLeafPaths(coveredPaths);
          return diffSelectionTree(bucket.activeTree, coveredTree);
        });
        const batchMissingTree = mergeSelectionTrees(missingTrees);
        if (Object.keys(batchMissingTree).length > 0) {
          const ids = incompleteRows.map((r) => r.id);
          const query = buildCatalogHydrateQuery(bucket.entity, batchMissingTree);
          const vars: Record<string, unknown> = { ids, perPage: ids.length };
          if (bucket.entity === 'Media:ANIME') vars.type = 'ANIME';
          else if (bucket.entity === 'Media:MANGA') vars.type = 'MANGA';

          const data = await runInternalQuery<any>(query, vars);
          const singleMap = new Map<CatalogEntity, SelectionTree>([[bucket.entity, bucket.activeTree]]);
          const extracted = extractCatalogEntitiesFromGql(query, vars, data, singleMap);
          if (extracted.length > 0) {
            await applyExtractedRecords(extracted, true);
          }
          catalogLog.debug('Catalog backfilled', bucket.entity, 'ids:', ids.length, 'extracted:', extracted.length);
          return 'did-network';
        }
      }
    }

    const seedTop = SEEDABLE_ENTITIES.has(bucket.entity) ? effectiveSeedTop(bucket) : 0;
    if (seedTop > 0 && !meta.seedFloorReached && rows.size < seedTop) {
      const maxPages = Math.ceil(seedTop / PAGE_SIZE);
      if (meta.nextSeedPage <= maxPages) {
        const page = meta.nextSeedPage;
        const query = buildCatalogPageQuery(bucket.entity, bucket.activeTree);
        const vars: Record<string, unknown> = {
          page,
          perPage: PAGE_SIZE,
          sort: bucket.entity === 'Character' || bucket.entity === 'Staff' ? 'FAVOURITES_DESC' : 'POPULARITY_DESC'
        };
        if (bucket.entity === 'Media:ANIME') vars.type = 'ANIME';
        else if (bucket.entity === 'Media:MANGA') vars.type = 'MANGA';

        const data = await runInternalQuery<any>(query, vars);
        const singleMap = new Map<CatalogEntity, SelectionTree>([[bucket.entity, bucket.activeTree]]);
        const extracted = extractCatalogEntitiesFromGql(query, vars, data, singleMap);
        if (extracted.length > 0) {
          await applyExtractedRecords(extracted, true);
        }
        const hasNextPage = Boolean(data?.Page?.pageInfo?.hasNextPage);
        meta.nextSeedPage = page + 1;
        if (!hasNextPage || page >= maxPages || extracted.length === 0) {
          meta.seedFloorReached = true;
        }
        await persistence.saveMeta(meta);
        catalogLog.debug(
          'Catalog seed',
          bucket.entity,
          `page ${page}/${maxPages}`,
          'extracted:',
          extracted.length,
          'totalRows:',
          rows.size
        );
        return 'did-network';
      } else {
        meta.seedFloorReached = true;
        await persistence.saveMeta(meta);
      }
    }

    const now = nowFn();
    if (SEEDABLE_ENTITIES.has(bucket.entity) && now - meta.lastDeltaAt >= DELTA_INTERVAL_MS) {
      const query = buildCatalogPageQuery(bucket.entity, bucket.activeTree);
      const vars: Record<string, unknown> = {
        page: 1,
        perPage: PAGE_SIZE,
        sort: 'ID_DESC'
      };
      if (bucket.entity === 'Media:ANIME') vars.type = 'ANIME';
      else if (bucket.entity === 'Media:MANGA') vars.type = 'MANGA';

      const data = await runInternalQuery<any>(query, vars);
      const singleMap = new Map<CatalogEntity, SelectionTree>([[bucket.entity, bucket.activeTree]]);
      const extracted = extractCatalogEntitiesFromGql(query, vars, data, singleMap);
      if (extracted.length > 0) {
        await applyExtractedRecords(extracted, true);
      }
      meta.lastDeltaAt = now;
      await persistence.saveMeta(meta);
      return 'did-network';
    }

    if (rows.size > 0 && now - bucket.lastRefreshScanAt >= 60_000) {
      bucket.lastRefreshScanAt = now;
      const staleCandidates: { row: StoredCatalogRow; priority: number }[] = [];
      for (const row of rows.values()) {
        const isLiveMedia = row.status === 'RELEASING' || row.status === 'NOT_YET_RELEASED';
        const ttl = isLiveMedia ? STALE_ACTIVE_TTL_MS : STALE_ARCHIVE_TTL_MS;
        const age = now - row.updatedAt;
        if (age >= ttl) {
          // Prioritize actively airing/upcoming media over completed archive entries.
          staleCandidates.push({
            row,
            priority: (isLiveMedia ? 1_000_000_000 : 0) + age
          });
        }
      }
      if (staleCandidates.length > 0) {
        staleCandidates.sort((a, b) => b.priority - a.priority);
        const batchIds = staleCandidates.slice(0, PAGE_SIZE).map((c) => c.row.id);
        await hydrateBucketIds(bucket, bucket.activeTree, batchIds, { forceFresh: true });
        return 'did-network';
      }
    }

    return 'idle';
  };

  let nextMaintEntityIdx = 0;

  const runMaintenanceCycle = async (): Promise<void> => {
    if (disposed || maintRunning) return;
    maintRunning = true;
    try {
      const total = ALL_ENTITIES.length;
      for (let offset = 0; offset < total; offset++) {
        if (disposed) break;
        const idx = (nextMaintEntityIdx + offset) % total;
        const entity = ALL_ENTITIES[idx];
        const bucket = buckets.get(entity);
        if (!bucket) continue;
        const outcome = await maintainBucket(bucket);
        if (outcome === 'did-network' || outcome === 'did-work') {
          nextMaintEntityIdx = (idx + 1) % total;
          if (outcome === 'did-network') break;
        }
      }
    } catch (err) {
      catalogLog.debug('Catalog maintenance step skipped:', err);
    } finally {
      maintRunning = false;
    }
  };

  const scheduleMaintenance = (delayMs: number): void => {
    if (disposed || maintTimer !== null) return;
    const hasWork = [...buckets.values()].some(
      (b) => b.subscribers.size > 0 || Boolean(b.meta?.compactionPending)
    );
    if (!hasWork) return;

    maintTimer = setTimeout(() => {
      maintTimer = null;
      void runMaintenanceCycle().then(() => {
        if (disposed) return;
        const api = getApi();
        const resumeDelay = api ? Math.max(0, api.resumeAt() - nowFn()) : 0;
        const hasPendingWork = [...buckets.values()].some((b) => {
          if (b.meta?.compactionPending) return true;
          if (b.subscribers.size === 0) return false;
          const seedTop = SEEDABLE_ENTITIES.has(b.entity) ? effectiveSeedTop(b) : 0;
          if (seedTop > 0 && !b.meta?.seedFloorReached && (b.rowsCache?.size ?? 0) < seedTop) return true;
          if (b.rowsCache && b.activeMask !== 0n) {
            for (const row of b.rowsCache.values()) {
              if ((parseHexMask(row.mask) & b.activeMask) !== b.activeMask) return true;
            }
          }
          return false;
        });
        if (hasPendingWork) {
          scheduleMaintenance(Math.max(maintStepMs, resumeDelay));
        }
      });
    }, delayMs);
  };

  const subscribe = <K extends CatalogEntity, const S extends CatalogSelectionFor<CatalogSchemaMap[K]>>(
    entity: K,
    select: S,
    opts?: CatalogSubscribeOptions
  ): CatalogHandle<any> => {
    if (disposed) {
      throw new Error('Catalog engine disposed');
    }
    const normalizedTree = normalizeCatalogSelection(entity, select);
    const leafPaths = listSelectionLeafPaths(normalizedTree);
    const seedTop = typeof opts?.seedTop === 'number' && opts.seedTop > 0 ? Math.floor(opts.seedTop) : 0;

    const bucket = getBucket(entity);
    const sub: SubscriberRecord = {
      id: nextSubId++,
      entity,
      tree: normalizedTree,
      leafPaths,
      seedTop,
      active: true,
      updateListeners: new Set()
    };

    bucket.subscribers.add(sub);
    catalogLog.debug('Catalog subscribed:', entity, 'seedTop:', seedTop, 'fields:', leafPaths.length);
    void recomputeBucket(bucket, false).then(() => {
      scheduleMaintenance(maintInitialMs);
    });
    syncGqlListener();

    const getAll = async (callOpts?: { signal?: AbortSignal }) => {
      if (callOpts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const rows = await ensureRowsCache(bucket);
      const out: any[] = [];
      for (const row of rows.values()) {
        out.push(projectRecordToTree(row.id, row.data, sub.tree));
      }
      return out;
    };

    const getByIds = async (ids: readonly number[], callOpts?: { signal?: AbortSignal }) => {
      if (callOpts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const rows = await ensureRowsCache(bucket);
      const out: any[] = [];
      for (const id of ids) {
        const row = rows.get(id);
        if (row) out.push(projectRecordToTree(row.id, row.data, sub.tree));
      }
      return out;
    };

    const hydrate = async (
      ids: readonly number[],
      callOpts?: { forceFresh?: boolean; signal?: AbortSignal }
    ) => {
      await hydrateBucketIds(bucket, sub.tree, ids, callOpts);
      return getByIds(ids, callOpts);
    };

    const getStats = async (): Promise<CatalogStats> => {
      const meta = await ensureMeta(bucket);
      const rows = await ensureRowsCache(bucket);
      const { mask: subMask } = maskForPaths(meta, sub.leafPaths);
      let completeCount = 0;
      for (const row of rows.values()) {
        if ((parseHexMask(row.mask) & subMask) === subMask) {
          completeCount++;
        }
      }
      return {
        entity,
        count: rows.size,
        completeCount,
        seedTop: effectiveSeedTop(bucket),
        seedFloorReached: meta.seedFloorReached,
        maxSeenId: meta.maxSeenId,
        nextSeedPage: meta.nextSeedPage,
        compactionPending: meta.compactionPending
      };
    };

    const onUpdate = (cb: () => void): CleanupFn => {
      if (!sub.active) return () => {};
      sub.updateListeners.add(cb);
      return () => {
        sub.updateListeners.delete(cb);
      };
    };

    const clear = async (): Promise<void> => {
      bucket.pendingWrites.clear();
      if (bucket.flushTimer !== null) {
        clearTimeout(bucket.flushTimer);
        bucket.flushTimer = null;
      }
      await persistence.clearEntity(entity);
      bucket.rowsCache = new Map();
      bucket.meta = defaultMeta(entity);
      bucket.metaLoaded = null;
      bucket.rowsLoaded = null;
      await recomputeBucket(bucket, false);
      notifyBucketUpdate(bucket);
      scheduleMaintenance(maintInitialMs);
    };

    const unsubscribe = (): void => {
      if (!sub.active) return;
      sub.active = false;
      sub.updateListeners.clear();
      bucket.subscribers.delete(sub);
      syncGqlListener();
      void recomputeBucket(bucket, true).then(() => {
        if (!disposed) scheduleMaintenance(maintInitialMs);
      });
    };

    return {
      entity,
      getAll,
      getByIds,
      hydrate,
      getStats,
      onUpdate,
      clear,
      unsubscribe
    };
  };

  return {
    subscribe,
    configure(opts) {
      if (opts.getApi) getApi = opts.getApi;
    },
    runMaintenanceCycle,
    async flushAll() {
      for (const bucket of buckets.values()) {
        await flushBucket(bucket);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (maintTimer !== null) {
        clearTimeout(maintTimer);
        maintTimer = null;
      }
      if (gqlUnsub) {
        gqlUnsub();
        gqlUnsub = null;
      }
      for (const bucket of buckets.values()) {
        if (bucket.flushTimer !== null) {
          clearTimeout(bucket.flushTimer);
          bucket.flushTimer = null;
        }
        for (const sub of bucket.subscribers) {
          sub.active = false;
          sub.updateListeners.clear();
        }
        bucket.subscribers.clear();
      }
      activeTrees.clear();
      persistence.close();
    }
  };
}

/** Shared singleton catalog engine used by `ctx.catalog` across all modules. */
export const CoreCatalog = createCatalogEngine();
