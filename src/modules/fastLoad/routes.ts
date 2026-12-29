import {
  win,
  doc,
  coreHooks,
  coreSession,
  coreStorage,
  fastLoadLog,
  fastLoadRpcLog,
  userMap,
  pausedUntil,
  getViewerFromWindow,
  getLocalUsername,
  onCacheClear
} from './state';
import { CFG, stats, attempt } from './config';
import { isGraphQL } from './graphql';
import { isMutation, isVolatile } from './helpers';
import { lastAuth, prefetchWorkerList, prefetchWorkerQuery, type RpcRouteCapture } from './worker';
import type { CleanupFn, DebouncedFn, FeatureContext } from '../../types';

const sameId = (a: any, b: any) =>
  a === b || (typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase());

const isIdKey = (key: string) => /^(?:id|name|userName|username|userId)$|Id$/.test(key);
const STATIC_ROUTE = /^\/(?:home|search\/(?:anime|manga))\/?$/;

function safeDecodeURIComponent(raw: string): string {
  // Guard against malformed percent-escapes in arbitrary anchor hrefs or paths.
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Parses an AniList pathname (and optional query string) into a normalized route shape and target ID.
 * @param path URL pathname.
 * @param search Optional query string (default `''`).
 * @returns Route descriptor with `shape` and `id`, or `null` for unsupported paths.
 */
export function parseRoute(path: string, search = '') {
  const parts = path
    .split('/')
    .filter(Boolean)
    .map(safeDecodeURIComponent);
  if (['anime', 'manga', 'character', 'staff', 'studio'].includes(parts[0]) && /^\d+$/.test(parts[1] || '')) {
    return { shape: `${parts[0]}/${parts[3] || ''}`, id: Number(parts[1]) };
  }
  if (parts[0] === 'user' && parts[1]) return { shape: `user/${parts[2] || ''}`, id: parts[1] };
  if (parts[0] === 'animelist' || parts[0] === 'mangalist') {
    const myName = getLocalUsername();
    if (myName) return { shape: `user/${parts[0]}`, id: myName };
  }
  if (STATIC_ROUTE.test(path))
    return { shape: `static:${path.replace(/\/$/, '')}${search}`, id: null, static: true };
  return null;
}

/**
 * Parses the current page URL into a route descriptor.
 * @returns Descriptor from `parseRoute`, or `null` if unmatched.
 */
export const here = () => parseRoute(win.location.pathname, win.location.search);

/**
 * Recursively checks whether an object contains an ID or username field matching `id` (or its `userMap` alias).
 * @param value Variables object or nested value to search.
 * @param id Target numeric ID or username.
 * @returns `true` if a matching identifier field is found.
 */
export function hasPageId(value: any, id: any): boolean {
  if (!value || typeof value !== 'object') return false;
  const targetUserId = typeof id === 'string' ? userMap.get(id.toLowerCase()) : undefined;
  return Object.keys(value).some((key) => {
    const x = value[key];
    if (x && typeof x === 'object') return hasPageId(x, id);
    if (isIdKey(key)) {
      if (sameId(x, id)) return true;
      if (targetUserId != null && (key === 'userId' || key === 'id') && x === targetUserId) return true;
    }
    return false;
  });
}

/**
 * Recursively rewrites matching ID or username fields in a GraphQL variables object in place.
 * @param value Variables object to mutate.
 * @param from Source ID or username to match.
 * @param to Replacement ID or username.
 * @returns Number of fields rewritten.
 */
export function replacePageId(value: any, from: any, to: any): number {
  if (!value || typeof value !== 'object') return 0;
  const fromUserId = typeof from === 'string' ? userMap.get(from.toLowerCase()) : undefined;
  const toUserId = typeof to === 'string' ? userMap.get(to.toLowerCase()) : undefined;
  let count = 0;
  for (const key of Object.keys(value)) {
    const x = value[key];
    if (x && typeof x === 'object') count += replacePageId(x, from, to);
    else if (isIdKey(key)) {
      if (sameId(x, from)) {
        value[key] = to;
        count++;
      } else if (fromUserId != null && toUserId != null && (key === 'userId' || key === 'id') && x === fromUserId) {
        value[key] = toUserId;
        count++;
      }
    }
  }
  return count;
}

/** Persisted map of learned route shapes to their initial GraphQL request templates. */
export const learned = new Map<string, any>();
/** Persisted map of learned route shapes to their initial Worker RPC request templates. */
export const learnedRpc = new Map<string, any>();
const ROUTES_KEY = 'routes:v4';
const RPC_ROUTES_KEY = 'rpcRoutes:v1';
const ROUTES_TTL = 30 * 86400e3;

/** Timer helpers injected from `FeatureContext` so route timers auto-cancel on module disposal. */
export interface RouteTimerApi {
  timeout: FeatureContext['timeout'];
  debounce: FeatureContext['debounce'];
}

/** Per-session feature flags controlling route learning, replay, and prefetching. */
export interface RouteFlags {
  gqlCache: boolean;
  workerCache: boolean;
  prefetch: boolean;
  earlyStart: boolean;
}

const defaultRouteFlags = (): RouteFlags => ({
  gqlCache: CFG.gqlTtl > 0,
  workerCache: true,
  prefetch: CFG.prefetch,
  earlyStart: CFG.earlyStart
});

let routeFlags: RouteFlags = defaultRouteFlags();
let routesDisposed = false;
let routeTimers: RouteTimerApi | null = null;
let persistDebounced: DebouncedFn<() => void> | null = null;
let autoPrefetchCancel: CleanupFn | null = null;
let dwellCancel: CleanupFn | null = null;
const pendingAutoPrefetchCancels = new Set<CleanupFn>();

let httpRoutesDirty = false;
let rpcRoutesDirty = false;

function writeLearnedRoutes(): void {
  if (routesDisposed) return;
  if (httpRoutesDirty) {
    httpRoutesDirty = false;
    attempt(() => {
      const out: Record<string, any> = {};
      for (const [shape, v] of [...learned].slice(-40))
        out[shape] = { t: v.t, id: v.route.id, static: !!v.route.static, reqs: v.reqs };
      coreStorage?.set(ROUTES_KEY, out);
    });
  }
  if (rpcRoutesDirty) {
    rpcRoutesDirty = false;
    attempt(() => {
      const out: Record<string, any> = {};
      for (const [shape, v] of [...learnedRpc].slice(-40))
        out[shape] = { t: v.t, id: v.route.id, static: !!v.route.static, reqs: v.reqs };
      coreStorage?.set(RPC_ROUTES_KEY, out);
    });
  }
}

function clearPendingAutoPrefetchTimers(): void {
  for (const cancel of pendingAutoPrefetchCancels) {
    cancel();
  }
  pendingAutoPrefetchCancels.clear();
}

/**
 * Initializes route state and binds tracked `FeatureContext` timer utilities.
 * @param timers Optional timeout/debounce helpers that auto-cancel on disposal.
 * @param flags Optional per-session flags overriding `CFG` defaults without mutating module state.
 */
export function initRoutes(timers?: RouteTimerApi, flags?: Partial<RouteFlags>): void {
  routesDisposed = false;
  if (flags) {
    routeFlags = { ...defaultRouteFlags(), ...flags };
  }
  if (timers) {
    persistDebounced?.cancel();
    routeTimers = timers;
    persistDebounced = timers.debounce(writeLearnedRoutes, 1000);
  }
}

/**
 * Cancels pending route/prefetch timers and optionally clears all learned route state on disposal.
 * @param disposeTimers When `true`, drops timer bindings and clears learned/prefetched maps.
 */
export function cleanupRoutes(disposeTimers = false): void {
  routesDisposed = true;
  persistDebounced?.cancel();
  autoPrefetchCancel?.();
  autoPrefetchCancel = null;
  dwellCancel?.();
  dwellCancel = null;
  clearPendingAutoPrefetchTimers();
  if (disposeTimers) {
    routeFlags = defaultRouteFlags();
    routeTimers = null;
    persistDebounced = null;
    learned.clear();
    learnedRpc.clear();
    httpRoutesDirty = false;
    rpcRoutesDirty = false;
    prefetched.clear();
    stamps.length = 0;
    learning = { key: '', started: 0, route: null, reqs: [] };
    learningRpc = { key: '', started: 0, route: null, reqs: [] };
  }
}

/** Schedules a debounced flush of `learned` route templates to `coreStorage`. */
export const persistRoutes = () => {
  if (routesDisposed) return;
  persistDebounced?.();
};

/** Restores non-expired learned HTTP and Worker RPC route templates from `coreStorage`. */
export function loadRoutes() {
  attempt(() => {
    const now = Date.now();
    const raw = coreStorage?.get<any>(ROUTES_KEY, null);
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (data && typeof data === 'object') {
      for (const [shape, v] of Object.entries(data) as any) {
        if (!v || !Array.isArray(v.reqs) || typeof v.t !== 'number' || now - v.t > ROUTES_TTL) continue;
        const reqs = v.reqs.filter(
          (r: any) =>
            r &&
            typeof r.body === 'string' &&
            typeof r.url === 'string' &&
            isGraphQL(r.url) &&
            r.headers &&
            typeof r.headers === 'object'
        );
        if (reqs.length) learned.set(shape, { route: { shape, id: v.id, static: !!v.static }, reqs, t: v.t });
      }
    }
    const rawRpc = coreStorage?.get<any>(RPC_ROUTES_KEY, null);
    const rpcData = typeof rawRpc === 'string' ? JSON.parse(rawRpc) : rawRpc;
    if (rpcData && typeof rpcData === 'object') {
      for (const [shape, v] of Object.entries(rpcData) as any) {
        if (!v || !Array.isArray(v.reqs) || typeof v.t !== 'number' || now - v.t > ROUTES_TTL) continue;
        const reqs = v.reqs.filter(
          (r: any) =>
            r &&
            typeof r.query === 'string' &&
            typeof r.endpoint === 'string' &&
            isGraphQL(r.endpoint) &&
            r.variables &&
            typeof r.variables === 'object' &&
            r.headers &&
            typeof r.headers === 'object'
        );
        if (reqs.length) learnedRpc.set(shape, { route: { shape, id: v.id, static: !!v.static }, reqs, t: v.t });
      }
    }
  });
}

let learning: { key: string; started: number; route: any; reqs: any[] } = {
  key: '',
  started: 0,
  route: null,
  reqs: []
};
let learningRpc: { key: string; started: number; route: any; reqs: any[] } = {
  key: '',
  started: 0,
  route: null,
  reqs: []
};

/** Resets the per-navigation query learning windows when the current pathname changes. */
export function refreshLearning() {
  const key = win.location.pathname + (STATIC_ROUTE.test(win.location.pathname) ? win.location.search : '');
  if (learning.key !== key) {
    learning = { key, started: 0, route: here(), reqs: [] };
  }
  if (learningRpc.key !== key) {
    learningRpc = { key, started: 0, route: here(), reqs: [] };
  }
}

/**
 * Records an initial page GraphQL query under the active route shape within `CFG.learnWindowMs`
 * so future visits or pointer hovers can prefetch or early-start equivalent queries.
 * @param desc Request descriptor containing URL, headers, credentials, and mode.
 * @param parsed Parsed GraphQL request body.
 */
export function rememberQuery(desc: any, parsed: any) {
  refreshLearning();
  if (!routeFlags.gqlCache || !(routeFlags.prefetch || routeFlags.earlyStart) || !learning.route) return;
  if (!learning.started) learning.started = Date.now();
  if (Date.now() - learning.started > CFG.learnWindowMs) return;
  if (learning.reqs.length >= CFG.learnMaxReqs) return;
  if (!learning.route.static && !hasPageId(parsed.variables, learning.route.id)) return;

  const headers = Object.fromEntries(desc.headers.entries());
  // Strip hop-by-hop headers and raw auth tokens; replay injects the live Bearer token at dispatch time.
  delete headers['content-length'];
  delete headers['host'];
  delete headers['connection'];
  delete headers['content-encoding'];
  const authValue = headers.authorization;
  delete headers.authorization;
  let auth = false;
  if (authValue !== undefined) {
    auth = true;
  }
  learning.reqs.push({
    url: desc.url,
    body: JSON.stringify(parsed),
    headers,
    auth,
    credentials: desc.credentials || 'same-origin',
    mode: desc.mode || 'cors'
  });
  learned.delete(learning.route.shape);
  learned.set(learning.route.shape, { route: learning.route, reqs: [...learning.reqs], t: Date.now() });

  // Cross-seed anime/manga list templates so learning one list enables prefetching the sibling list.
  if (learning.route.shape === 'user/animelist') {
    const mangaReqs = learning.reqs.map((r) => ({
      ...r,
      body: r.body.replace(/"type"\s*:\s*"ANIME"/g, '"type":"MANGA"')
    }));
    learned.set('user/mangalist', {
      route: { shape: 'user/mangalist', id: learning.route.id, static: false },
      reqs: mangaReqs,
      t: Date.now()
    });
  } else if (learning.route.shape === 'user/mangalist') {
    const animeReqs = learning.reqs.map((r) => ({
      ...r,
      body: r.body.replace(/"type"\s*:\s*"MANGA"/g, '"type":"ANIME"')
    }));
    learned.set('user/animelist', {
      route: { shape: 'user/animelist', id: learning.route.id, static: false },
      reqs: animeReqs,
      t: Date.now()
    });
  }

  httpRoutesDirty = true;
  persistRoutes();
}

/**
 * Records an initial non-list Worker RPC query under the active route shape within
 * `CFG.learnWindowMs`, stripping `Authorization` headers before storing under `rpcRoutes:v1`.
 * @param capture Sanitized Worker RPC request metadata.
 */
export function rememberRpcQuery(capture: RpcRouteCapture): void {
  refreshLearning();
  if (!routeFlags.workerCache || !(routeFlags.prefetch || routeFlags.earlyStart) || !learningRpc.route) return;
  if (!learningRpc.started) learningRpc.started = Date.now();
  if (Date.now() - learningRpc.started > CFG.learnWindowMs) return;
  if (learningRpc.reqs.length >= CFG.learnMaxReqs) return;
  if (!isGraphQL(capture.endpoint)) return;
  if (isMutation({ query: capture.query }) || isVolatile({ query: capture.query })) return;
  if (!learningRpc.route.static && !hasPageId(capture.variables, learningRpc.route.id)) return;

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(capture.headers || {})) {
    if (/^authorization$/i.test(k)) continue;
    headers[k] = String(v);
  }
  let clonedVars: Record<string, any> = {};
  try {
    clonedVars = JSON.parse(JSON.stringify(capture.variables || {}));
  } catch {
    return;
  }
  learningRpc.reqs.push({
    endpoint: capture.endpoint,
    query: capture.query,
    variables: clonedVars,
    headers,
    auth: Boolean(capture.auth),
    options: capture.options
  });
  learnedRpc.delete(learningRpc.route.shape);
  learnedRpc.set(learningRpc.route.shape, {
    route: learningRpc.route,
    reqs: [...learningRpc.reqs],
    t: Date.now()
  });
  rpcRoutesDirty = true;
  persistRoutes();
}

function getReplayAuthToken(): string | null {
  if (lastAuth) return lastAuth.replace(/^Bearer\s+/i, '').trim();
  const storedHeader = coreHooks?.getAuthHeader();
  if (storedHeader) return storedHeader.replace(/^Bearer\s+/i, '').trim();
  return null;
}

const stamps: number[] = [];

/**
 * Replays learned route queries for a target route, rewriting IDs and tagging fetches with `__alfl: 'replay'`.
 * @param known Learned route template entry from `learned`.
 * @param route Target parsed route descriptor.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 * @returns Count of replay fetches dispatched.
 */
export function replayRoute(known: any, route: any, yielded: () => boolean) {
  if (routesDisposed || !routeFlags.gqlCache || yielded()) return 0;
  let sent = 0;
  for (const request of known.reqs) {
    let parsed;
    try {
      parsed = JSON.parse(request.body);
    } catch {
      continue;
    }
    if (isMutation(parsed) || isVolatile(parsed)) continue;
    if (!known.route.static && !sameId(known.route.id, route.id)) {
      if (!replacePageId(parsed.variables, known.route.id, route.id)) continue;
    }
    const body = JSON.stringify(parsed);

    const headers = { ...request.headers };
    if (request.auth) {
      const token = getReplayAuthToken();
      if (!token) continue;
      headers.authorization = `Bearer ${token}`;
    }
    stamps.push(Date.now());
    sent++;
    attempt(() => {
      fastLoadLog?.debug('Replay/Prefetch dispatching for:', route.shape, 'vars:', parsed.variables);
      win
        .fetch(request.url, {
          method: 'POST',
          headers,
          body,
          credentials: request.credentials || 'same-origin',
          mode: request.mode || 'cors',
          __alfl: 'replay'
        } as any)
        .catch(() => {});
    });
  }
  return sent;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function replaceToken(str: string, token: string | number, replacement: string | number): string {
  const raw = String(token);
  if (!raw) return str;
  const isNum = typeof token === 'number' || /^\d+$/.test(raw);
  const re = isNum
    ? new RegExp(`(^|[^0-9])${escapeRegExp(raw)}(?=$|[^0-9])`, 'g')
    : new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(raw)}(?=$|[^A-Za-z0-9_])`, 'gi');
  return str.replace(re, `$1${String(replacement)}`);
}

function hasToken(str: string, token: string | number): boolean {
  const raw = String(token);
  if (!raw) return false;
  const isNum = typeof token === 'number' || /^\d+$/.test(raw);
  const re = isNum
    ? new RegExp(`(^|[^0-9])${escapeRegExp(raw)}(?=$|[^0-9])`)
    : new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(raw)}(?=$|[^A-Za-z0-9_])`, 'i');
  return re.test(str);
}

/**
 * Clones Worker RPC `options` (`params[4]`) and rewrites route IDs inside `options.page.id`
 * (covering hyphenated keys like `mediaFollowing-<id>` and JSON-embedded keys like
 * `forumFeed-recent-{"media":<id>}`) plus `schemaArgs` / ID-keyed fields. Fails closed when
 * `options.page.id` still embeds the source route ID after rewriting to prevent cache poisoning.
 * @param options Original Worker RPC `options` payload.
 * @param from Source route ID or username.
 * @param to Target route ID or username.
 * @returns `{ ok: true, options }` when safe to replay, or `{ ok: false }` to skip.
 */
function cloneAndRewriteOptions(
  options: any,
  from: any,
  to: any
): { ok: true; options: any } | { ok: false } {
  if (options === undefined || options === null) return { ok: true, options };
  let cloned: any;
  try {
    cloned = JSON.parse(JSON.stringify(options));
  } catch {
    return { ok: false };
  }
  if (!cloned || typeof cloned !== 'object' || sameId(from, to)) {
    return { ok: true, options: cloned };
  }

  const fromUserId = typeof from === 'string' ? userMap.get(from.toLowerCase()) : undefined;
  const toUserId = typeof to === 'string' ? userMap.get(to.toLowerCase()) : undefined;

  if (typeof cloned.page?.id === 'string') {
    let nextPageId = cloned.page.id;
    if (typeof from === typeof to) {
      nextPageId = replaceToken(nextPageId, from, to);
    }
    if (fromUserId != null && toUserId != null) {
      nextPageId = replaceToken(nextPageId, fromUserId, toUserId);
    }
    // Skip replaying if the source ID remains embedded so normalizr cannot key data under the old page.
    if (
      (typeof from === 'number' && hasToken(nextPageId, from)) ||
      (fromUserId != null && fromUserId !== toUserId && hasToken(nextPageId, fromUserId)) ||
      (typeof from === 'string' && typeof to === 'string' && hasToken(nextPageId, from) && !sameId(from, to))
    ) {
      return { ok: false };
    }
    cloned.page.id = nextPageId;
  }

  if (Array.isArray(cloned.schemaArgs)) {
    cloned.schemaArgs = cloned.schemaArgs.map((arg: any) => {
      if (sameId(arg, from)) return to;
      if (fromUserId != null && toUserId != null && arg === fromUserId) return toUserId;
      return arg;
    });
  }

  return { ok: true, options: cloned };
}

/**
 * Replays learned Worker RPC queries for a target route via `prefetchWorkerQuery`.
 * @param known Learned RPC route template entry from `learnedRpc`.
 * @param route Target parsed route descriptor.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 * @returns Count of RPC prefetch messages dispatched.
 */
export function replayRpcRoute(known: any, route: any, yielded: () => boolean): number {
  if (routesDisposed || !routeFlags.workerCache || yielded()) return 0;
  let sent = 0;
  for (const request of known.reqs) {
    if (isMutation({ query: request.query }) || isVolatile({ query: request.query })) continue;
    let variables: Record<string, any>;
    try {
      variables = JSON.parse(JSON.stringify(request.variables || {}));
    } catch {
      continue;
    }
    let options = request.options;
    if (!known.route.static && !sameId(known.route.id, route.id)) {
      if (!replacePageId(variables, known.route.id, route.id)) continue;
      const rewritten = cloneAndRewriteOptions(request.options, known.route.id, route.id);
      if (!rewritten.ok) continue;
      options = rewritten.options;
    }
    if (request.auth && !getReplayAuthToken()) continue;
    if (
      prefetchWorkerQuery(
        {
          endpoint: request.endpoint,
          query: request.query,
          variables,
          headers: request.headers || {},
          auth: Boolean(request.auth),
          options
        },
        yielded
      )
    ) {
      stamps.push(Date.now());
      sent++;
    }
  }
  return sent;
}

/**
 * Dispatches learned HTTP and Worker RPC queries immediately upon route entry when enabled.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 */
export const triggerEarlyStart = (yielded: () => boolean) => {
  attempt(() => {
    if (
      routesDisposed ||
      !routeFlags.earlyStart ||
      (!routeFlags.gqlCache && !routeFlags.workerCache) ||
      (navigator as any).connection?.saveData
    ) {
      return;
    }
    const route = here();
    if (!route) return;
    if (routeFlags.gqlCache) {
      const known = learned.get(route.shape);
      if (known) stats.earlyStarts += replayRoute(known, route, yielded);
    }
    if (routeFlags.workerCache) {
      const knownRpc = learnedRpc.get(route.shape);
      if (knownRpc) stats.earlyStarts += replayRpcRoute(knownRpc, route, yielded);
    }
  });
};

const prefetched = new Map<string, number>();
onCacheClear(() => prefetched.clear());

/**
 * Prefetches data for a hovered/pressed AniList anchor. User list URLs are routed through
 * the Web Worker RPC prefetch path; other known entity shapes replay learned HTTP queries.
 * @param anchor Anchor element whose `href` targets an internal AniList route.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 */
export function prefetchFor(anchor: HTMLAnchorElement, yielded: () => boolean) {
  if (routesDisposed || !routeFlags.prefetch || yielded() || coreHooks?.isPrefetchSuppressed()) return;
  const now = Date.now();
  if (doc.hidden || now < pausedUntil || (navigator as any).connection?.saveData) return;

  let url;
  try {
    url = new URL(anchor.href, win.location.href);
  } catch {
    return;
  }
  if (url.origin !== win.location.origin) return;

  const listMatch = url.pathname.match(/^\/(?:user\/([^/]+)\/)?(animelist|mangalist)/i);
  if (listMatch) {
    if (!routeFlags.workerCache) return;
    const decodedUser = listMatch[1] ? safeDecodeURIComponent(listMatch[1]) : '';
    const targetUser = decodedUser || getLocalUsername();
    const listType = listMatch[2].toLowerCase() === 'mangalist' ? 'MANGA' : 'ANIME';
    const myId = coreSession?.peek().userId || 0;
    const userId = targetUser
      ? (userMap.get(targetUser.toLowerCase()) || (targetUser.toLowerCase() === getLocalUsername()?.toLowerCase() ? myId : 0))
      : 0;
    if (userId || targetUser) {
      prefetchWorkerList(listType, userId, targetUser || undefined, yielded);
    }
    return;
  }

  if (!routeFlags.gqlCache && !routeFlags.workerCache) return;

  const route = parseRoute(url.pathname, url.search);
  if (!route || route.static) return;

  const templateMatchesRoute = (entry: any): boolean => {
    if (!entry || entry.route.static) return false;
    if (typeof entry.route.id !== typeof route.id) {
      if (typeof entry.route.id === 'number' && typeof route.id === 'string') {
        return userMap.get(route.id.toLowerCase()) === entry.route.id;
      }
      if (typeof entry.route.id === 'string' && typeof route.id === 'number') {
        return userMap.get(entry.route.id.toLowerCase()) === route.id;
      }
      return false;
    }
    return true;
  };

  const knownHttp = routeFlags.gqlCache ? learned.get(route.shape) : undefined;
  const knownRpc = routeFlags.workerCache ? learnedRpc.get(route.shape) : undefined;
  const httpOk = templateMatchesRoute(knownHttp);
  const rpcOk = templateMatchesRoute(knownRpc);
  if (!httpOk && !rpcOk) return;

  const current = here();
  if (current && current.shape === route.shape && sameId(current.id, route.id)) return;

  const key = `${route.shape}|${String(route.id).toLowerCase()}`;
  const cooldown = route.shape.includes('list') ? 60_000 : CFG.gqlTtl;
  if (now - (prefetched.get(key) || 0) < cooldown) return;

  while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
  if (prefetched.size > 200) {
    for (const [k, t] of prefetched) if (now - t > cooldown) prefetched.delete(k);
    while (prefetched.size > 200) {
      const oldest = prefetched.keys().next().value;
      if (oldest === undefined) break;
      prefetched.delete(oldest);
    }
  }
  const plannedReqs = (httpOk ? knownHttp.reqs.length : 0) + (rpcOk ? knownRpc.reqs.length : 0);
  if (stamps.length + plannedReqs > CFG.prefetchMaxPerMin) return;

  let sent = 0;
  if (httpOk) sent += replayRoute(knownHttp, route, yielded);
  if (rpcOk) sent += replayRpcRoute(knownRpc, route, yielded);
  if (sent) {
    prefetched.set(key, now);
    stats.prefetched += sent;
    fastLoadLog?.debug('Prefetch sent for:', route.shape, route.id);
  }
}

function canRunAutoPrefetch(yielded: () => boolean): boolean {
  if (routesDisposed || !routeFlags.prefetch || !routeFlags.workerCache || yielded() || coreHooks?.isPrefetchSuppressed()) return false;
  const now = Date.now();
  if (doc.hidden || now < pausedUntil || (navigator as any).connection?.saveData) return false;
  // Skip `/compare` routes where AniList loads heavier multi-user list-comparison payloads.
  if (win.location.pathname.toLowerCase().includes('/compare')) return false;
  return true;
}

/**
 * Schedules an idle-delayed auto-prefetch of relevant user anime/manga lists for the active route.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 * @param delay Delay in ms before starting prefetches (default `600`).
 */
export function scheduleAutoPrefetch(yielded: () => boolean, delay = 600) {
  autoPrefetchCancel?.();
  autoPrefetchCancel = null;
  clearPendingAutoPrefetchTimers();
  if (routesDisposed || !routeTimers) return;
  autoPrefetchCancel = routeTimers.timeout(() => {
    autoPrefetchCancel = null;
    if (routesDisposed) return;
    attempt(() => autoPrefetchListsForCurrentRoute(yielded));
  }, delay);
}

/**
 * Staggers background Worker RPC prefetches for the viewed user's and/or signed-in viewer's
 * anime/manga lists when navigating to profile or list pages.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 */
export function autoPrefetchListsForCurrentRoute(yielded: () => boolean) {
  clearPendingAutoPrefetchTimers();
  if (!canRunAutoPrefetch(yielded)) return;

  const path = win.location.pathname;
  const scheduledPath = path;
  const viewer = getViewerFromWindow();
  const myId = viewer.id;
  const myName = viewer.name || null;

  const userMatch = path.match(/^\/user\/([^/]+)(?:\/([^/]+))?/i);
  let isAnotherUserPage = false;
  let otherUser = '';
  let otherUserId = 0;
  let subRoute = '';

  if (userMatch) {
    const targetUser = safeDecodeURIComponent(userMatch[1]);
    subRoute = (userMatch[2] || '').toLowerCase();
    const isMe =
      (myName && targetUser.toLowerCase() === myName.toLowerCase()) ||
      (myId > 0 && userMap.get(targetUser.toLowerCase()) === myId);

    if (!isMe) {
      isAnotherUserPage = true;
      otherUser = targetUser;
      otherUserId = userMap.get(targetUser.toLowerCase()) || 0;
    }
  }

  const scheduleWorkerPrefetch = (
    type: 'ANIME' | 'MANGA',
    userId: number,
    userName: string | undefined,
    delay: number
  ) => {
    if (routesDisposed || !routeTimers) return;
    let settled = false;
    let cancel: CleanupFn = () => {};
    cancel = routeTimers.timeout(() => {
      settled = true;
      pendingAutoPrefetchCancels.delete(cancel);
      // Abort if the user navigated away before the staggered delay elapsed.
      if (routesDisposed || !routeFlags.workerCache || win.location.pathname !== scheduledPath || !canRunAutoPrefetch(yielded)) return;
      attempt(() => prefetchWorkerList(type, userId, userName, yielded));
    }, delay);
    if (!settled) pendingAutoPrefetchCancels.add(cancel);
  };

  if (isAnotherUserPage) {
    fastLoadRpcLog?.debug('Auto-prefetching for target user:', otherUser, 'subRoute:', subRoute);
    if (subRoute !== 'animelist') {
      scheduleWorkerPrefetch('ANIME', otherUserId, otherUser, 100);
    }
    if (subRoute !== 'mangalist') {
      scheduleWorkerPrefetch('MANGA', otherUserId, otherUser, 300);
    }

    if (myId || myName) {
      scheduleWorkerPrefetch('ANIME', myId, myName || undefined, 500);
      scheduleWorkerPrefetch('MANGA', myId, myName || undefined, 800);
    }
  } else {
    if (myId || myName) {
      const isMyAnimePage = path.includes('/animelist') && (myName ? path.toLowerCase().includes(myName.toLowerCase()) : true);
      const isMyMangaPage = path.includes('/mangalist') && (myName ? path.toLowerCase().includes(myName.toLowerCase()) : true);
      if (!isMyAnimePage) {
        scheduleWorkerPrefetch('ANIME', myId, myName || undefined, 100);
      }
      if (!isMyMangaPage) {
        scheduleWorkerPrefetch('MANGA', myId, myName || undefined, 300);
      }
    }
  }
}

/**
 * Installs capture-phase pointer hover (dwell-debounced) and pointerdown prefetch listeners.
 * @param yielded Predicate returning `true` when standalone FastLoad has taken over.
 * @param listen Event registration helper (defaults to `addEventListener`).
 * @param timeout Timeout helper for dwell debouncing (defaults to route timers).
 */
export function installPointerPrefetch(
  yielded: () => boolean,
  listen: (t: EventTarget, type: string, fn: any, opts?: any) => void = (t, type, fn, opts) =>
    t.addEventListener(type, fn, opts),
  timeout: FeatureContext['timeout'] | undefined = routeTimers?.timeout
) {
  const linkOf = (event: any) => event.target?.closest?.('a[href]') || null;
  const opts = { capture: true, passive: true };

  listen(
    doc,
    'pointerover',
    (event: any) => {
      if (routesDisposed) return;
      if (event.pointerType && event.pointerType !== 'mouse') return;
      const anchor = linkOf(event);
      dwellCancel?.();
      dwellCancel = null;
      if (anchor && timeout) {
        dwellCancel = timeout(() => {
          dwellCancel = null;
          if (!routesDisposed) prefetchFor(anchor, yielded);
        }, CFG.prefetchDwellMs);
      }
    },
    opts
  );
  listen(
    doc,
    'pointerout',
    () => {
      dwellCancel?.();
      dwellCancel = null;
    },
    opts
  );
  listen(
    doc,
    'pointerdown',
    (event: any) => {
      if (routesDisposed) return;
      const anchor = linkOf(event);
      if (anchor) prefetchFor(anchor, yielded);
    },
    opts
  );
}
