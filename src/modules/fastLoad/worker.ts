import type { CleanupFn, GqlFetchEvent } from '../../types';
import {
  extractRpcPayloadData,
  isSearchCandidateRpc,
  patchRpcResultWithGqlData
} from '../../utils/rpcPayload';
import {
  win,
  coreHooks,
  coreSession,
  coreStorage,
  fastLoadRpcLog,
  rpcCache,
  rpcInflight,
  rpcEpoch,
  freshFloor,
  userMap,
  idToUserMap,
  rememberUser,
  clearGlobalCache,
  lastAuth,
  setLastAuth,
  clearLastAuth,
  onRpcClear
} from './state';
import { CFG, stats, attempt } from './config';
import {
  MEDIA_LIST_TTL_MS,
  getQueryTtl,
  isUnfilteredMediaListQuery,
  resolveMediaListQuery,
  isMutation,
  isVolatile,
  buildQueryCacheKey,
  hashMediaListSelection,
  stripGqlCommentsAndStrings,
  isRpcBlocked
} from './helpers';

// Supplemental MediaListCollection queries fetch extra fields (genres/tags) without `title`;
// never let them overwrite `rpc:listTpl:v2`, which must retain full list entry/title fields.
function isSupplementalMediaListQuery(queryStr: string): boolean {
  const stripped = stripGqlCommentsAndStrings(queryStr);
  return !/\btitle\b/.test(stripped) && /\b(?:genres|countryOfOrigin|tags|startedAt|completedAt)\b/.test(stripped);
}

export { lastAuth, clearLastAuth };

/** Metadata captured from a non-list Worker RPC fetch for route learning and prefetching. */
export interface RpcRouteCapture {
  endpoint: string;
  query: string;
  variables: Record<string, any>;
  headers: Record<string, string>;
  auth: boolean;
  options?: any;
}

/** Tracks pending RPC `fetch` requests per Worker instance so `onIn` can cache and emit hooks. */
export const workerPending = new WeakMap<
  object,
  Map<
    string,
    {
      key: string | null;
      mutation: boolean;
      epoch?: number;
      extraKeys?: string[];
      staleMsg?: any;
      expectedPageId?: string;
      url?: string;
      query?: string;
      variables?: Record<string, any>;
      operationName?: string;
    }
  >
>();
/** Workers that already have our `onIn` message listener attached. */
export const watched = new WeakSet<object>();
/** Synthetic RPC message objects dispatched by FastLoad so `onIn` skips re-processing them. */
export const bypassWorkerMessages = new WeakSet<object>();
/** Captured URL of AniList's application Web Worker script. */
export let workerUrl: string | null = null;
/** `WorkerOptions` captured when AniList instantiates its Web Worker. */
export let workerOpts: any;
/** Native page-realm `Worker` constructor saved before hooking. */
export let WorkerCtor: any = null;

let workerDisposed = false;
let activeYielded: (() => boolean) | null = null;
const activePrefetchCleanups = new Set<() => void>();

const isWorkerInactive = (yielded?: () => boolean): boolean =>
  workerDisposed || Boolean(yielded?.()) || Boolean(activeYielded?.());

const RPC_MAX_ENTRIES = 64;
const PREFETCH_COOLDOWN_MS = 60_000;
const PREFETCH_KEYS_MAX = 200;
let prefetchSeq = 0;

function isTransientRpcError(err: any): boolean {
  if (err == null) return false;
  const status = typeof err === 'object' ? Number(err.status ?? err.statusCode) : NaN;
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (status >= 400 && status < 500) return false;
  const msg = String(typeof err === 'string' ? err : err?.message ?? err?.error ?? err).toLowerCase();
  // Never mask definitive client, auth, or not-found errors with stale cached data.
  if (/\b(?:401|403|404|not found|unauthorized|forbidden|private|invalid|validation)\b/.test(msg)) {
    return false;
  }
  return /\b(?:429|5\d\d|too many requests|rate.?limit|timeout|timed out|network|failed to fetch|internal server|bad gateway|service unavailable|gateway timeout)\b/.test(
    msg
  );
}

const clone = (v: any) => {
  try {
    return (win.structuredClone || structuredClone)(v);
  } catch {
    return JSON.parse(JSON.stringify(v));
  }
};

/**
 * Resolves AniList's worker script URL from runtime capture, PerformanceResourceTiming, or storage.
 * @returns Resolved worker script URL, or `null` if unknown.
 */
export const findWorkerUrl = (): string | null =>
  workerUrl ||
  (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
    .map((e) => e.name)
    .find((n) => /\.worker\.js(?:\?|$)/.test(n)) ||
  attempt(() => coreStorage?.get<string | null>('workerUrl', null)) ||
  null;

/**
 * Checks whether a worker message is an AniList GraphQL `RPC` `fetch` call.
 * @param d Posted worker message payload.
 * @returns `true` when `d` matches the RPC `fetch` message shape.
 */
export const isRpcFetch = (d: any) =>
  !!d && d.type === 'RPC' && d.method === 'fetch' && Array.isArray(d.params) && typeof d.params[1] === 'string';

/**
 * Computes the symmetric `rpc:` cache key for a Worker RPC `fetch` `params` tuple.
 * @param params `[endpoint, query, variables, headers]` tuple from the RPC message.
 * @returns Canonical cache key string prefixed with `'rpc'`.
 */
export const rpcKey = (params: any[]) => {
  const [endpoint, query, variables, headers, options] = params;
  const auth = String(headers?.Authorization ?? headers?.authorization ?? '');
  const base = buildQueryCacheKey('rpc', endpoint, query, variables, auth);
  const pageId = typeof options?.page?.id === 'string' ? options.page.id : '';
  // Isolate non-list RPC entries by AniList's normalizr `options.page.id` so distinct page keys never collide.
  return pageId && !base.startsWith('rpc:MediaListCollection:') ? `${base}\u0001${pageId}` : base;
};

function hasPageIdMismatch(expectedPageId: string | undefined, result: any): boolean {
  return Boolean(expectedPageId && typeof result?.result === 'string' && result.result !== expectedPageId);
}

function hasMediaListNextChunk(res: any): boolean {
  if (!res || typeof res !== 'object') return false;
  return (
    res.hasNextChunk === true ||
    res.MediaListCollection?.hasNextChunk === true ||
    res.data?.MediaListCollection?.hasNextChunk === true
  );
}

/**
 * Populates `userMap` from normalized/raw RPC results and forwards `Viewer` identity
 * to `coreSession.recordHint` (never recording non-Viewer `User` profiles as the viewer).
 * @param res Raw or normalized RPC response payload to scan.
 */
export function extractUsersFromRpcResult(res: any) {
  if (!res || typeof res !== 'object') return;
  attempt(() => {
    const scanUsers = (obj: any, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 5) return;
      if (
        typeof obj.name === 'string' &&
        obj.avatar &&
        obj.id &&
        (typeof obj.id === 'number' || /^\d+$/.test(String(obj.id)))
      ) {
        rememberUser(String(obj.name), Number(obj.id));
      }
      for (const v of Object.values(obj)) {
        if (v && typeof v === 'object') scanUsers(v, depth + 1);
      }
    };
    scanUsers(res);

    const viewer = res.Viewer || res.data?.Viewer;
    if (viewer && (viewer.id || viewer.name)) {
      if (viewer.id && viewer.name) {
        rememberUser(String(viewer.name), Number(viewer.id));
      }
      coreSession?.recordHint({
        userId: viewer.id ? Number(viewer.id) : undefined,
        username: viewer.name ? String(viewer.name) : undefined
      });
    }
    const user = res.User || res.data?.User || res.MediaListCollection?.user || res.data?.MediaListCollection?.user;
    if (user && user.id && user.name) {
      rememberUser(String(user.name), Number(user.id));
    }
  });
}

function attachWatchedWorker(w: any): void {
  if (!w || typeof w !== 'object' || watched.has(w)) return;
  watched.add(w);
  try {
    // Re-assign `onmessage` after registering `onIn` so `onIn` runs first in listener order
    // and can call `stopImmediatePropagation()` when async GQL interceptors rewrite a reply.
    const prevOnMsg = typeof w.onmessage === 'function' ? w.onmessage : null;
    if (prevOnMsg) {
      w.onmessage = null;
      w.addEventListener('message', onIn);
      w.onmessage = prevOnMsg;
    } else {
      w.addEventListener('message', onIn);
    }
  } catch {
    try {
      w.addEventListener?.('message', onIn);
    } catch {}
  }
}

function dispatchWorkerMessage(worker: any, msg: any): void {
  // Mark synthetic message objects so `onIn` ignores our own re-dispatched replies.
  if (msg && typeof msg === 'object') {
    bypassWorkerMessages.add(msg);
  }
  const MessageEventCtor = win.MessageEvent || MessageEvent;
  try {
    worker.dispatchEvent(new MessageEventCtor('message', { data: msg }));
  } catch {
    const ev: any = (win.document || document).createEvent('Event');
    ev.initEvent('message', false, false);
    ev.data = msg;
    worker.dispatchEvent(ev);
  }
}

/**
 * Emits `GqlFetchEvent` response telemetry and, for search-candidate RPC replies when
 * `CoreHooks` GQL interceptors are registered, halts native listener delivery so async
 * interceptors can patch the normalized normalizr payload before re-dispatching.
 * @param worker Target Web Worker instance.
 * @param replyMsg RPC reply message payload.
 * @param meta Request metadata (`url`, `query`, `variables`, optional `operationName`).
 * @param evToStop Incoming `MessageEvent` whose propagation is stopped when intercepting.
 * @returns `true` if delivery was intercepted for async patching.
 */
function deliverWorkerReplyWithHooks(
  worker: any,
  replyMsg: any,
  meta: { url: string; query: string; variables: Record<string, any>; operationName?: string },
  evToStop?: MessageEvent
): boolean {
  const hasInterceptors = Boolean(coreHooks?.hasGqlInterceptors());
  const hasListeners = Boolean(coreHooks?.hasGqlFetchSubscribers());
  if ((!hasInterceptors && !hasListeners) || !meta.query) {
    return false;
  }

  const errors: GqlFetchEvent['errors'] =
    replyMsg.error != null
      ? [{ message: String(replyMsg.error) }]
      : Array.isArray(replyMsg.result?.errors)
      ? replyMsg.result.errors
      : undefined;
  const extracted =
    replyMsg.error == null
      ? extractRpcPayloadData(replyMsg.result, meta.query)
      : { gqlData: undefined, isNormalized: false };
  const shouldIntercept =
    hasInterceptors &&
    replyMsg.error == null &&
    extracted.gqlData !== undefined &&
    isSearchCandidateRpc(meta.query, meta.variables);

  if (shouldIntercept) {
    evToStop?.stopImmediatePropagation();
    void (async () => {
      let finalData = extracted.gqlData;
      let finalErrors = errors;
      let outMsg: any = replyMsg;
      try {
        const patched = await coreHooks!.applyGqlInterceptors({
          url: meta.url,
          query: meta.query,
          variables: meta.variables,
          operationName: meta.operationName,
          status: 200,
          ok: true,
          data: extracted.gqlData,
          errors
        });
        if (patched) {
          if (patched.data !== undefined) finalData = patched.data;
          if (patched.errors !== undefined) finalErrors = patched.errors;
          const patchedResult = patchRpcResultWithGqlData(replyMsg.result, finalData, extracted);
          outMsg = { ...replyMsg, result: patchedResult };
        }
      } catch (e) {
        fastLoadRpcLog?.debug('Worker RPC interceptor failed:', e);
      }

      if (hasListeners) {
        coreHooks!.emitGqlFetch({
          phase: 'response',
          url: meta.url,
          query: meta.query,
          variables: meta.variables,
          operationName: meta.operationName,
          status: replyMsg.error == null ? 200 : 500,
          ok: replyMsg.error == null,
          data: finalData,
          errors: finalErrors
        });
      }

      dispatchWorkerMessage(worker, outMsg);
    })();
    return true;
  }

  if (hasListeners) {
    coreHooks!.emitGqlFetch({
      phase: 'response',
      url: meta.url,
      query: meta.query,
      variables: meta.variables,
      operationName: meta.operationName,
      status: replyMsg.error == null ? 200 : 500,
      ok: replyMsg.error == null,
      data: extracted.gqlData,
      errors
    });
  }
  return false;
}

/**
 * Worker `message` listener that caches non-chunked RPC replies, clears on mutations, and runs hooks.
 * @param ev Incoming worker `MessageEvent`.
 */
export const onIn = function (this: any, ev: MessageEvent) {
  if (isWorkerInactive()) return;
  const d: any = ev.data;
  if (!d || d.type !== 'RPC') return;
  if (typeof d === 'object' && bypassWorkerMessages.has(d)) return;
  const id = String(d.id);
  const worker = (ev.currentTarget || ev.target || this) as any;
  const pMap = workerPending.get(worker);
  if (!pMap) return;
  const p = pMap.get(id);
  if (!p) return;
  pMap.delete(id);
  fastLoadRpcLog?.debug('IN', id, Object.keys(d));
  if (d.result) {
    extractUsersFromRpcResult(d.result);
  }
  if (p.mutation) {
    if (coreHooks?.hasGqlFetchSubscribers() && p.query) {
      coreHooks.emitGqlFetch({
        phase: 'response',
        url: p.url || '/graphql',
        query: p.query,
        variables: p.variables || {},
        operationName: p.operationName,
        status: d.error == null ? 200 : 500,
        ok: d.error == null,
        data: d.result?.data ?? d.result,
        errors:
          d.error != null
            ? [{ message: String(d.error) }]
            : Array.isArray(d.result?.errors)
            ? d.result.errors
            : undefined
      });
    }
    return clearGlobalCache();
  }
  if (d.error != null && p.epoch === rpcEpoch && p.staleMsg && isTransientRpcError(d.error)) {
    stats.staleServed++;
    fastLoadRpcLog?.debug('Serving stale RPC fallback on transient error:', d.error);
    const fallbackMsg = { ...clone(p.staleMsg), id: d.id };
    ev.stopImmediatePropagation();
    if (
      !p.query ||
      !deliverWorkerReplyWithHooks(worker, fallbackMsg, {
        url: p.url || '/graphql',
        query: p.query,
        variables: p.variables || {},
        operationName: p.operationName
      })
    ) {
      dispatchWorkerMessage(worker, fallbackMsg);
    }
    return;
  }
  if (p.key && d.error == null && p.epoch === rpcEpoch) {
    attempt(() => {
      const hasNextChunk = hasMediaListNextChunk(d.result);
      const unfilteredMlcMatch = p.key?.match(/^rpc:MediaListCollection:([A-Z]+):([^:]+):\{\}(?::([a-z0-9]+))?$/i);
      // Do not cache partial chunked responses under canonical unfiltered keys.
      if (unfilteredMlcMatch && hasNextChunk) {
        return;
      }
      if (hasPageIdMismatch(p.expectedPageId, d.result)) {
        fastLoadRpcLog?.debug('Skipped caching mismatched page ID:', p.expectedPageId, d.result?.result);
        return;
      }

      const cached = { time: Date.now(), msg: clone(d) };
      let moreKeys: string[] = [];
      const mlcUser = d.result?.MediaListCollection?.user || d.result?.data?.MediaListCollection?.user;
      const uid = mlcUser?.id ? Number(mlcUser.id) : undefined;
      const uname = mlcUser?.name ? String(mlcUser.name) : undefined;
      if (uid && uname) {
        rememberUser(uname, uid);
      }
      if (unfilteredMlcMatch && !hasNextChunk) {
        const type = unfilteredMlcMatch[1];
        const target = unfilteredMlcMatch[2];
        const selHash = unfilteredMlcMatch[3];
        const isNumeric = /^\d+$/.test(target);
        const resolvedUserId = isNumeric ? Number(target) : uid || userMap.get(target.toLowerCase());
        const resolvedUserName = !isNumeric ? target : uname || (resolvedUserId ? idToUserMap.get(resolvedUserId) : undefined);
        moreKeys = getMediaListKeys(type, resolvedUserId, resolvedUserName, selHash);
      }
      const keysToSet = [...new Set([p.key!, ...(p.extraKeys || []), ...moreKeys])];
      for (const k of keysToSet) {
        rpcCache.delete(k);
        rpcCache.set(k, cached);
      }
      while (rpcCache.size > RPC_MAX_ENTRIES) rpcCache.delete(rpcCache.keys().next().value as string);
    });
  }
  if (p.query) {
    deliverWorkerReplyWithHooks(
      worker,
      d,
      {
        url: p.url || '/graphql',
        query: p.query,
        variables: p.variables || {},
        operationName: p.operationName
      },
      ev
    );
  }
};

/**
 * Generates all equivalent `rpc:MediaListCollection` cache keys across `userId` and lowercase `userName` aliases.
 * @param type Media list type (`'ANIME'` or `'MANGA'`).
 * @param userId Optional numeric user ID.
 * @param userName Optional username.
 * @param selHash Optional selection hash suffix from `hashMediaListSelection`.
 * @returns Deduplicated array of matching RPC cache keys.
 */
export const getMediaListKeys = (
  type: string,
  userId?: number,
  userName?: string,
  selHash?: string
): string[] => {
  const keys = new Set<string>();
  const t = String(type).toUpperCase();
  const suffix = selHash ? `{}:${selHash}` : '{}';
  if (userId) {
    keys.add(`rpc:MediaListCollection:${t}:${userId}:${suffix}`);
    const mappedName = idToUserMap.get(userId);
    if (mappedName) keys.add(`rpc:MediaListCollection:${t}:${mappedName}:${suffix}`);
  }
  if (userName) {
    const norm = String(userName).trim().toLowerCase();
    keys.add(`rpc:MediaListCollection:${t}:${norm}:${suffix}`);
    const mappedId = userMap.get(norm);
    if (mappedId) keys.add(`rpc:MediaListCollection:${t}:${mappedId}:${suffix}`);
  }
  return [...keys];
};

const prefetchedWorkerKeys = new Map<string, number>();
onRpcClear(() => prefetchedWorkerKeys.clear());

function recordPrefetchedWorkerKeys(keys: string[], now: number): void {
  if (prefetchedWorkerKeys.size >= PREFETCH_KEYS_MAX) {
    for (const [k, t] of prefetchedWorkerKeys) {
      if (now - t >= PREFETCH_COOLDOWN_MS) prefetchedWorkerKeys.delete(k);
    }
    while (prefetchedWorkerKeys.size >= PREFETCH_KEYS_MAX) {
      const oldest = prefetchedWorkerKeys.keys().next().value;
      if (oldest === undefined) break;
      prefetchedWorkerKeys.delete(oldest);
    }
  }
  for (const k of keys) {
    prefetchedWorkerKeys.delete(k);
    prefetchedWorkerKeys.set(k, now);
  }
  while (prefetchedWorkerKeys.size > PREFETCH_KEYS_MAX) {
    const oldest = prefetchedWorkerKeys.keys().next().value;
    if (oldest === undefined) break;
    prefetchedWorkerKeys.delete(oldest);
  }
}

/**
 * Spawns an ephemeral Web Worker using the captured `rpc:listTpl:v2` template to prefetch
 * a user's anime or manga list into `rpcCache`, sharing `rpcInflight` across concurrent requests.
 * @param type Media list type to prefetch (`'ANIME'` or `'MANGA'`).
 * @param userId Numeric user ID, or `0` if unknown.
 * @param userName Optional username used when `userId` is unknown or for alias keying.
 * @param yielded Optional predicate returning `true` when standalone FastLoad has taken over.
 */
export function prefetchWorkerList(
  type: 'ANIME' | 'MANGA',
  userId: number,
  userName?: string,
  yielded?: () => boolean
) {
  if (isWorkerInactive(yielded) || coreHooks?.isPrefetchSuppressed()) return;
  const url = findWorkerUrl();
  if (!url || !WorkerCtor) {
    fastLoadRpcLog?.debug('Prefetch skipped: worker script unknown');
    return;
  }
  if (!userId && userName) {
    userId = userMap.get(userName.toLowerCase()) || 0;
  }
  if (userId && !userName) {
    userName = idToUserMap.get(userId) || undefined;
  }

  const raw = attempt(() => coreStorage?.get<any>('rpc:listTpl:v2', null));
  let tpl: any;
  if (raw) {
    try {
      tpl = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}
  }
  if (!tpl || typeof tpl.query !== 'string' || !isUnfilteredMediaListQuery({ query: tpl.query, variables: tpl.vars })) {
    fastLoadRpcLog?.debug('Prefetch skipped: no list template yet');
    return;
  }

  const vars: any = { ...(tpl.vars || {}), type };
  if (userId) {
    vars.userId = userId;
    delete vars.userName;
  } else if (userName) {
    vars.userName = userName;
    delete vars.userId;
  }
  const authVal = lastAuth || coreHooks?.getAuthHeader() || '';
  const headers: any = { ...(tpl.headers || {}) };
  if (authVal) {
    headers.Authorization = authVal;
    headers.authorization = authVal;
  }
  const options = tpl.options
    ? { ...tpl.options, ...(tpl.options.schemaArgs ? { schemaArgs: [type] } : {}) }
    : tpl.options;
  const params = [tpl.endpoint, tpl.query, vars, headers, options];
  const key = rpcKey(params);
  const now = Date.now();

  const possibleKeys = getMediaListKeys(type, userId, userName, hashMediaListSelection(tpl.query));
  if (rpcInflight.has(key)) return;
  for (const k of possibleKeys) {
    const hit = rpcCache.get(k);
    if (hit && hit.time >= freshFloor && now - hit.time < 5 * 60_000) return;
    if (rpcInflight.has(k)) return;
  }
  if (now - (prefetchedWorkerKeys.get(key) || 0) < PREFETCH_COOLDOWN_MS) return;
  recordPrefetchedWorkerKeys([key, ...possibleKeys], now);

  let w: Worker;
  try {
    w = new WorkerCtor(url, workerOpts);
  } catch (err) {
    fastLoadRpcLog?.debug('Prefetch worker failed to start', err);
    return;
  }
  const id = `alfl_prefetch_${type}_${now}`;

  let resolver!: (val: any) => void;
  let rejecter!: (err: any) => void;
  const flightPromise = new Promise((resolve, reject) => {
    resolver = resolve;
    rejecter = reject;
  });
  flightPromise.catch(() => {});
  const flight = { promise: flightPromise, resolve: resolver, reject: rejecter };
  const allFlightKeys = [...new Set([key, ...possibleKeys])];
  rpcInflight.set(key, flight);
  for (const k of possibleKeys) {
    if (!rpcInflight.has(k)) rpcInflight.set(k, flight);
  }

  // Identity check prevents a timed-out older flight from clearing a newer flight under the same key.
  const clearOwnInflight = () => {
    for (const k of allFlightKeys) {
      if (rpcInflight.get(k) === flight) {
        rpcInflight.delete(k);
      }
    }
  };

  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (reason = 'finished') => {
    if (finished) return;
    finished = true;
    activePrefetchCleanups.delete(finish);
    if (timer !== undefined) clearTimeout(timer);
    clearOwnInflight();
    flight.reject(new Error(reason));
    attempt(() => w.terminate());
  };
  timer = setTimeout(() => {
    fastLoadRpcLog?.debug('Prefetch timed out', type);
    finish('finished');
  }, 30_000);
  activePrefetchCleanups.add(finish);

  const startEpoch = rpcEpoch;
  w.addEventListener('message', (ev: MessageEvent) => {
    const d: any = ev.data;
    if (!d || d.type !== 'RPC' || String(d.id) !== id) return;
    if (startEpoch !== rpcEpoch || isWorkerInactive(yielded)) {
      finish('stale');
      return;
    }
    if (finished) return;
    finished = true;
    activePrefetchCleanups.delete(finish);
    if (timer !== undefined) clearTimeout(timer);
    if (d.error == null) {
      if (!hasMediaListNextChunk(d.result)) {
        attempt(() => {
          extractUsersFromRpcResult(d.result);
          const mlcUser = d.result?.MediaListCollection?.user || d.result?.data?.MediaListCollection?.user;
          const extractedUserId = mlcUser?.id ? Number(mlcUser.id) : 0;
          const resolvedUserId = userId || extractedUserId || (userName ? userMap.get(userName.toLowerCase()) : 0) || 0;
          if (userName && resolvedUserId) {
            rememberUser(userName, resolvedUserId);
          }
          const resolvedUserName = userName || (resolvedUserId ? idToUserMap.get(resolvedUserId) : undefined);
          const cached = { time: Date.now(), msg: clone(d) };
          const allKeys = [
            ...new Set([
              key,
              ...possibleKeys,
              ...getMediaListKeys(type, resolvedUserId, resolvedUserName)
            ])
          ];
          for (const k of allKeys) {
            rpcCache.delete(k);
            rpcCache.set(k, cached);
          }
          while (rpcCache.size > RPC_MAX_ENTRIES) rpcCache.delete(rpcCache.keys().next().value as string);
        });
        fastLoadRpcLog?.debug('Prefetch cached', type, Object.keys(d));
      }
      clearOwnInflight();
      flight.resolve(d);
    } else {
      fastLoadRpcLog?.debug('Prefetch failed', d.error);
      clearOwnInflight();
      flight.reject(d.error);
    }
    attempt(() => w.terminate());
  });

  w.addEventListener('error', (e: any) => {
    fastLoadRpcLog?.debug('Prefetch worker error', e?.message);
    // Only clear the stored workerUrl on genuine runtime errors, not during cleanup or yield.
    if (!isWorkerInactive(yielded) && startEpoch === rpcEpoch) {
      attempt(() => {
        coreStorage?.del('workerUrl');
      });
      workerUrl = null;
    }
    finish('error');
  });

  fastLoadRpcLog?.debug('Prefetch dispatching', type, vars);
  try {
    w.postMessage({ type: 'RPC', id, method: 'fetch', params });
  } catch {
    finish('post-error');
  }
}

/**
 * Spawns an ephemeral Web Worker to prefetch a learned non-list RPC query into `rpcCache`,
 * sharing `rpcInflight` deduplication and cleaning up on timeout or disposal.
 * @param req Learned RPC request descriptor (with live auth injected when `req.auth` is true).
 * @param yielded Optional predicate returning `true` when standalone FastLoad has taken over.
 * @returns `true` if a prefetch worker message was dispatched.
 */
export function prefetchWorkerQuery(req: RpcRouteCapture, yielded?: () => boolean): boolean {
  if (isWorkerInactive(yielded) || coreHooks?.isPrefetchSuppressed()) return false;
  const url = findWorkerUrl();
  if (!url || !WorkerCtor) return false;

  const headers: Record<string, string> = { ...(req.headers || {}) };
  if (req.auth) {
    const authVal = lastAuth || coreHooks?.getAuthHeader() || '';
    if (!authVal) return false;
    headers.Authorization = authVal;
    headers.authorization = authVal;
  }
  const params = [req.endpoint, req.query, req.variables, headers, req.options];
  const key = rpcKey(params);
  const now = Date.now();
  const ttl = getQueryTtl({ query: req.query, variables: req.variables }, CFG.gqlTtl, 5 * 60_000);
  const existing = rpcCache.get(key);
  if ((existing && existing.time >= freshFloor && now - existing.time < ttl) || rpcInflight.has(key)) {
    return false;
  }

  let w: Worker;
  try {
    w = new WorkerCtor(url, workerOpts);
  } catch (err) {
    fastLoadRpcLog?.debug('Route prefetch worker failed to start', err);
    return false;
  }
  const id = `alfl_prefetch_route_${now}_${++prefetchSeq}`;
  let resolver!: (val: any) => void;
  let rejecter!: (err: any) => void;
  const flightPromise = new Promise((resolve, reject) => {
    resolver = resolve;
    rejecter = reject;
  });
  flightPromise.catch(() => {});
  const flight = { promise: flightPromise, resolve: resolver, reject: rejecter };
  rpcInflight.set(key, flight);

  const clearOwnInflight = () => {
    if (rpcInflight.get(key) === flight) rpcInflight.delete(key);
  };

  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (reason = 'finished') => {
    if (finished) return;
    finished = true;
    activePrefetchCleanups.delete(finish);
    if (timer !== undefined) clearTimeout(timer);
    clearOwnInflight();
    flight.reject(new Error(reason));
    attempt(() => w.terminate());
  };
  timer = setTimeout(() => finish('timeout'), 30_000);
  activePrefetchCleanups.add(finish);

  const startEpoch = rpcEpoch;
  w.addEventListener('message', (ev: MessageEvent) => {
    const d: any = ev.data;
    if (!d || d.type !== 'RPC' || String(d.id) !== id) return;
    if (startEpoch !== rpcEpoch || isWorkerInactive(yielded)) {
      finish('stale');
      return;
    }
    if (finished) return;
    finished = true;
    activePrefetchCleanups.delete(finish);
    if (timer !== undefined) clearTimeout(timer);
    if (d.error == null) {
      const expectedPageId = typeof req.options?.page?.id === 'string' ? req.options.page.id : undefined;
      if (hasPageIdMismatch(expectedPageId, d.result)) {
        fastLoadRpcLog?.debug('Route prefetch page ID mismatch:', expectedPageId, d.result?.result);
        clearOwnInflight();
        flight.reject(new Error('page-id-mismatch'));
        attempt(() => w.terminate());
        return;
      }
      attempt(() => {
        extractUsersFromRpcResult(d.result);
        const cached = { time: Date.now(), msg: clone(d) };
        rpcCache.delete(key);
        rpcCache.set(key, cached);
        while (rpcCache.size > RPC_MAX_ENTRIES) rpcCache.delete(rpcCache.keys().next().value as string);
      });
      clearOwnInflight();
      flight.resolve(d);
    } else {
      clearOwnInflight();
      flight.reject(d.error);
    }
    attempt(() => w.terminate());
  });
  w.addEventListener('error', () => finish('error'));

  try {
    w.postMessage({ type: 'RPC', id, method: 'fetch', params });
    return true;
  } catch {
    finish('post-error');
    return false;
  }
}

/**
 * Hooks the page's `Worker` constructor and `Worker.prototype.postMessage` to capture
 * AniList's worker script URL, serve `rpcCache`/`rpcInflight` hits, block suppressed RPCs,
 * and persist `rpc:listTpl:v2` for background list prefetching.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 * @param onRpcQuery Optional callback invoked with sanitized metadata for non-list RPC queries.
 * @returns Cleanup callback that restores `Worker` and terminates active prefetch workers.
 */
export function hookWorker(yielded: () => boolean, onRpcQuery?: (capture: RpcRouteCapture) => void): CleanupFn {
  workerDisposed = false;
  activeYielded = yielded;
  let hookDisposed = false;
  const isInactive = () => hookDisposed || workerDisposed || yielded();
  const releaseWorkerOwner = coreHooks?.markWorkerOwner(true);

  let pageWin: any = null;
  let origCtor: any = null;
  let ProxiedWorker: any = null;
  let hookedProto: any = null;
  let origPost: any = null;
  let wrappedPost: any = null;

  attempt(() => {
    pageWin = win;
    origCtor = pageWin.Worker;
    WorkerCtor = origCtor;
    if (origCtor && !(origCtor as any).__alfl_ctor_hooked) {
      try {
        ProxiedWorker = function (this: any, scriptURL: string | URL, options?: WorkerOptions) {
          const instance = options !== undefined ? new origCtor(scriptURL, options) : new origCtor(scriptURL);
          if (!isInactive()) {
            const urlStr = String(scriptURL || '');
            if (urlStr.includes('worker.js') && !urlStr.includes('cloudflare')) {
              attempt(() => {
                workerUrl = new URL(urlStr, win.location.href).href;
                coreStorage?.set('workerUrl', workerUrl);
              });
              workerOpts = options;
              fastLoadRpcLog?.debug('Page worker created:', urlStr);
            }
            attachWatchedWorker(instance);
          }
          return instance;
        } as any;
        ProxiedWorker.prototype = origCtor.prototype;
        ProxiedWorker.__alfl_ctor_hooked = true;
        pageWin.Worker = ProxiedWorker;
      } catch {
        ProxiedWorker = null;
      }
    }

    const W = pageWin.Worker;
    if (!W?.prototype || (W.prototype as any).__alfl_hooked) return;
    hookedProto = W.prototype;
    (hookedProto as any).__alfl_hooked = true;
    origPost = hookedProto.postMessage;
    wrappedPost = function (this: Worker, data: any, ...rest: any[]) {
      try {
        if (!isInactive() && isRpcFetch(data)) {
          const id = String(data.id || '');
          // Let FastLoad's own prefetch worker messages pass through without recursion.
          if (id.startsWith('alfl_prefetch_')) {
            return origPost.apply(this, [data, ...rest] as any);
          }
          if (isRpcBlocked(String(data.params[1]), data.params[2])) {
            fastLoadRpcLog?.debug('Blocked request:', JSON.stringify(data.params[2]).slice(0, 60));
            const targetId = data.params[2]?.id || data.params[2]?.userId;
            const pageId = data.params[4]?.page?.id || (targetId ? `listComparison-${targetId}` : 'listComparison');
            const pageNum = data.params[2]?.page || 1;
            // Return both normalized normalizr `entities.page` and raw `data.Page` so callers stay consistent.
            const dummyResult = {
              entities: {
                page: {
                  [pageId]: {
                    pageInfo: {
                      total: 0,
                      perPage: 30,
                      currentPage: pageNum,
                      lastPage: 1,
                      hasNextPage: false
                    },
                    pageData: []
                  }
                }
              },
              result: pageId,
              data: {
                Page: {
                  pageInfo: { total: 0, perPage: 30, currentPage: pageNum, lastPage: 1, hasNextPage: false },
                  mediaList: []
                }
              }
            };
            setTimeout(() => {
              if (isInactive()) return;
              try {
                this.dispatchEvent(
                  new MessageEvent('message', {
                    data: { type: 'RPC', id: data.id, result: dummyResult }
                  })
                );
              } catch {
                const ev: any = (win.document || document).createEvent('Event');
                ev.initEvent('message', false, false);
                ev.data = { type: 'RPC', id: data.id, result: dummyResult };
                this.dispatchEvent(ev);
              }
            }, 0);
            return;
          }
          attachWatchedWorker(this);
          const h = data.params[3] || {};
          const a = h.Authorization ?? h.authorization;
          if (a && /^Bearer\s+/i.test(String(a)) && !coreHooks?.isSessionClearing()) {
            setLastAuth(String(a));
            coreHooks?.setAuthHeader(lastAuth);
          }
          const q = { query: data.params[1], variables: data.params[2] };
          const queryStr = String(q.query || '');
          const varsObj = q.variables && typeof q.variables === 'object' ? q.variables : {};
          const opMatch = queryStr.match(/^\s*(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/);
          const operationName = opMatch ? opMatch[1] : undefined;
          const url = String(data.params[0] || '/graphql');
          const rpcMeta = { url, query: queryStr, variables: varsObj, operationName };
          const mlcInfo = resolveMediaListQuery(q);
          const unfilteredMediaList = mlcInfo.canonical;
          if (unfilteredMediaList && !mlcInfo.hasInlineLiterals && !isSupplementalMediaListQuery(queryStr)) {
            attempt(() => {
              const headers = { ...h };
              delete headers.Authorization;
              delete headers.authorization;
              const tplStr = JSON.stringify({
                endpoint: data.params[0],
                query: data.params[1],
                vars: data.params[2],
                headers,
                options: data.params[4]
              });
              coreStorage?.set('rpc:listTpl:v2', tplStr);
            });
          }
          if (isMutation(q)) {
            clearGlobalCache();
            if (coreHooks?.hasGqlFetchSubscribers() && queryStr) {
              coreHooks.emitGqlFetch({
                phase: 'request',
                url,
                query: queryStr,
                variables: varsObj,
                operationName
              });
            }
            let pMap = workerPending.get(this);
            if (!pMap) {
              pMap = new Map();
              workerPending.set(this, pMap);
            }
            pMap.set(id, { key: null, mutation: true, url, query: queryStr, variables: varsObj, operationName });
          } else {
            if (coreHooks?.hasGqlFetchSubscribers() && queryStr) {
              coreHooks.emitGqlFetch({
                phase: 'request',
                url,
                query: queryStr,
                variables: varsObj,
                operationName
              });
            }
            if (!isVolatile(q)) {
              if (!unfilteredMediaList && onRpcQuery) {
                attempt(() => {
                  const strippedHeaders: Record<string, string> = {};
                  for (const [hk, hv] of Object.entries(h)) {
                    if (/^authorization$/i.test(hk)) continue;
                    strippedHeaders[hk] = String(hv);
                  }
                  onRpcQuery({
                    endpoint: String(data.params[0] || '/graphql'),
                    query: queryStr,
                    variables: varsObj,
                    headers: strippedHeaders,
                    auth: Boolean(a),
                    options: data.params[4]
                  });
                });
              }
              const key = rpcKey(data.params);
              const label = String(q.query).replace(/\s+/g, ' ').slice(0, 50);
              const now = Date.now();
              let hit: any = null;
              let staleMsg: any = undefined;
              let flying: any = null;
              let extraKeys: string[] | undefined;

              if (unfilteredMediaList) {
                let { type = 'ANIME', userId, userName } = mlcInfo.vars;

                if (!userName && userId) {
                  userName = idToUserMap.get(userId);
                }
                if (!userId && userName) {
                  userId = userMap.get(userName.toLowerCase());
                }

                extraKeys = [
                  ...new Set([key, ...getMediaListKeys(type || 'ANIME', userId, userName, hashMediaListSelection(queryStr))])
                ];
                for (const k of extraKeys) {
                  if (!hit) {
                    const h = rpcCache.get(k);
                    if (h && h.time >= freshFloor) {
                      if (now - h.time < MEDIA_LIST_TTL_MS) {
                        hit = h;
                      } else if (!staleMsg && now - h.time < CFG.gqlStaleTtl) {
                        staleMsg = h.msg;
                      }
                    }
                  }
                  if (!flying) {
                    const f = rpcInflight.get(k);
                    if (f) flying = f;
                  }
                }
              } else {
                const rpcTtl = getQueryTtl(q, CFG.gqlTtl, 5 * 60_000);
                const h = rpcCache.get(key);
                if (h && h.time >= freshFloor) {
                  if (now - h.time < rpcTtl) {
                    hit = h;
                  } else if (now - h.time < CFG.gqlStaleTtl) {
                    staleMsg = h.msg;
                  }
                }
                flying = rpcInflight.get(key);
              }

              if (hit) {
                stats.cacheHits++;
                fastLoadRpcLog?.debug('HIT', label, `${Math.round((Date.now() - hit.time) / 1000)}s old`);
                const worker = this;
                const reply = { ...clone(hit.msg), id: data.id };
                let dispatched = false;
                setTimeout(() => {
                  if (dispatched) return;
                  dispatched = true;
                  // Re-check activity before dispatching so disposal/yielding falls back cleanly to origPost.
                  if (isInactive()) {
                    origPost.apply(worker, [data, ...rest] as any);
                    return;
                  }
                  if (!deliverWorkerReplyWithHooks(worker, reply, rpcMeta)) {
                    dispatchWorkerMessage(worker, reply);
                  }
                }, 0);
                return;
              }

              if (flying) {
                stats.deduped++;
                fastLoadRpcLog?.debug('Attached to in-flight prefetch:', label);
                const worker = this;
                const replyId = data.id;
                let dispatched = false;
                const forwardOriginal = () => {
                  if (dispatched) return;
                  dispatched = true;
                  origPost.apply(worker, [data, ...rest] as any);
                };
                flying.promise.then(
                  (msg: any) => {
                    if (dispatched) return;
                    if (isInactive()) {
                      forwardOriginal();
                      return;
                    }
                    fastLoadRpcLog?.debug('In-flight prefetch delivered to page:', label);
                    const reply = { ...clone(msg), id: replyId };
                    setTimeout(() => {
                      if (dispatched) return;
                      if (isInactive()) {
                        forwardOriginal();
                        return;
                      }
                      dispatched = true;
                      if (!deliverWorkerReplyWithHooks(worker, reply, rpcMeta)) {
                        dispatchWorkerMessage(worker, reply);
                      }
                    }, 0);
                  },
                  () => {
                    forwardOriginal();
                  }
                );
                return;
              }

              fastLoadRpcLog?.debug('MISS', label, JSON.stringify(q.variables).slice(0, 80));
              let pMap = workerPending.get(this);
              if (!pMap) {
                pMap = new Map();
                workerPending.set(this, pMap);
              }
              pMap.set(id, {
                key,
                mutation: false,
                epoch: rpcEpoch,
                extraKeys,
                staleMsg,
                expectedPageId: typeof data.params[4]?.page?.id === 'string' ? data.params[4].page.id : undefined,
                url,
                query: queryStr,
                variables: varsObj,
                operationName
              });
            } else if ((coreHooks?.hasGqlFetchSubscribers() || coreHooks?.hasGqlInterceptors()) && queryStr) {
              let pMap = workerPending.get(this);
              if (!pMap) {
                pMap = new Map();
                workerPending.set(this, pMap);
              }
              pMap.set(id, { key: null, mutation: false, url, query: queryStr, variables: varsObj, operationName });
            }
          }
        }
      } catch {
      }
      return origPost.apply(this, [data, ...rest] as any);
    };
    hookedProto.postMessage = wrappedPost;
  });

  return () => {
    hookDisposed = true;
    workerDisposed = true;
    for (const cleanup of [...activePrefetchCleanups]) {
      attempt(cleanup);
    }
    activePrefetchCleanups.clear();
    prefetchedWorkerKeys.clear();
    if (activeYielded === yielded) activeYielded = null;
    if (ProxiedWorker) {
      if (pageWin && pageWin.Worker === ProxiedWorker) {
        pageWin.Worker = origCtor;
      }
      delete ProxiedWorker.__alfl_ctor_hooked;
    }
    if (hookedProto) {
      if (hookedProto.postMessage === wrappedPost) {
        hookedProto.postMessage = origPost;
      }
      if ((hookedProto as any).__alfl_hooked) {
        delete (hookedProto as any).__alfl_hooked;
      }
    }
    if (WorkerCtor === origCtor) {
      WorkerCtor = null;
    }
    releaseWorkerOwner?.();
  };
}
