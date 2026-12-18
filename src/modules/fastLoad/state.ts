import { unsafeWindow } from 'vite-plugin-monkey/dist/client';
import type { AniListSession, ChannelLogger, CoreHooksApi, Logger, StorageScope } from '../../types';
import { stats, attempt } from './config';

// Target the page realm (`unsafeWindow`) when sandboxed so patches to `fetch`,
// `Worker`, `MutationObserver`, and reads of `__NUXT__` hit AniList's actual globals.
/** Page-realm window reference (falls back to `window` outside userscript sandboxes). */
export const win = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window) as any;
/** Document belonging to the page-realm window. */
export const doc: Document = win.document;

export let coreHooks: CoreHooksApi | null = null;
export function setCoreHooks(hooks: CoreHooksApi | null): void {
  coreHooks = hooks;
}

export let coreSession: AniListSession | null = null;
export function setCoreSession(session: AniListSession | null): void {
  coreSession = session;
}

export let coreStorage: StorageScope | null = null;
export function setCoreStorage(storage: StorageScope | null): void {
  coreStorage = storage;
}

export let fastLoadLog: Logger<true> | null = null;
export let fastLoadRpcLog: ChannelLogger<true> | null = null;
export function setFastLoadLogs(log: Logger<true> | null, rpc: ChannelLogger<true> | null): void {
  fastLoadLog = log;
  fastLoadRpcLog = rpc;
}

/** Callbacks invoked on SPA route changes bridged from `ctx.onNav`. */
export const navListeners: Array<() => void> = [];
/**
 * Registers a callback to run on SPA navigation.
 * @param fn Callback invoked when the route changes.
 * @returns New length of `navListeners`.
 */
export const onNav = (fn: () => void) => navListeners.push(fn);

/** Bidirectional username (lowercase) <-> numeric userId lookup populated from API/RPC traffic. */
export const userMap = new Map<string, number>();
/** Reverse lookup from numeric userId to lowercase username. */
export const idToUserMap = new Map<number, string>();

/** In-memory GraphQL response snapshot store keyed by `buildQueryCacheKey('gql', ...)`. */
export const store = new Map<string, { time: number; size: number; snap: any }>();
/** In-flight GraphQL fetch promises keyed by cache key for concurrent request deduplication. */
export const inflight = new Map<string, Promise<any>>();
/** Approximate total byte size of buffered responses currently held in `store`. */
export let bytes = 0;
// Monotonic cache generation: prevents in-flight network/worker responses started before
// a mutation or reset from writing stale snapshots back into RAM after completion.
/** Monotonic generation counter for the HTTP GraphQL cache. */
export let epoch = 0;
/** Epoch timestamp (ms) until which auto-prefetching pauses after an HTTP 429 response. */
export let pausedUntil = 0;
/** Minimum timestamp (ms) a cached entry must have to be served as fresh. */
export let freshFloor = 0;
/** Most recently observed `Bearer ...` authorization header for worker/route replay. */
export let lastAuth = '';

/**
 * Updates the tracked byte count of `store`.
 * @param val New total byte count.
 */
export function setBytes(val: number) { bytes = val; }
/** Advances `epoch` to prevent older in-flight fetches from committing to `store`. */
export function incEpoch() { epoch++; }
/**
 * Sets the rate-limit backoff deadline.
 * @param val Epoch timestamp in ms until which prefetching pauses.
 */
export function setPausedUntil(val: number) { pausedUntil = val; }
/**
 * Raises the freshness floor timestamp so older RAM entries are treated as stale.
 * @param val Epoch timestamp in ms.
 */
export function setFreshFloor(val: number) { freshFloor = val; }
/**
 * Records the latest `Authorization` header observed on page traffic.
 * @param val Raw `Authorization` header value.
 */
export function setLastAuth(val: string) { lastAuth = val; }
/** Clears the cached `Authorization` header. */
export function clearLastAuth() { lastAuth = ''; }

/** In-memory Worker RPC response cache keyed by `buildQueryCacheKey('rpc', ...)`. */
export const rpcCache = new Map<string, { time: number; msg: any }>();
/** In-flight worker prefetch handles keyed by RPC key and `MediaListCollection` aliases. */
export const rpcInflight = new Map<string, {
  promise: Promise<any>;
  resolve: (val: any) => void;
  reject: (err: any) => void;
}>();
/** Monotonic generation counter for `rpcCache` invalidation. */
export let rpcEpoch = 0;
/** Advances `rpcEpoch` to prevent older in-flight RPC replies from caching. */
export function incRpcEpoch() { rpcEpoch++; }

const rpcClearListeners = new Set<() => void>();
/**
 * Registers a listener invoked whenever RPC caches are cleared.
 * @param fn Cleanup/invalidation callback.
 */
export function onRpcClear(fn: () => void): void {
  rpcClearListeners.add(fn);
}

const cacheClearListeners = new Set<() => void>();
/**
 * Registers a listener invoked whenever all FastLoad caches are cleared.
 * @param fn Cleanup/invalidation callback.
 */
export function onCacheClear(fn: () => void): void {
  cacheClearListeners.add(fn);
}

/** Clears the HTTP GraphQL RAM cache and advances `epoch`. */
export const clearAll = () => {
  epoch++;
  store.clear();
  inflight.clear();
  bytes = 0;
};

/** Clears the Worker RPC cache, advances `rpcEpoch`, and bumps `freshFloor`. */
export const clearRpc = () => {
  rpcEpoch++;
  freshFloor = Date.now();
  rpcCache.clear();
  rpcInflight.clear();
  for (const fn of rpcClearListeners) attempt(fn);
};

/** Clears both HTTP GraphQL and Worker RPC caches and notifies subscribers. */
export const clearGlobalCache = () => {
  clearAll();
  clearRpc();
  for (const fn of cacheClearListeners) attempt(fn);
};

/** Resets all in-memory FastLoad runtime state on module disposal without wiping persisted storage. */
export function resetRuntimeState(): void {
  clearGlobalCache();
  userMap.clear();
  idToUserMap.clear();
  pausedUntil = 0;
  freshFloor = 0;
  lastAuth = '';
}

/**
 * Records a username <-> userId mapping in RAM and persists up to 300 entries in `coreStorage`.
 * @param name AniList username (stored lowercase).
 * @param id Positive numeric AniList user ID.
 */
export function rememberUser(name: string, id: number) {
  if (!name || !id || typeof id !== 'number') return;
  const normName = String(name).trim().toLowerCase();
  if (!normName) return;
  userMap.set(normName, id);
  idToUserMap.set(id, normName);
  attempt(() => {
    const raw = coreStorage?.get<any>('userMap', null);
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const stored = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
    if (stored[normName] !== id) {
      stored[normName] = id;
      const keys = Object.keys(stored);
      // Cap persisted map size by evicting the oldest insertion key.
      if (keys.length > 300) delete stored[keys[0]];
      coreStorage?.set('userMap', stored);
    }
  });
}

/** Hydrates in-memory `userMap` and `idToUserMap` from persisted `coreStorage`. */
export function initUserMap() {
  attempt(() => {
    const raw = coreStorage?.get<any>('userMap', null);
    const stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!stored || typeof stored !== 'object') return;
    for (const [k, v] of Object.entries(stored)) {
      if (typeof v === 'number' && v > 0) {
        userMap.set(k.toLowerCase(), v);
        idToUserMap.set(v, k.toLowerCase());
      }
    }
  });
}

/**
 * Resolves the signed-in viewer identity from `__NUXT__`, falling back to
 * `coreSession` hints and finally the navbar profile link before SPA hydration finishes.
 * @returns Object containing `id` (`0` if unknown) and `name` (`''` if unknown).
 */
export function getViewerFromWindow(): { id: number; name: string } {
  const res = { id: 0, name: '' };
  attempt(() => {
    const nuxt = win.__NUXT__;
    const user = nuxt?.state?.auth?.user || nuxt?.state?.user;
    if (user) {
      if (typeof user.id === 'number' && user.id > 0) res.id = user.id;
      if (typeof user.name === 'string' && user.name) res.name = user.name;
    }
  });
  if (!res.id || !res.name) {
    const snap = coreSession?.peek();
    if (!res.id && snap?.userId) res.id = snap.userId;
    if (!res.name && snap?.username) res.name = snap.username;
  }
  if (!res.name && doc) {
    const href = doc
      .querySelector('nav a[href^="/user/"], .nav-wrap a[href^="/user/"], .nav a[href^="/user/"]')
      ?.getAttribute('href');
    const m = href?.match(/^\/user\/([^/?#]+)/);
    if (m) {
      try {
        res.name = decodeURIComponent(m[1]);
      } catch {}
    }
  }
  return res;
}

/**
 * Reads the current viewer's username from `getViewerFromWindow`.
 * @returns Viewer username if known, otherwise `null`.
 */
export function getLocalUsername(): string | null {
  return getViewerFromWindow().name || null;
}

/** Exposes FastLoad inspection and cache-clearing handles on the page window. */
export function registerGlobalBridges() {
  win.__ALFL_STATS__ = stats;
  win.__ALFL_CLEAR__ = clearGlobalCache;
  win.__ALFL_GQL_STORE__ = store;
  win.__ALFL_RPC_CACHE__ = rpcCache;
  win.__ALFL_RPC_INFLIGHT__ = rpcInflight;
  win.__ALFL_USER_MAP__ = userMap;
  win.__ALFL_ID_MAP__ = idToUserMap;
}

/** Removes FastLoad page-window handles only if they still reference this instance's objects. */
export function unregisterGlobalBridges() {
  if (win.__ALFL_STATS__ === stats) delete win.__ALFL_STATS__;
  if (win.__ALFL_CLEAR__ === clearGlobalCache) delete win.__ALFL_CLEAR__;
  if (win.__ALFL_GQL_STORE__ === store) delete win.__ALFL_GQL_STORE__;
  if (win.__ALFL_RPC_CACHE__ === rpcCache) delete win.__ALFL_RPC_CACHE__;
  if (win.__ALFL_RPC_INFLIGHT__ === rpcInflight) delete win.__ALFL_RPC_INFLIGHT__;
  if (win.__ALFL_USER_MAP__ === userMap) delete win.__ALFL_USER_MAP__;
  if (win.__ALFL_ID_MAP__ === idToUserMap) delete win.__ALFL_ID_MAP__;
}