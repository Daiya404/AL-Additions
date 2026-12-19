import { defineModule } from '../../core/registry';
// Tracks whether this built-in module owns FastLoad so `detectStandaloneFastLoad`
// can detect an external standalone script even when both run on the same page.
let builtInRunning = false;
const detectStandaloneFastLoad = (): boolean =>
  !!(win.__ANILIST_FAST_LOAD__ || win.__ANILIST_FAST_LOAD_V4__) && !builtInRunning;

import { CFG, GQL_ORIGIN, MEDIA_ORIGIN, attempt } from './config';
import {
  win,
  doc,
  setCoreHooks,
  setCoreSession,
  setCoreStorage,
  setFastLoadLogs,
  initUserMap,
  registerGlobalBridges,
  unregisterGlobalBridges,
  getViewerFromWindow,
  rememberUser,
  incEpoch,
  setFreshFloor,
  store as gqlStore,
  rpcCache,
  rpcInflight,
  userMap,
  idToUserMap,
  inflight,
  navListeners,
  clearGlobalCache,
  resetRuntimeState
} from './state';
import { installLazyMedia, installRowSkipping, installObserverCoalescing } from './domOptimizers';
import { hookWorker, clearLastAuth } from './worker';
import {
  initRoutes,
  cleanupRoutes,
  loadRoutes,
  triggerEarlyStart,
  scheduleAutoPrefetch,
  installPointerPrefetch
} from './routes';
import { installGraphQLLayer } from './graphql';

defineModule({
  id: 'fastLoad',
  key: 'fastLoadEnabled',
  section: 'AniList Enhancements',
  layer: 'intercept',
  requiresReload: true,
  title: 'AniList Fast Load',
  help: 'Performance optimizer: lazy media, off-screen row skipping, observer coalescing, safe GraphQL cache/de-duplication with stale fallback, navigation prefetch and early request start.',
  debug: {
    label: 'Fast Load',
    title: 'Fast Load Debug',
    help: 'Log GraphQL caching, prefetching, deduplication, and Web Worker RPC activity.',
    channels: {
      rpc: {
        label: 'RPC',
        title: 'Web Worker RPC',
        debug: true,
        help: 'Log Web Worker RPC requests, cache hits/misses, and prefetches.'
      }
    }
  },
  standalone: {
    name: 'AniList Fast Load',
    probe: detectStandaloneFastLoad
  },
  migrate(m) {
    // @migration(from: "v0.9.1", kind: "cleanup", sunset: "2-3 releases")
    m.legacy.del('alfl:workerUrl');
    m.legacy.del('alfl:rpc:listTpl:v2');
    if (!m.storage.get<boolean>('localStorageCleaned', false) && !detectStandaloneFastLoad()) {
      for (const k of [
        'alfl:taxonomy:v1',
        'alfl:routes:v1',
        'alfl:routes:v2',
        'alfl:routes:v3',
        'alfl:routes:v4',
        'alfl:userMap',
        'alfl:workerUrl',
        'alfl:rpc:listTpl:v2'
      ]) {
        m.legacy.delLocal(k);
      }
      m.storage.set('localStorageCleaned', true);
    }
  },
  setup(ctx) {
    // Skip iframes so embedded widgets do not hijack top-level fetch/Worker state.
    if (win.top !== win.self) return;
    if (win.__ANILIST_FAST_LOAD__ || win.__ANILIST_FAST_LOAD_V4__) {
      ctx.setStandalonePaused(true);
      ctx.log.warn(
        'Built-in Fast Load skipped: the standalone AniList Fast Load script is already running. Uninstall it to use the built-in version.'
      );
      return;
    }

    win.__ALA_FAST_LOAD__ = '0.4.3';
    builtInRunning = true;
    setCoreHooks(ctx.hooks);
    setCoreSession(ctx.session);
    setCoreStorage(ctx.storage);
    setFastLoadLogs(ctx.log, ctx.log.channel('rpc'));
    initRoutes({ timeout: ctx.timeout, debounce: ctx.debounce });

    ctx.hooks.registerCacheBridge({
      getGqlStore: () => gqlStore,
      getRpcCache: () => rpcCache,
      getRpcInflight: () => rpcInflight,
      getUserMap: () => userMap,
      getIdMap: () => idToUserMap,
      clear: () => clearGlobalCache(),
      clearAuth: () => clearLastAuth()
    });

    // Dynamic yield guard: if the standalone script loads after us, immediately unhook
    // `window.fetch` and release our fetch-owner lease so both scripts do not double-wrap.
    let yieldedToStandalone = false;
    let uninstallFetch: (() => void) | null = null;
    let releaseFetchOwner: (() => void) | null = null;
    const yielded = (): boolean => {
      if (yieldedToStandalone) return true;
      if (win.__ANILIST_FAST_LOAD__ || win.__ANILIST_FAST_LOAD_V4__) {
        yieldedToStandalone = true;
        uninstallFetch?.();
        uninstallFetch = null;
        releaseFetchOwner?.();
        releaseFetchOwner = null;
        ctx.setStandalonePaused(true);
        ctx.log.warn(
          'Built-in Fast Load paused: the standalone AniList Fast Load script is installed. Uninstall it to use the built-in version.'
        );
      }
      return yieldedToStandalone;
    };

    attempt(() => {
      // Warm DNS/TLS early for AniList API, media CDN, and Google Fonts.
      const parent = doc.head || doc.documentElement;
      for (const [href, cors] of [
        [GQL_ORIGIN, true],
        [MEDIA_ORIGIN, false],
        ['https://fonts.googleapis.com', false],
        ['https://fonts.gstatic.com', true]
      ] as const) {
        if (parent.querySelector(`link[rel="preconnect"][href="${href}"]`)) continue;
        const link = doc.createElement('link');
        link.rel = 'preconnect';
        link.href = href;
        if (cors) link.crossOrigin = '';
        parent.appendChild(link);
      }
    });

    navListeners.length = 0;
    ctx.onNav(() => navListeners.forEach(attempt));

    initUserMap();
    registerGlobalBridges();

    attempt(() => {
      const viewer = getViewerFromWindow();
      if (viewer.name && viewer.id) {
        rememberUser(viewer.name, viewer.id);
        ctx.session.recordHint({ userId: viewer.id, username: viewer.name });
      } else if (viewer.name) {
        ctx.session.recordHint({ username: viewer.name });
      }
    });

    // After >10 minutes hidden, cached RAM entries may be stale and backgrounded fetches may be hung.
    let hiddenAt = 0;
    ctx.listen(doc, 'visibilitychange', () => {
      if (doc.hidden) {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt && Date.now() - hiddenAt > 10 * 60_000) {
        incEpoch();
        setFreshFloor(Date.now());
      }
      inflight.clear();
    });

    if (CFG.gqlTtl > 0 && typeof win.fetch === 'function') {
      uninstallFetch = installGraphQLLayer(yielded);
      releaseFetchOwner = ctx.hooks.markFetchOwner(true);
      ctx.onCleanup(() => {
        uninstallFetch?.();
        uninstallFetch = null;
        releaseFetchOwner?.();
        releaseFetchOwner = null;
      });
      const unhookWorker = attempt(() => hookWorker(yielded));
      if (unhookWorker) ctx.onCleanup(unhookWorker);
    }
    if (CFG.coalesceObservers) {
      const undoObservers = attempt(installObserverCoalescing);
      if (undoObservers) ctx.onCleanup(undoObservers);
    }
    if (CFG.lazyMedia) {
      const undoLazyMedia = attempt(installLazyMedia);
      if (undoLazyMedia) ctx.onCleanup(undoLazyMedia);
    }
    if (CFG.rowSkipping) {
      const undoRowSkipping = attempt(() => installRowSkipping({ addStyle: ctx.addStyle, listen: ctx.listen }));
      if (undoRowSkipping) ctx.onCleanup(undoRowSkipping);
    }

    if (CFG.earlyStart) {
      loadRoutes();
      triggerEarlyStart(yielded);
      navListeners.push(() => triggerEarlyStart(yielded));
    } else if (CFG.prefetch) {
      loadRoutes();
    }

    if (CFG.prefetch) {
      navListeners.push(() => scheduleAutoPrefetch(yielded, 500));
      ctx.ready(() => scheduleAutoPrefetch(yielded, 1000));
      installPointerPrefetch(yielded, ctx.listen, ctx.timeout);
    }

    ctx.onCleanup(() => {
      cleanupRoutes(true);
      navListeners.length = 0;
      resetRuntimeState();
      unregisterGlobalBridges();
      if (win.__ALA_FAST_LOAD__ === '0.4.3') {
        delete win.__ALA_FAST_LOAD__;
      }
      builtInRunning = false;
      setFastLoadLogs(null, null);
      setCoreStorage(null);
      setCoreSession(null);
      setCoreHooks(null);
    });
  }
});
