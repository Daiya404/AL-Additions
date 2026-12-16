import { unsafeWindow } from 'vite-plugin-monkey/dist/client';
import type {
  CleanupFn,
  CoreHooksApi,
  EventArgs,
  EventMap,
  FastLoadCacheBridge,
  GqlFetchEvent,
  GqlFetchListener,
  GqlInterceptContext,
  GqlInterceptResult,
  GqlResponseInterceptor,
  RpcBlocker,
  ServiceMap
} from '../types';
import { createCoreLogger, store } from '../utils/helpers';
import {
  extractRpcPayloadData,
  isSearchCandidateRpc,
  patchRpcResultWithGqlData
} from '../utils/rpcPayload';

const coreLog = createCoreLogger('core');

interface ServiceRecord {
  impl: unknown;
  owner: symbol;
}

interface ServiceWatcherEntry {
  cb: (impl: any) => void | CleanupFn;
  cleanup: CleanupFn | null;
  active: boolean;
  gen: number;
}

class ServiceRegistryImpl {
  private readonly services = new Map<string, ServiceRecord>();
  private readonly watchers = new Map<string, Set<ServiceWatcherEntry>>();

  provide<K extends keyof ServiceMap>(name: K, impl: ServiceMap[K]): CleanupFn {
    const key = String(name);
    const owner = Symbol(key);
    const serviceRecord: ServiceRecord = { impl, owner };
    this.services.set(key, serviceRecord);
    const subs = this.watchers.get(key);
    if (subs) {
      for (const entry of [...subs]) {
        if (!entry.active) continue;
        this.runCleanup(entry);
        if (this.services.get(key) !== serviceRecord) break;
        if (!entry.active) continue;
        this.invokeWatcher(entry, impl, key);
        if (this.services.get(key) !== serviceRecord) break;
      }
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.services.get(key)?.owner !== owner) return;
      this.services.delete(key);
      const currentSubs = this.watchers.get(key);
      if (currentSubs) {
        for (const entry of [...currentSubs]) {
          if (!entry.active) continue;
          this.runCleanup(entry);
          if (this.services.has(key)) break;
        }
      }
    };
  }

  get<K extends keyof ServiceMap>(name: K): ServiceMap[K] | undefined {
    return this.services.get(String(name))?.impl as ServiceMap[K] | undefined;
  }

  onAvailable<K extends keyof ServiceMap>(
    name: K,
    cb: (impl: ServiceMap[K]) => void | CleanupFn
  ): CleanupFn {
    const key = String(name);
    const entry: ServiceWatcherEntry = {
      cb,
      cleanup: null,
      active: true,
      gen: 0
    };
    let subs = this.watchers.get(key);
    if (!subs) {
      subs = new Set();
      this.watchers.set(key, subs);
    }
    subs.add(entry);

    const current = this.services.get(key);
    if (current) {
      this.invokeWatcher(entry, current.impl as ServiceMap[K], key);
    }

    return () => {
      if (!entry.active) return;
      entry.active = false;
      this.runCleanup(entry);
      subs?.delete(entry);
      if (subs && subs.size === 0 && this.watchers.get(key) === subs) {
        this.watchers.delete(key);
      }
    };
  }

  private invokeWatcher(entry: ServiceWatcherEntry, impl: any, key: string): void {
    const myGen = ++entry.gen;
    try {
      const res = entry.cb(impl);
      if (typeof res === 'function') {
        if (entry.active && entry.gen === myGen) {
          this.runCleanup(entry);
          entry.cleanup = res;
        } else {
          try {
            res();
          } catch (e) {
            coreLog.error('Service subscriber cleanup failed:', e);
          }
        }
      } else if (entry.gen === myGen) {
        entry.cleanup = null;
      }
    } catch (e) {
      coreLog.error(`Service watcher for "${key}" failed:`, e);
    }
  }

  private runCleanup(entry: { cleanup: CleanupFn | null }): void {
    if (!entry.cleanup) return;
    const fn = entry.cleanup;
    entry.cleanup = null;
    try {
      fn();
    } catch (e) {
      coreLog.error('Service subscriber cleanup failed:', e);
    }
  }
}

interface EventListenerEntry {
  cb: (payload?: any) => void;
  active: boolean;
}

class EventBusImpl {
  private readonly listeners = new Map<string, Set<EventListenerEntry>>();
  private readonly retained = new Map<string, { payload: unknown; owner?: symbol }>();

  private dispatch(key: string, payload: unknown): void {
    const set = this.listeners.get(key);
    if (!set) return;
    for (const entry of [...set]) {
      if (!entry.active) continue;
      try {
        entry.cb(payload);
      } catch (e) {
        coreLog.error(`Event listener for "${key}" failed:`, e);
      }
    }
  }

  emit<K extends keyof EventMap>(event: K, ...args: EventArgs<EventMap[K]>): void {
    const key = String(event);
    const [payload] = args;
    const existing = this.retained.get(key);
    if (existing) {
      existing.payload = payload;
    }
    this.dispatch(key, payload);
  }

  emitRetained<K extends keyof EventMap>(event: K, ...args: EventArgs<EventMap[K]>): void {
    const key = String(event);
    const [payload] = args;
    this.retained.set(key, { payload });
    this.dispatch(key, payload);
  }

  on<K extends keyof EventMap>(event: K, cb: (payload: EventMap[K]) => void): CleanupFn {
    const key = String(event);
    const entry: EventListenerEntry = { cb, active: true };
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(entry);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      set?.delete(entry);
      if (set && set.size === 0 && this.listeners.get(key) === set) {
        this.listeners.delete(key);
      }
    };
  }

  onRetained<K extends keyof EventMap>(event: K, cb: (payload: EventMap[K]) => void): CleanupFn {
    const key = String(event);
    const unsub = this.on(event, cb);
    if (this.retained.has(key)) {
      const entry = this.retained.get(key)!;
      try {
        cb(entry.payload as EventMap[K]);
      } catch (e) {
        coreLog.error(`Retained event listener for "${key}" failed:`, e);
      }
    }
    return unsub;
  }

  /** @internal */
  emitRetainedOwned<K extends keyof EventMap>(owner: symbol, event: K, ...args: EventArgs<EventMap[K]>): void {
    const key = String(event);
    const [payload] = args;
    this.retained.set(key, { payload, owner });
    this.dispatch(key, payload);
  }

  /** @internal */
  clearRetainedByOwner(owner: symbol): void {
    for (const [key, entry] of [...this.retained]) {
      if (entry.owner === owner) {
        this.retained.delete(key);
      }
    }
  }
}

export const ServiceRegistry = new ServiceRegistryImpl();
export const EventBus = new EventBusImpl();

function isUrlLike(input: unknown, win: any): input is URL | { href: string } {
  if (!input || typeof input !== 'object') return false;
  if (typeof URL !== 'undefined' && input instanceof URL) return true;
  const WinURL = win?.URL;
  if (typeof WinURL === 'function' && input instanceof WinURL) return true;
  return typeof (input as any).href === 'string' && typeof (input as any).url !== 'string';
}

function isRequestLike(input: unknown, win: any): input is Request {
  if (!input || typeof input !== 'object') return false;
  if (typeof Request !== 'undefined' && input instanceof Request) return true;
  const WinRequest = win?.Request;
  return typeof WinRequest === 'function' && input instanceof WinRequest;
}

function resolvePageWindow(): Window {
  return (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window) as Window;
}

function isAniListGraphqlUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (rawUrl === '/graphql') return true;
  try {
    const u = new URL(rawUrl, location.href);
    return (
      u.origin === 'https://graphql.anilist.co' ||
      (u.hostname === 'anilist.co' && u.pathname.replace(/\/$/, '') === '/graphql')
    );
  } catch {
    return false;
  }
}

interface HookEntry<T> {
  cb: T;
  active: boolean;
}

function normalizeGqlQuery(query: unknown): string {
  return typeof query === 'string' ? query : String(query ?? '');
}

function normalizeGqlVariables(variables: unknown): Record<string, any> {
  return variables && typeof variables === 'object' && !Array.isArray(variables) ? variables : {};
}

function normalizeBearerHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  return /^Bearer\s+\S/i.test(trimmed) ? trimmed : null;
}

export const CoreHooks: CoreHooksApi = (() => {
  let clearingDepth = 0;
  let cacheBridge: FastLoadCacheBridge | null = null;
  let cacheBridgeOwner: symbol | null = null;
  const fetchOwners = new Set<symbol>();
  const isFetchOwned = (): boolean => fetchOwners.size > 0;
  const workerOwners = new Set<symbol>();
  const isWorkerOwned = (): boolean => workerOwners.size > 0;
  const gqlListeners = new Set<HookEntry<GqlFetchListener>>();
  const gqlInterceptors = new Set<HookEntry<GqlResponseInterceptor>>();
  const rpcBlockers = new Set<HookEntry<RpcBlocker>>();
  const prefetchTokens = new Set<symbol>();

  let fallbackInstalled = false;
  let fallbackTargetWin: any = null;
  let origFetch: typeof fetch | null = null;
  let wrappedFetch: typeof fetch | null = null;
  let deactivateFallback: (() => void) | null = null;

  let fallbackWorkerInstalled = false;
  let fallbackWorkerTargetWin: any = null;
  let origWorkerCtor: any = null;
  let ProxiedFallbackWorker: any = null;
  let fallbackWorkerProto: any = null;
  let origWorkerPost: any = null;
  let wrappedFallbackPost: any = null;
  let deactivateFallbackWorker: (() => void) | null = null;
  const fallbackWorkerWatched = new WeakSet<object>();
  const fallbackBypassMessages = new WeakSet<object>();
  const fallbackWorkerPending = new WeakMap<
    object,
    Map<
      string,
      {
        url: string;
        query: string;
        variables: Record<string, any>;
        operationName?: string;
      }
    >
  >();

  function syncMirror(): void {
    try {
      const win = resolvePageWindow() as any;
      const snapshot = {
        sessionClearing: clearingDepth > 0,
        fetchOwner: isFetchOwned(),
        workerOwner: isWorkerOwned(),
        hasCacheBridge: !!cacheBridge,
        rpcBlockers: rpcBlockers.size,
        prefetchSuppressed: prefetchTokens.size > 0,
        gqlSubscribers: gqlListeners.size,
        gqlInterceptors: gqlInterceptors.size
      };
      const existing = win.__alaCoreMirror;
      if (existing && typeof existing === 'object' && !Object.isFrozen(existing)) {
        try {
          Object.assign(existing, snapshot);
          return;
        } catch {}
      }
      try {
        win.__alaCoreMirror = snapshot;
      } catch {}
    } catch {}
  }

  function hasActiveFallbackHooks(): boolean {
    return gqlListeners.size > 0 || gqlInterceptors.size > 0;
  }

  function installFallbackFetch(): void {
    const win = resolvePageWindow() as any;
    const host = win?.location?.hostname || location.hostname;
    if (fallbackInstalled || isFetchOwned() || !hasActiveFallbackHooks()) return;
    if (host !== 'anilist.co') return;

    const currentFetch = typeof win.fetch === 'function' ? win.fetch : typeof fetch === 'function' ? fetch : null;
    if (!currentFetch) return;

    const localOrig = currentFetch;
    let instanceActive = true;
    const canIntercept = (): boolean => {
      const curHost = win?.location?.hostname || location.hostname;
      return instanceActive && !isFetchOwned() && hasActiveFallbackHooks() && curHost === 'anilist.co';
    };

    origFetch = localOrig;
    fallbackTargetWin = win;
    deactivateFallback = () => {
      instanceActive = false;
    };

    wrappedFetch = async function (this: any, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const args = arguments;
      if (!canIntercept()) {
        return localOrig.apply(this ?? win, args as any);
      }

      const rawUrl =
        typeof input === 'string'
          ? input
          : isUrlLike(input, win)
          ? input.href
          : typeof (input as Request)?.url === 'string'
          ? (input as Request).url
          : '';
      const method = (
        init?.method ||
        (input && typeof (input as Request).method === 'string' ? (input as Request).method : 'GET')
      ).toUpperCase();

      if (method !== 'POST' || !isAniListGraphqlUrl(rawUrl)) {
        return localOrig.apply(this ?? win, args as any);
      }

      let parsedBody: any = null;
      try {
        if (typeof init?.body === 'string') {
          parsedBody = JSON.parse(init.body);
        } else if (
          isRequestLike(input, win) &&
          !(input as Request).bodyUsed &&
          typeof (input as Request).clone === 'function'
        ) {
          const text = await (input as Request).clone().text();
          if (text) parsedBody = JSON.parse(text);
        }
      } catch {}

      if (!canIntercept()) {
        return localOrig.apply(this ?? win, args as any);
      }

      const query = typeof parsedBody?.query === 'string' ? parsedBody.query : '';
      const variables = normalizeGqlVariables(parsedBody?.variables);
      const operationName =
        typeof parsedBody?.operationName === 'string' ? parsedBody.operationName : undefined;

      if (query) {
        emitGqlFetch({
          phase: 'request',
          url: rawUrl,
          query,
          variables,
          operationName
        });
      }

      const res = await localOrig.apply(this ?? win, args as any);

      if (query && canIntercept()) {
        const hasInterceptors = gqlInterceptors.size > 0;
        const hasListeners = gqlListeners.size > 0;
        let data: any = undefined;
        let errors: GqlFetchEvent['errors'] = undefined;
        let parsedOk = false;
        let finalRes = res;

        if ((hasInterceptors || hasListeners) && res && !res.bodyUsed && typeof res.clone === 'function') {
          try {
            const json = await res.clone().json();
            parsedOk = json !== null && typeof json === 'object';
            data = json?.data;
            errors = Array.isArray(json?.errors) ? json.errors : undefined;
          } catch {}
        }

        if (hasInterceptors && parsedOk && canIntercept()) {
          const patched = await applyGqlInterceptors({
            url: rawUrl,
            query,
            variables,
            operationName,
            status: res.status,
            ok: res.ok,
            data,
            errors,
            signal: init?.signal ?? (isRequestLike(input, win) ? (input as Request).signal : undefined)
          });
          if (patched) {
            if (patched.data !== undefined) data = patched.data;
            if (patched.errors !== undefined) errors = patched.errors;
            const HeadersCtor = win.Headers || Headers;
            const ResponseCtor = win.Response || Response;
            const headers = new HeadersCtor();
            try {
              for (const [k, v] of (res.headers as any).entries()) {
                if (!/^(?:content-encoding|content-length|transfer-encoding)$/i.test(k)) {
                  headers.set(k, v);
                }
              }
            } catch {}
            if (!headers.has('content-type')) headers.set('content-type', 'application/json');
            const bodyObj: Record<string, any> = { data };
            if (errors !== undefined) bodyObj.errors = errors;
            finalRes = new ResponseCtor(JSON.stringify(bodyObj), {
              status: res.status || 200,
              statusText: res.statusText || 'OK',
              headers
            });
          }
        }

        if (hasListeners && canIntercept()) {
          emitGqlFetch({
            phase: 'response',
            url: rawUrl,
            query,
            variables,
            operationName,
            status: finalRes.status,
            ok: finalRes.ok,
            data,
            errors
          });
        }

        return finalRes;
      }

      return res;
    } as typeof fetch;

    try {
      win.fetch = wrappedFetch;
      fallbackInstalled = true;
    } catch {
      instanceActive = false;
      deactivateFallback = null;
      origFetch = null;
      wrappedFetch = null;
      fallbackTargetWin = null;
    }
  }

  function uninstallFallbackFetch(): void {
    if (!fallbackInstalled) return;
    deactivateFallback?.();
    deactivateFallback = null;
    try {
      if (fallbackTargetWin && fallbackTargetWin.fetch === wrappedFetch && origFetch) {
        fallbackTargetWin.fetch = origFetch;
      }
    } catch {}
    fallbackInstalled = false;
    origFetch = null;
    wrappedFetch = null;
    fallbackTargetWin = null;
  }

  function installFallbackWorker(): void {
    const win = resolvePageWindow() as any;
    const host = win?.location?.hostname || location.hostname;
    if (fallbackWorkerInstalled || isWorkerOwned() || !hasActiveFallbackHooks()) return;
    if (host !== 'anilist.co') return;

    const currentCtor = win?.Worker;
    if (!currentCtor?.prototype || typeof currentCtor.prototype.postMessage !== 'function') return;
    if ((currentCtor.prototype as any).__alfl_hooked || (currentCtor.prototype as any).__ala_fallback_worker_hooked) {
      return;
    }

    let instanceActive = true;
    const canInterceptWorker = (): boolean => {
      const curHost = win?.location?.hostname || location.hostname;
      return instanceActive && !isWorkerOwned() && hasActiveFallbackHooks() && curHost === 'anilist.co';
    };

    const onFallbackWorkerMessage = function (this: any, ev: MessageEvent) {
      const d: any = ev?.data;
      if (!d || d.type !== 'RPC') return;
      if (typeof d === 'object' && fallbackBypassMessages.has(d)) return;

      const id = String(d.id ?? '');
      const worker = (ev?.currentTarget || ev?.target || this) as object | null;
      const pMap = worker ? fallbackWorkerPending.get(worker) : undefined;
      const pending = pMap?.get(id);
      if (!pending) return;
      pMap!.delete(id);

      if (!canInterceptWorker()) return;

      const hasInterceptors = gqlInterceptors.size > 0;
      const hasListeners = gqlListeners.size > 0;
      if (!hasInterceptors && !hasListeners) return;

      const errors: GqlFetchEvent['errors'] =
        d.error != null
          ? [{ message: String(d.error) }]
          : Array.isArray(d.result?.errors)
          ? d.result.errors
          : undefined;
      const extracted =
        d.error == null ? extractRpcPayloadData(d.result, pending.query) : { gqlData: undefined, isNormalized: false };
      const shouldIntercept =
        hasInterceptors &&
        d.error == null &&
        extracted.gqlData !== undefined &&
        isSearchCandidateRpc(pending.query, pending.variables);

      if (shouldIntercept) {
        ev.stopImmediatePropagation();
        void (async () => {
          let finalData = extracted.gqlData;
          let finalErrors = errors;
          let replyMsg: any = d;
          try {
            const patched = await applyGqlInterceptors({
              url: pending.url,
              query: pending.query,
              variables: pending.variables,
              operationName: pending.operationName,
              status: 200,
              ok: true,
              data: extracted.gqlData,
              errors
            });
            if (patched) {
              if (patched.data !== undefined) finalData = patched.data;
              if (patched.errors !== undefined) finalErrors = patched.errors;
              const patchedResult = patchRpcResultWithGqlData(d.result, finalData, extracted);
              replyMsg = { ...d, result: patchedResult };
            }
          } catch (e) {
            coreLog.error('Fallback Worker RPC interceptor failed:', e);
          }

          if (hasListeners) {
            emitGqlFetch({
              phase: 'response',
              url: pending.url,
              query: pending.query,
              variables: pending.variables,
              operationName: pending.operationName,
              status: d.error == null ? 200 : 500,
              ok: d.error == null,
              data: finalData,
              errors: finalErrors
            });
          }

          try {
            if (replyMsg && typeof replyMsg === 'object') {
              fallbackBypassMessages.add(replyMsg);
            }
            const MessageEventCtor = win.MessageEvent || MessageEvent;
            (worker as EventTarget).dispatchEvent(new MessageEventCtor('message', { data: replyMsg }));
          } catch (e) {
            coreLog.error('Failed to re-dispatch Worker RPC message:', e);
          }
        })();
        return;
      }

      if (hasListeners) {
        emitGqlFetch({
          phase: 'response',
          url: pending.url,
          query: pending.query,
          variables: pending.variables,
          operationName: pending.operationName,
          status: d.error == null ? 200 : 500,
          ok: d.error == null,
          data: extracted.gqlData,
          errors
        });
      }
    };

    const attachWorkerListener = (worker: any): void => {
      if (!worker || typeof worker !== 'object' || fallbackWorkerWatched.has(worker)) return;
      fallbackWorkerWatched.add(worker);
      try {
        const prevOnMsg = typeof worker.onmessage === 'function' ? worker.onmessage : null;
        if (prevOnMsg) {
          worker.onmessage = null;
          worker.addEventListener('message', onFallbackWorkerMessage);
          worker.onmessage = prevOnMsg;
        } else {
          worker.addEventListener('message', onFallbackWorkerMessage);
        }
      } catch {
        try {
          worker.addEventListener?.('message', onFallbackWorkerMessage);
        } catch {}
      }
    };

    const localOrigCtor = currentCtor;
    const localProto = currentCtor.prototype;
    const localOrigPost = localProto.postMessage;

    origWorkerCtor = localOrigCtor;
    fallbackWorkerTargetWin = win;
    fallbackWorkerProto = localProto;
    origWorkerPost = localOrigPost;
    deactivateFallbackWorker = () => {
      instanceActive = false;
    };

    try {
      ProxiedFallbackWorker = function (this: any, scriptURL: string | URL, options?: WorkerOptions) {
        const instance =
          options !== undefined ? new localOrigCtor(scriptURL, options) : new localOrigCtor(scriptURL);
        if (canInterceptWorker()) {
          attachWorkerListener(instance);
        }
        return instance;
      } as any;
      ProxiedFallbackWorker.prototype = localProto;
      ProxiedFallbackWorker.__ala_fallback_worker_ctor_hooked = true;
      win.Worker = ProxiedFallbackWorker;
    } catch {
      ProxiedFallbackWorker = null;
    }

    wrappedFallbackPost = function (this: Worker, data: any, ...rest: any[]) {
      try {
        if (
          canInterceptWorker() &&
          data &&
          data.type === 'RPC' &&
          data.method === 'fetch' &&
          Array.isArray(data.params) &&
          data.params.length >= 2 &&
          isAniListGraphqlUrl(String(data.params[0] || ''))
        ) {
          const id = String(data.id ?? '');
          if (!id.startsWith('alfl_prefetch_')) {
            attachWorkerListener(this);
            const url = String(data.params[0] || '/graphql');
            const query = normalizeGqlQuery(data.params[1]);
            const variables = normalizeGqlVariables(data.params[2]);
            const opMatch = query.match(/^\s*(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/);
            const operationName = opMatch ? opMatch[1] : undefined;

            if (gqlListeners.size > 0 && query) {
              emitGqlFetch({
                phase: 'request',
                url,
                query,
                variables,
                operationName
              });
            }

            if (query && data.id != null) {
              let pMap = fallbackWorkerPending.get(this);
              if (!pMap) {
                pMap = new Map();
                fallbackWorkerPending.set(this, pMap);
              }
              pMap.set(id, { url, query, variables, operationName });
            }
          }
        }
      } catch {}
      return localOrigPost.apply(this, [data, ...rest] as any);
    };

    try {
      (localProto as any).__ala_fallback_worker_hooked = true;
      localProto.postMessage = wrappedFallbackPost;
      fallbackWorkerInstalled = true;
    } catch {
      uninstallFallbackWorker();
    }
  }

  function uninstallFallbackWorker(): void {
    deactivateFallbackWorker?.();
    deactivateFallbackWorker = null;
    try {
      if (fallbackWorkerTargetWin && ProxiedFallbackWorker && fallbackWorkerTargetWin.Worker === ProxiedFallbackWorker) {
        fallbackWorkerTargetWin.Worker = origWorkerCtor;
      }
      if (ProxiedFallbackWorker) {
        delete ProxiedFallbackWorker.__ala_fallback_worker_ctor_hooked;
      }
    } catch {}
    try {
      if (fallbackWorkerProto) {
        if (fallbackWorkerProto.postMessage === wrappedFallbackPost && origWorkerPost) {
          fallbackWorkerProto.postMessage = origWorkerPost;
        }
        delete fallbackWorkerProto.__ala_fallback_worker_hooked;
      }
    } catch {}
    fallbackWorkerInstalled = false;
    fallbackWorkerTargetWin = null;
    origWorkerCtor = null;
    ProxiedFallbackWorker = null;
    fallbackWorkerProto = null;
    origWorkerPost = null;
    wrappedFallbackPost = null;
  }

  function emitGqlFetch(event: GqlFetchEvent): void {
    if (!event || typeof event !== 'object') return;
    const query = normalizeGqlQuery(event.query);
    const variables = normalizeGqlVariables(event.variables);
    const normalizedEvent: GqlFetchEvent =
      query === event.query && variables === event.variables ? event : { ...event, query, variables };
    for (const entry of [...gqlListeners]) {
      if (!entry.active) continue;
      try {
        entry.cb(normalizedEvent);
      } catch (e) {
        coreLog.error('onGqlFetch listener failed:', e);
      }
    }
  }

  async function applyGqlInterceptors(ctx: GqlInterceptContext): Promise<GqlInterceptResult | null> {
    if (gqlInterceptors.size === 0 || !ctx || typeof ctx !== 'object') return null;
    const query = normalizeGqlQuery(ctx.query);
    const variables = normalizeGqlVariables(ctx.variables);
    let currentData = ctx.data;
    let currentErrors = ctx.errors;
    let modified = false;

    for (const entry of [...gqlInterceptors]) {
      if (!entry.active) continue;
      if (ctx.signal?.aborted) break;
      try {
        const res = await entry.cb({
          ...ctx,
          query,
          variables,
          data: currentData,
          errors: currentErrors
        });
        if (res && typeof res === 'object') {
          if ('data' in res && res.data !== undefined) {
            currentData = res.data;
            modified = true;
          }
          if ('errors' in res && res.errors !== undefined) {
            currentErrors = res.errors;
            modified = true;
          }
        }
      } catch (e) {
        coreLog.error('interceptGql handler failed:', e);
      }
    }

    if (!modified) return null;
    const result: GqlInterceptResult = { data: currentData };
    if (currentErrors !== undefined) result.errors = currentErrors;
    return result;
  }

  return {
    setSessionClearing(active: boolean): void {
      clearingDepth = Math.max(0, clearingDepth + (active ? 1 : -1));
      syncMirror();
    },
    isSessionClearing(): boolean {
      return clearingDepth > 0;
    },
    getAuthHeader(): string | null {
      return normalizeBearerHeader(store.get<unknown>('al_token_auth', null));
    },
    setAuthHeader(header: string | null): void {
      if (clearingDepth > 0) return;
      if (header == null) {
        store.del('al_token_auth');
        return;
      }
      const valid = normalizeBearerHeader(header);
      if (!valid) return;
      store.set('al_token_auth', valid);
    },
    clearAuth(): void {
      try {
        store.del('al_token_auth');
      } catch (e) {
        coreLog.error('Failed to clear stored auth header:', e);
      }
      try {
        cacheBridge?.clearAuth();
      } catch (e) {
        coreLog.error('cacheBridge.clearAuth failed:', e);
      }
    },
    registerCacheBridge(bridge: FastLoadCacheBridge): CleanupFn {
      let active = true;
      const owner = Symbol('cache-bridge');
      cacheBridge = bridge;
      cacheBridgeOwner = owner;
      syncMirror();
      return () => {
        if (!active) return;
        active = false;
        if (cacheBridgeOwner === owner) {
          cacheBridge = null;
          cacheBridgeOwner = null;
          syncMirror();
        }
      };
    },
    getCacheBridge(): FastLoadCacheBridge | null {
      return cacheBridge;
    },
    markFetchOwner(active: boolean): CleanupFn {
      if (!active) {
        if (!isFetchOwned() && hasActiveFallbackHooks()) {
          installFallbackFetch();
        }
        syncMirror();
        return () => {};
      }
      let released = false;
      const token = Symbol('fetch-owner');
      fetchOwners.add(token);
      uninstallFallbackFetch();
      syncMirror();
      return () => {
        if (released) return;
        released = true;
        fetchOwners.delete(token);
        if (!isFetchOwned() && hasActiveFallbackHooks()) {
          installFallbackFetch();
        }
        syncMirror();
      };
    },
    markWorkerOwner(active: boolean): CleanupFn {
      if (!active) {
        if (!isWorkerOwned() && hasActiveFallbackHooks()) {
          installFallbackWorker();
        }
        syncMirror();
        return () => {};
      }
      let released = false;
      const token = Symbol('worker-owner');
      workerOwners.add(token);
      uninstallFallbackWorker();
      syncMirror();
      return () => {
        if (released) return;
        released = true;
        workerOwners.delete(token);
        if (!isWorkerOwned() && hasActiveFallbackHooks()) {
          installFallbackWorker();
        }
        syncMirror();
      };
    },
    hasGqlFetchSubscribers(): boolean {
      return gqlListeners.size > 0;
    },
    emitGqlFetch,
    onGqlFetch(cb: GqlFetchListener): CleanupFn {
      const entry: HookEntry<GqlFetchListener> = { cb, active: true };
      gqlListeners.add(entry);
      installFallbackFetch();
      installFallbackWorker();
      syncMirror();
      return () => {
        if (!entry.active) return;
        entry.active = false;
        gqlListeners.delete(entry);
        if (!hasActiveFallbackHooks()) {
          uninstallFallbackFetch();
          uninstallFallbackWorker();
        }
        syncMirror();
      };
    },
    hasGqlInterceptors(): boolean {
      return gqlInterceptors.size > 0;
    },
    interceptGql(fn: GqlResponseInterceptor): CleanupFn {
      const entry: HookEntry<GqlResponseInterceptor> = { cb: fn, active: true };
      gqlInterceptors.add(entry);
      installFallbackFetch();
      installFallbackWorker();
      syncMirror();
      return () => {
        if (!entry.active) return;
        entry.active = false;
        gqlInterceptors.delete(entry);
        if (!hasActiveFallbackHooks()) {
          uninstallFallbackFetch();
          uninstallFallbackWorker();
        }
        syncMirror();
      };
    },
    applyGqlInterceptors,
    blockRpc(fn: RpcBlocker): CleanupFn {
      const entry: HookEntry<RpcBlocker> = { cb: fn, active: true };
      rpcBlockers.add(entry);
      syncMirror();
      return () => {
        if (!entry.active) return;
        entry.active = false;
        rpcBlockers.delete(entry);
        syncMirror();
      };
    },
    isRpcBlocked(query: string, variables: Record<string, any>): boolean {
      const normalizedQuery = normalizeGqlQuery(query);
      const normalizedVars = normalizeGqlVariables(variables);
      for (const entry of [...rpcBlockers]) {
        if (!entry.active) continue;
        try {
          if (entry.cb(normalizedQuery, normalizedVars)) return true;
        } catch (e) {
          coreLog.error('RPC blocker failed:', e);
        }
      }
      return false;
    },
    setPrefetchPaused(paused: boolean): CleanupFn {
      if (!paused) return () => {};
      let active = true;
      const token = Symbol('prefetch-pause');
      prefetchTokens.add(token);
      syncMirror();
      return () => {
        if (!active) return;
        active = false;
        prefetchTokens.delete(token);
        syncMirror();
      };
    },
    isPrefetchSuppressed(): boolean {
      return prefetchTokens.size > 0;
    }
  };
})();
