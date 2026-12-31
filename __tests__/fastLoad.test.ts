import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { bootModuleForTest, runMigrations } from '../src/core/registry';
import { CoreHooks } from '../src/core/bus';
import { Settings, ROWS } from '../src/settings/settings';
import { store as gmStore } from '../src/utils/helpers';
import { AniList } from '../src/api/anilist';
import { bootModuleForTest as _boot, disposeFeature, runMigrations as _runMig } from '../src/core/registry';
import {
  setPausedUntil,
  store as flStore,
  rpcCache as flRpcCache,
  userMap as flUserMap,
  idToUserMap as flIdToUserMap,
  pausedUntil as flPausedUntil,
  freshFloor as flFreshFloor
} from '../src/modules/fastLoad/state';
import {
  isTaxonomyQuery,
  isViewerQuery,
  isUnfilteredMediaListVars,
  isUnfilteredMediaListQuery,
  hashMediaListSelection,
  buildQueryCacheKey,
  isRpcBlocked,
  getQueryTtl,
  MEDIA_LIST_TTL_MS,
  SLOW_ENTITY_TTL_MS
} from '../src/modules/fastLoad/helpers';
import { makeKey } from '../src/modules/fastLoad/graphql';
import {
  learned,
  learnedRpc,
  loadRoutes,
  initRoutes,
  cleanupRoutes,
  rememberRpcQuery,
  scheduleAutoPrefetch,
  autoPrefetchListsForCurrentRoute,
  prefetchFor
} from '../src/modules/fastLoad/routes';
import {
  rpcKey,
  prefetchWorkerList,
  hookWorker,
  extractUsersFromRpcResult,
  lastAuth as flLastAuth,
  workerUrl as flWorkerUrl
} from '../src/modules/fastLoad/worker';
import {
  installLazyMedia,
  installRowSkipping,
  installObserverCoalescing
} from '../src/modules/fastLoad/domOptimizers';

import '../src/settings/devMode';
import '../src/modules/fastLoad';

describe('FastLoad: GraphQL Performance & Cache Engine', () => {
  let mockNativeFetch = vi.fn();

  function createJsonResponse(data: any, status = 200, statusText = 'OK') {
    return new Response(JSON.stringify(data), {
      status,
      statusText,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Drain async snapshot cloning/caching microtasks launched by `cachedFetch` before assertions.
  const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 15));

  beforeAll(async () => {
    // Install mock `fetch` and `unsafeWindow` before booting so `installGraphQLLayer` binds our mock.
    window.fetch = ((...args: any[]) => mockNativeFetch(...args)) as any;
    (window as any).unsafeWindow = window;

    await bootModuleForTest('fastLoad');
  });

  beforeEach(() => {
    mockNativeFetch.mockReset();
    window.localStorage.clear();
    setPausedUntil(0);
    initRoutes();

    if (typeof (window as any).__ALFL_CLEAR__ === 'function') {
      (window as any).__ALFL_CLEAR__();
    }

    for (const k of gmStore.list()) {
      if (k.includes('taxonomy:') || k === 'ala_mod_fastLoad_rpc:listTpl:v2') {
        gmStore.del(k);
      }
    }

    const stats = (window as any).__ALFL_STATS__;
    if (stats) {
      stats.graphqlRequests = 0;
      stats.cacheHits = 0;
      stats.deduped = 0;
      stats.staleServed = 0;
    }
  });

  describe('Module Initialization & Global Flags', () => {
    it('registers FastLoad version flag and internal inspection hooks', () => {
      expect((window as any).__ALA_FAST_LOAD__).toBe('0.4.3');
      expect((window as any).__ALFL_STATS__).toBeDefined();
      expect(typeof (window as any).__ALFL_CLEAR__).toBe('function');
    });
  });

  describe('Query Normalization & Cache Key Equivalence', () => {
    it('normalizes whitespace, newlines, and comments to serve cache hits', async () => {
      const responseData = { data: { Media: { id: 1, title: { romaji: 'Cowboy Bebop' } } } };
      mockNativeFetch.mockResolvedValueOnce(createJsonResponse(responseData));

      const queryA = 'query MediaList { # fetch media\n Media(id: 1) { id title { romaji } } }';
      const res1 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: queryA })
      });
      const data1 = await res1.json();

      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
      expect(data1).toEqual(responseData);

      await flushAsync();

      const queryB = `
        query MediaList {
          Media( id : 1 ) {
            id
            title {
              romaji
            }
          }
        }
      `;
      const res2 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: queryB })
      });
      const data2 = await res2.json();

      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
      expect(data2).toEqual(responseData);
      expect((window as any).__ALFL_STATS__.cacheHits).toBe(1);
    });

    it('normalizes variable key ordering via stable serialization', async () => {
      const responseData = { data: { Page: { media: [] } } };
      mockNativeFetch.mockResolvedValueOnce(createJsonResponse(responseData));

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'query Search($season: MediaSeason, $year: Int) { Page { media { id } } }',
          variables: { season: 'FALL', year: 2024 }
        })
      });

      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'query Search($season: MediaSeason, $year: Int) { Page { media { id } } }',
          variables: { year: 2024, season: 'FALL' }
        })
      });

      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
      expect((window as any).__ALFL_STATS__.cacheHits).toBe(1);
    });

    it('maps MediaListCollection queries with userName to userId alias', async () => {
      gmStore.set('al_username', 'MatiX');
      gmStore.set('al_user_id', 9999);

      const responseData = { data: { MediaListCollection: { lists: [] } } };
      mockNativeFetch.mockResolvedValueOnce(createJsonResponse(responseData));

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'query GetMediaList { MediaListCollection(userName: "MatiX", type: ANIME) { lists { name } } }',
          variables: { userName: 'MatiX', type: 'ANIME' }
        })
      });

      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'query GetMediaList { MediaListCollection(userId: 9999, type: ANIME) { lists { name } } }',
          variables: { userId: 9999, type: 'ANIME' }
        })
      });

      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
      expect((window as any).__ALFL_STATS__.cacheHits).toBe(1);
    });
  });

  describe('Concurrent Request Deduplication (In-Flight Coalescing)', () => {
    it('coalesces multiple concurrent identical requests into a single network call', async () => {
      let resolveFetch!: (res: Response) => void;
      const pendingPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
      mockNativeFetch.mockReturnValue(pendingPromise);

      const requestBody = JSON.stringify({
        query: 'query InflightTest { Viewer { id name } }'
      });

      const req1 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody
      });
      const req2 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody
      });
      const req3 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody
      });

      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);

      resolveFetch(createJsonResponse({ data: { Viewer: { id: 100, name: 'Tester' } } }));

      const [res1, res2, res3] = await Promise.all([req1, req2, req3]);
      const [d1, d2, d3] = await Promise.all([res1.json(), res2.json(), res3.json()]);

      expect(d1).toEqual(d2);
      expect(d2).toEqual(d3);
      expect((window as any).__ALFL_STATS__.deduped).toBe(2);
    });
  });

  describe('Cache Invalidation & Epoch Bumping', () => {
    it('clears cache and increments epoch upon executing a GraphQL mutation', async () => {
      const queryData = { data: { Media: { id: 50 } } };
      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(queryData))
        .mockResolvedValueOnce(createJsonResponse({ data: { SaveMediaListEntry: { id: 1 } } }))
        .mockResolvedValueOnce(createJsonResponse(queryData));

      const queryBody = JSON.stringify({ query: 'query GetMedia { Media(id: 50) { id } }' });

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: queryBody
      });
      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'mutation UpdateListEntry($id: Int) { SaveMediaListEntry(id: $id) { id } }',
          variables: { id: 50 }
        })
      });
      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(2);

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: queryBody
      });
      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(3);
    });

    it('invalidates cache when manually calling __ALFL_CLEAR__', async () => {
      const queryData = { data: { Page: { media: [{ id: 101 }] } } };
      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(queryData))
        .mockResolvedValueOnce(createJsonResponse(queryData));

      const queryBody = JSON.stringify({ query: 'query MediaCatalog { Page { media { id } } }' });

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: queryBody
      });
      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);

      await new Promise((r) => setTimeout(r, 15));

      (window as any).__ALFL_CLEAR__();

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: queryBody
      });
      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('Error Handling, Volatile Queries & Stale Fallback', () => {
    it('never caches volatile queries such as notifications or activities', async () => {
      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse({ data: { Activity: { id: 1 } } }))
        .mockResolvedValueOnce(createJsonResponse({ data: { Activity: { id: 1 } } }));

      const volatileBody = JSON.stringify({
        query: 'query GetActivities { Activity(id: 1) { id type } }'
      });

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: volatileBody
      });
      await flushAsync();

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: volatileBody
      });
      await flushAsync();

      expect(mockNativeFetch).toHaveBeenCalledTimes(2);
      expect((window as any).__ALFL_STATS__.cacheHits).toBe(0);
    });

    it('rejects caching responses containing GraphQL syntax or runtime errors', async () => {
      const errorResponse = { errors: [{ message: 'Field does not exist', status: 400 }] };
      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(errorResponse, 200))
        .mockResolvedValueOnce(createJsonResponse({ data: { Media: { id: 1 } } }, 200));

      const queryBody = JSON.stringify({ query: 'query ErrorQuery { NonExistentField }' });

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: queryBody
      });
      await flushAsync();

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: queryBody
      });
      await flushAsync();

      expect(mockNativeFetch).toHaveBeenCalledTimes(2);
      expect((window as any).__ALFL_STATS__.cacheHits).toBe(0);
    });

    it('serves stale cached snapshot when network fetch encounters an HTTP 500 error', async () => {
      vi.useFakeTimers();
      try {
        const initialData = { data: { Media: { id: 99, title: { romaji: 'Steins;Gate' } } } };

        mockNativeFetch.mockResolvedValueOnce(createJsonResponse(initialData));

        const queryBody = JSON.stringify({ query: 'query StaleTest { Media(id: 99) { id title { romaji } } }' });
        const res1 = await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: queryBody
        });
        expect(await res1.json()).toEqual(initialData);

        await vi.advanceTimersByTimeAsync(SLOW_ENTITY_TTL_MS + 1000);

        mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ error: 'Server down' }, 500, 'Internal Server Error'));

        const res2 = await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: queryBody
        });

        const data2 = await res2.json();
        expect(data2).toEqual(initialData);
        expect((window as any).__ALFL_STATS__.staleServed).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('serves MediaListCollection from RPC cache when queried via window.fetch without network request', async () => {
      const rpcCache = (window as any).__ALFL_RPC_CACHE__ as Map<string, any>;
      expect(rpcCache).toBeDefined();

      const gqlStore = (window as any).__ALFL_GQL_STORE__ as Map<string, any>;
      const cachedMlc = {
        user: { id: 7053169, name: 'TargetUser' },
        lists: [
          {
            name: 'Completed',
            isCustomList: false,
            entries: [
              {
                id: 222,
                mediaId: 50,
                status: 'COMPLETED',
                score: 10,
                media: { id: 50, title: { userPreferred: 'Neon Genesis Evangelion' } }
              }
            ]
          }
        ]
      };

      const raw = JSON.stringify({ data: { MediaListCollection: cachedMlc } });
      gqlStore.set('gql:MediaListCollection:ANIME:7053169:{}', {
        time: Date.now(),
        snap: { buf: new TextEncoder().encode(raw).buffer }
      });

      const result = await AniList.getMediaList(7053169, 'ANIME');
      expect(result.allEntries.length).toBe(1);
      expect(result.allEntries[0].mediaId).toBe(50);
      expect(result.allEntries[0].score).toBe(10);
      expect(result.user?.name).toBe('TargetUser');
    });

    it('bypasses cache when noStore is present even for MediaListCollection queries', async () => {
      mockNativeFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { MediaListCollection: { user: { id: 7053169 }, lists: [] } }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify({
          query: 'query ($userId: Int, $type: MediaType) { MediaListCollection(userId: $userId, type: $type) { lists { name } } }',
          variables: { userId: 7053169, type: 'ANIME' }
        })
      });

      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
    });

    it('blocks requests in worker hook when __ALFL_RPC_BLOCK__ matches', () => {
      const pageWin = window as any;
      const blocker = vi.fn((_q: string, v: any) => v?.id === 7053169 && Number(v?.page) > 1);
      pageWin.__ALFL_RPC_BLOCK__ = blocker;

      expect(typeof pageWin.__ALFL_RPC_BLOCK__).toBe('function');
      expect(pageWin.__ALFL_RPC_BLOCK__('query', { id: 7053169, page: 2 })).toBe(true);
      expect(pageWin.__ALFL_RPC_BLOCK__('query', { id: 7053169, page: 1 })).toBe(false);
      delete pageWin.__ALFL_RPC_BLOCK__;
    });

    it('blocks requests in cachedFetch when __ALFL_RPC_BLOCK__ matches', async () => {
      const pageWin = window as any;
      const blocker = vi.fn((_q: string, v: any) => v?.id === 7053169 && Number(v?.page) > 1);
      pageWin.__ALFL_RPC_BLOCK__ = blocker;

      mockNativeFetch.mockClear();
      const payload = {
        query: 'query($id:Int,$page:Int){Page(page:$page){mediaList(userId:$id){id}}}',
        variables: { id: 7053169, page: 2 }
      };

      const res = await window.fetch('/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      expect(mockNativeFetch).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.Page.pageInfo.hasNextPage).toBe(false);
      expect(json.data.Page.mediaList).toEqual([]);

      delete pageWin.__ALFL_RPC_BLOCK__;
    });

    it('serves MediaListCollection from rpcCache via AniList.getMediaList without network request', async () => {
      const pageWin = window as any;
      const rpcCache = pageWin.__ALFL_RPC_CACHE__ as Map<string, any>;
      mockNativeFetch.mockClear();

      const rpcPayload = {
        entities: {
          mediaListEntry: {
            '1001': { id: 1001, mediaId: 888, status: 'COMPLETED', score: 9.5 }
          },
          media: {
            '888': { id: 888, title: { userPreferred: 'RPC Prefetched Anime' } }
          },
          user: {
            '7053170': { id: 7053170, name: 'TargetUser2' }
          }
        },
        result: 'rpcResult'
      };

      rpcCache.set('rpc:MediaListCollection:ANIME:7053170:{}', {
        time: Date.now(),
        msg: { type: 'RPC', id: '1', result: rpcPayload }
      });

      const res = await AniList.getMediaList(7053170, 'ANIME');
      expect(mockNativeFetch).not.toHaveBeenCalled();
      expect(res.allEntries.length).toBe(1);
      expect(res.allEntries[0].mediaId).toBe(888);
      expect(res.allEntries[0].score).toBe(9.5);
      expect(res.allEntries[0].media?.title?.userPreferred).toBe('RPC Prefetched Anime');
      expect(res.user?.name).toBe('TargetUser2');
    });

    it('serves MediaListCollection from rpcCache via AniList.getMediaList with real normalizr listEntry entity', async () => {
      const pageWin = window as any;
      const rpcCache = pageWin.__ALFL_RPC_CACHE__ as Map<string, any>;
      mockNativeFetch.mockClear();

      const rpcPayload = {
        entities: {
          listEntry: {
            '2001': { id: 2001, mediaId: 999, status: 'PLANNING', score: 0 }
          },
          media: {
            '999': { id: 999, title: { userPreferred: 'Real Worker Normalizr Anime' } }
          },
          user: {
            '7053171': { id: 7053171, name: 'TargetUser3' }
          }
        },
        result: 'rpcResult3'
      };

      rpcCache.set('rpc:MediaListCollection:ANIME:7053171:{}', {
        time: Date.now(),
        msg: { type: 'RPC', id: '2', result: rpcPayload }
      });

      const res = await AniList.getMediaList(7053171, 'ANIME');
      expect(mockNativeFetch).not.toHaveBeenCalled();
      expect(res.allEntries.length).toBe(1);
      expect(res.allEntries[0].mediaId).toBe(999);
      expect(res.allEntries[0].score).toBe(0);
      expect(res.allEntries[0].media?.title?.userPreferred).toBe('Real Worker Normalizr Anime');
      expect(res.user?.name).toBe('TargetUser3');
    });
  });

  describe('Route Learning Isolation & RPC TTL Parity', () => {
    it('ignores internal AniList API requests during route learning and purges stale alfl:routes:v3', async () => {
      window.localStorage.setItem(
        'alfl:routes:v3',
        JSON.stringify({
          'anime/': {
            t: Date.now(),
            id: 1,
            static: false,
            reqs: [{ url: 'https://anilist.co/graphql', body: '{"query":"old"}', headers: {} }]
          }
        })
      );
      gmStore.set('alfl:workerUrl', 'https://anilist.co/old.worker.js');
      gmStore.set('alfl:rpc:listTpl:v2', '{}');
      learned.clear();
      runMigrations();
      loadRoutes();
      expect(window.localStorage.getItem('alfl:routes:v3')).toBeNull();
      expect(gmStore.get('alfl:workerUrl', null)).toBeNull();
      expect(gmStore.get('alfl:rpc:listTpl:v2', null)).toBeNull();
      expect(learned.get('anime/')).toBeUndefined();

      history.replaceState({}, '', '/anime/206949');
      mockNativeFetch.mockResolvedValueOnce(
        createJsonResponse({ data: { Media: { title: { romaji: 'InternalTest' }, seasonYear: 2025 } } })
      );

      await AniList.query(
        'query ($id: Int) { Media(id: $id) { title { userPreferred english romaji native } seasonYear season } }',
        { id: 206949 }
      );
      await flushAsync();
      expect(learned.get('anime/')).toBeUndefined();

      mockNativeFetch.mockResolvedValueOnce(
        createJsonResponse({ data: { Media: { id: 206949 } } })
      );
      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'query ($id: Int) { Media(id: $id) { id } }',
          variables: { id: 206949 }
        })
      });
      await flushAsync();
      expect(learned.get('anime/')?.reqs).toHaveLength(1);
    });

    it('retains User profile RPC cache hits past 15s (60s TTL)', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const origPostCalls: any[] = [];

      class MockWorker extends EventTarget {
        postMessage(data: any) {
          origPostCalls.push(data);
          setTimeout(() => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'RPC', id: data.id, result: { User: { id: 7053169, name: 'MysticDaiya' } } }
              })
            );
          }, 0);
        }
        terminate() {}
      }

      try {
        (window as any).Worker = MockWorker;
        hookWorker(() => false);

        const worker = new window.Worker('/test.worker.js');
        const payload = {
          type: 'RPC',
          id: 'rpc-1',
          method: 'fetch',
          params: [
            '/graphql',
            'query($id:Int,$name:String){User(id:$id,name:$name){id name}}',
            { name: 'MysticDaiya' },
            {}
          ]
        };

        const responses: any[] = [];
        worker.addEventListener('message', (ev: MessageEvent) => responses.push(ev.data));

        worker.postMessage(payload);
        await vi.advanceTimersByTimeAsync(10);
        expect(origPostCalls).toHaveLength(1);
        expect(responses).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(20_000);
        worker.postMessage({ ...payload, id: 'rpc-2' });
        await vi.advanceTimersByTimeAsync(10);
        expect(origPostCalls).toHaveLength(1);
        expect(responses).toHaveLength(2);
        expect(responses[1].id).toBe('rpc-2');
      } finally {
        (window as any).Worker = origWorker;
        vi.useRealTimers();
      }
    });
  });

  describe('CoreHooks authHeader, Viewer-only recordHint & 2-tier RPC logging', () => {
    it('stores Bearer header via CoreHooks.setAuthHeader and ignores non-Viewer users in extractUsersFromRpcResult', async () => {
      CoreHooks.clearAuth();
      mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ data: { Viewer: { id: 1, name: 'Me' } } }));

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fl_test_tok' },
        body: JSON.stringify({ query: 'query { Viewer { id name } }' })
      });
      expect(CoreHooks.getAuthHeader()).toBe('Bearer fl_test_tok');

      gmStore.del('al_user_id');
      gmStore.del('al_username');
      extractUsersFromRpcResult({ User: { id: 999, name: 'Stranger', avatar: { medium: 'x' } } });
      expect(gmStore.get('al_user_id', null)).toBeNull();
      expect(gmStore.get('al_username', null)).toBeNull();

      extractUsersFromRpcResult({ Viewer: { id: 123, name: 'RealViewer' } });
      expect(gmStore.get('al_user_id', null)).toBe(123);
      expect(gmStore.get('al_username', null)).toBe('RealViewer');
    });

    it('routes main Fast Load logs to [Fast Load] and RPC logs to [Fast Load (RPC)] independently', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      Settings.set('devModeEnabled', true);
      Settings.set('debug', {
        fastLoad: { enabled: true, channels: { general: true, rpc: false } }
      });

      try {
        mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ data: { Media: { id: 777 } } }));
        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'query { Media(id: 777) { id } }' })
        });
        await flushAsync();

        expect(debugSpy.mock.calls.some((c) => c[0] === '[Fast Load]')).toBe(true);
        expect(debugSpy.mock.calls.some((c) => c[0] === '[Fast Load (RPC)]')).toBe(false);
      } finally {
        debugSpy.mockRestore();
      }
    });
  });
  describe('FastLoad Regression Suite: BUG-46..BUG-50', () => {

  describe('BUG-46: Taxonomy, Viewer, and MediaListCollection Cache Key Isolation', () => {
    it('prevents cross-poisoning between GenreCollection, MediaTagCollection, and combined taxonomy queries', async () => {
      const genresRes = { data: { GenreCollection: ['Action', 'Drama'] } };
      const tagsRes = { data: { MediaTagCollection: [{ id: 1, name: 'Time Travel' }] } };
      const combinedRes = {
        data: { GenreCollection: ['Action'], MediaTagCollection: [{ id: 1, name: 'Time Travel' }] }
      };

      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(genresRes))
        .mockResolvedValueOnce(createJsonResponse(tagsRes))
        .mockResolvedValueOnce(createJsonResponse(combinedRes));

      const r1 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'query { GenreCollection }' })
      });
      await flushAsync();

      const r2 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'query { MediaTagCollection { id name } }' })
      });
      await flushAsync();

      const r3 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'query { GenreCollection MediaTagCollection { id name } }' })
      });
      await flushAsync();

      expect(mockNativeFetch).toHaveBeenCalledTimes(3);
      expect(await r1.json()).toEqual(genresRes);
      expect(await r2.json()).toEqual(tagsRes);
      expect(await r3.json()).toEqual(combinedRes);

      expect(rpcKey(['/graphql', 'query { GenreCollection }', {}, {}])).not.toBe(
        rpcKey(['/graphql', 'query { MediaTagCollection { id name } }', {}, {}])
      );
      expect(rpcKey(['/graphql', 'query { MediaTagCollection { id } }', {}, {}])).not.toBe(
        rpcKey(['/graphql', 'query { MediaTagCollection { id name } }', {}, {}])
      );
    });

    it('isolates Viewer queries by normalized selection set and auth identity and ignores comments/operation names', async () => {
      expect(isViewerQuery({ query: 'query ViewerProfile { Media(id: 1) { id } }' })).toBe(false);
      expect(isViewerQuery({ query: 'query { # Viewer\n Media(id: 1) { id } }' })).toBe(false);
      expect(isViewerQuery({ query: 'query { Viewer { id } }' })).toBe(true);
      expect(isTaxonomyQuery({ query: 'query { # GenreCollection\n Media(id: 1) { id } }' })).toBe(false);

      const v1 = { data: { Viewer: { id: 1 } } };
      const v2 = { data: { Viewer: { id: 1, mediaListOptions: { scoreFormat: 'POINT_100' } } } };
      const v3 = { data: { Viewer: { id: 2 } } };

      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(v1))
        .mockResolvedValueOnce(createJsonResponse(v2))
        .mockResolvedValueOnce(createJsonResponse(v3));

      const r1 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token_A' },
        body: JSON.stringify({ query: 'query { Viewer { id } }' })
      });
      await flushAsync();

      const r2 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token_A' },
        body: JSON.stringify({ query: 'query { Viewer { id mediaListOptions { scoreFormat } } }' })
      });
      await flushAsync();

      const r3 = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token_B' },
        body: JSON.stringify({ query: 'query { Viewer { id } }' })
      });
      await flushAsync();

      expect(mockNativeFetch).toHaveBeenCalledTimes(3);
      expect(await r1.json()).toEqual(v1);
      expect(await r2.json()).toEqual(v2);
      expect(await r3.json()).toEqual(v3);

      expect(
        rpcKey(['/graphql', 'query { Viewer { id } }', {}, { Authorization: 'Bearer tokA' }])
      ).not.toBe(
        rpcKey(['/graphql', 'query { Viewer { id } }', {}, { Authorization: 'Bearer tokB' }])
      );
      expect(
        rpcKey(['/graphql', 'query { Viewer { id } }', {}, { Authorization: 'Bearer tokA' }])
      ).not.toBe(
        rpcKey(['/graphql', 'query { Viewer { id name } }', {}, { Authorization: 'Bearer tokA' }])
      );
    });

    it('restricts MediaListCollection :{} alias writes and rpc:listTpl:v2 to unfiltered un-chunked queries', async () => {
      expect(isUnfilteredMediaListVars({ userId: 1, type: 'ANIME' })).toBe(true);
      expect(isUnfilteredMediaListVars({ userId: 1, type: 'ANIME', chunk: 2, perChunk: 500 })).toBe(false);
      expect(isUnfilteredMediaListVars({ userId: 1, type: 'ANIME', status: 'COMPLETED' })).toBe(false);

      const origWorker = window.Worker;
      class FakeWorker extends EventTarget {
        postMessage(data: any) {
          setTimeout(() => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: {
                  type: 'RPC',
                  id: data.id,
                  result: {
                    MediaListCollection: {
                      user: { id: 88001, name: 'FilteredUser' },
                      lists: [{ name: 'Completed', isCustomList: false, entries: [] }]
                    }
                  }
                }
              })
            );
          }, 0);
        }
        terminate() {}
      }

      try {
        (window as any).Worker = FakeWorker;
        const unhookFake = hookWorker(() => false);
        try {
          const w = new window.Worker('/app.worker.js');
          const chunkedParams = [
            '/graphql',
            'query($userId:Int,$type:MediaType,$chunk:Int){MediaListCollection(userId:$userId,type:$type,chunk:$chunk){lists{name}}}',
            { userId: 88001, type: 'ANIME', chunk: 2 },
            {}
          ];
          w.postMessage({
            type: 'RPC',
            id: 'filtered-1',
            method: 'fetch',
            params: chunkedParams
          });
          await flushAsync();

          const rpcCache = (window as any).__ALFL_RPC_CACHE__ as Map<string, any>;
          expect(rpcCache.get('rpc:MediaListCollection:ANIME:88001:{}')).toBeUndefined();
          expect(rpcCache.get(rpcKey(chunkedParams))).toBeDefined();
          expect(gmStore.get('ala_mod_fastLoad_rpc:listTpl:v2', null)).toBeNull();
        } finally {
          unhookFake();
        }
      } finally {
        (window as any).Worker = origWorker;
        await _boot('fastLoad');
      }
    });

    it('isolates MediaListCollection queries with identical variables but distinct selection sets (base vs extras vs tags)', async () => {
      const baseQuery =
        'query($userId:Int,$userName:String,$type:MediaType){MediaListCollection(userId:$userId,userName:$userName,type:$type){lists{name entries{id media{id title{userPreferred}}}}user{id name}}}';
      const extrasQuery =
        'query($userId:Int,$userName:String,$type:MediaType){MediaListCollection(userId:$userId,userName:$userName,type:$type){lists{name entries{id media{id countryOfOrigin genres}}}user{id}}}';
      const tagsQuery =
        'query($userId:Int,$userName:String,$type:MediaType){MediaListCollection(userId:$userId,userName:$userName,type:$type){lists{name entries{id media{id tags{id name}}}}user{id}}}';

      const baseRes = { data: { MediaListCollection: { user: { id: 5328561, name: 'MatiX' }, lists: [{ name: 'Watching', entries: [{ id: 1, media: { id: 10, title: { userPreferred: 'Frieren' } } }] }] } } };
      const extrasRes = { data: { MediaListCollection: { user: { id: 5328561 }, lists: [{ name: 'Watching', entries: [{ id: 1, media: { id: 10, countryOfOrigin: 'JP', genres: ['Adventure', 'Drama'] } }] }] } } };
      const tagsRes = { data: { MediaListCollection: { user: { id: 5328561 }, lists: [{ name: 'Watching', entries: [{ id: 1, media: { id: 10, tags: [{ id: 99, name: 'Magic' }] } }] }] } } };

      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(baseRes))
        .mockResolvedValueOnce(createJsonResponse(extrasRes))
        .mockResolvedValueOnce(createJsonResponse(tagsRes));

      const vars = { userId: 5328561, type: 'ANIME' };
      const rBase = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: baseQuery, variables: vars })
      });
      await flushAsync();

      const rExtras = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: extrasQuery, variables: vars })
      });
      await flushAsync();

      const rTags = await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: tagsQuery, variables: vars })
      });
      await flushAsync();

      expect(mockNativeFetch).toHaveBeenCalledTimes(3);
      expect(await rBase.json()).toEqual(baseRes);
      expect(await rExtras.json()).toEqual(extrasRes);
      expect(await rTags.json()).toEqual(tagsRes);

      expect(rpcKey(['/graphql', baseQuery, vars, {}])).not.toBe(rpcKey(['/graphql', extrasQuery, vars, {}]));
      expect(rpcKey(['/graphql', extrasQuery, vars, {}])).not.toBe(rpcKey(['/graphql', tagsQuery, vars, {}]));

      const origWorker = window.Worker;
      class TplWorker extends EventTarget {
        postMessage(data: any) {
          setTimeout(() => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'RPC', id: data.id, result: { MediaListCollection: { user: { id: 5328562, name: 'TplUser' }, lists: [] } } }
              })
            );
          }, 0);
        }
        terminate() {}
      }

      try {
        (window as any).Worker = TplWorker;
        const unhook = hookWorker(() => false);
        try {
          const w = new window.Worker('/app.worker.js');
          w.postMessage({
            type: 'RPC',
            id: 'base-1',
            method: 'fetch',
            params: ['/graphql', baseQuery, { userId: 5328562, type: 'ANIME' }, {}]
          });
          await flushAsync();
          const savedBase = gmStore.get('ala_mod_fastLoad_rpc:listTpl:v2', null);
          expect(savedBase).toContain('title');

          w.postMessage({
            type: 'RPC',
            id: 'extras-1',
            method: 'fetch',
            params: ['/graphql', extrasQuery, { userId: 5328562, type: 'ANIME' }, {}]
          });
          await flushAsync();
          expect(gmStore.get('ala_mod_fastLoad_rpc:listTpl:v2', null)).toBe(savedBase);
        } finally {
          unhook();
        }
      } finally {
        (window as any).Worker = origWorker;
        await _boot('fastLoad');
      }
    });
  });

  describe('BUG-47: Full-Payload GraphQL Error Detection', () => {
    it('never caches HTTP 200 responses with errors following data or malformed JSON', async () => {
      // Pad `data` past 2 KB so `errors` only appears at the tail of the payload,
      // verifying full JSON inspection rather than prefix sniffing.
      const padding = 'x'.repeat(2500);
      const lateErrorPayload = {
        data: { Media: { id: 42, description: padding } },
        errors: [{ message: 'Partial failure beyond 2KB' }]
      };
      mockNativeFetch
        .mockResolvedValueOnce(createJsonResponse(lateErrorPayload, 200))
        .mockResolvedValueOnce(createJsonResponse({ data: { Media: { id: 42 } } }, 200));

      const body = JSON.stringify({ query: 'query LateErr { Media(id: 42) { id description } }' });
      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      await flushAsync();

      const gqlStore = (window as any).__ALFL_GQL_STORE__ as Map<string, any>;
      expect(gqlStore.size).toBe(0);

      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      expect(mockNativeFetch).toHaveBeenCalledTimes(2);

      mockNativeFetch.mockResolvedValueOnce(
        new Response('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      );
      await window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'query MalformedJson { Media(id: 43) { id } }' })
      });
      await flushAsync();
      expect([...gqlStore.keys()].some((k) => k.includes('MalformedJson'))).toBe(false);
    });
  });

  describe('BUG-48: In-Flight Deduplication Without Duplicate Network Fallback', () => {
    it.each([
      ['HTTP 429', () => createJsonResponse({ errors: [{ message: 'Too Many Requests' }] }, 429, 'Too Many Requests'), 429],
      ['HTTP 500', () => createJsonResponse({ error: 'Server Error' }, 500, 'Internal Server Error'), 500],
      ['HTTP 200 GraphQL errors', () => createJsonResponse({ data: { Media: null }, errors: [{ message: 'Not Found' }] }, 200), 200]
    ])('coalesces concurrent %s responses into a single network fetch without caching', async (_label, makeRes, expectedStatus) => {
      let resolveFetch!: (res: Response) => void;
      mockNativeFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );

      const body = JSON.stringify({ query: `query DedupErr_${expectedStatus} { Media(id: ${expectedStatus}) { id } }` });
      const p1 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      const p2 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      const p3 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });

      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);

      resolveFetch(makeRes());
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1.status).toBe(expectedStatus);
      expect(r2.status).toBe(expectedStatus);
      expect(r3.status).toBe(expectedStatus);
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
      expect(((window as any).__ALFL_GQL_STORE__ as Map<string, any>).size).toBe(0);
    });

    it('does not fire fallback fetch when waiter AbortSignal is aborted before network rejection', async () => {
      let rejectFetch!: (err: Error) => void;
      mockNativeFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            rejectFetch = reject;
          })
      );

      const ac = new AbortController();
      const body = JSON.stringify({ query: 'query AbortWaiter { Media(id: 909) { id } }' });
      const p1 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      const p2 = window.fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: ac.signal
      });

      await flushAsync();
      ac.abort();
      await expect(p2).rejects.toThrow();

      rejectFetch(new TypeError('network down'));
      await expect(p1).rejects.toThrow('network down');
      await flushAsync();
      expect(mockNativeFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('BUG-49: Route Timer Cleanup, safeDecodeURIComponent, and rpcInflight Identity', () => {
    it('safely handles malformed percent-encoding in route and pointer prefetch paths', () => {
      history.replaceState({}, '', '/user/%E0%A4%A');
      expect(() => autoPrefetchListsForCurrentRoute(() => false)).not.toThrow();

      const anchor = document.createElement('a');
      anchor.href = `${window.location.origin}/user/%E0%A4%A/animelist`;
      expect(() => prefetchFor(anchor, () => false)).not.toThrow();
    });

    it('cancels pending auto-prefetch timers on navigation to /compare and cleanupRoutes()', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const workerConstructs = vi.fn();

      class SpyWorker extends EventTarget {
        constructor() {
          super();
          workerConstructs();
        }
        postMessage() {}
        terminate() {}
      }

      try {
        (window as any).Worker = SpyWorker;
        const unhook = hookWorker(() => false);
        gmStore.set(
          'ala_mod_fastLoad_rpc:listTpl:v2',
          JSON.stringify({
            endpoint: '/graphql',
            query: 'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            vars: { type: 'ANIME' },
            headers: {}
          })
        );
        gmStore.set('ala_mod_fastLoad_workerUrl', 'https://anilist.co/app.worker.js');

        history.replaceState({}, '', '/user/TargetSomeone');
        scheduleAutoPrefetch(() => false, 50);
        await vi.advanceTimersByTimeAsync(60);

        history.replaceState({}, '', '/anime/1/compare');
        await vi.advanceTimersByTimeAsync(1000);
        expect(workerConstructs).toHaveBeenCalledTimes(0);

        history.replaceState({}, '', '/user/TargetSomeoneTwo');
        autoPrefetchListsForCurrentRoute(() => false);
        cleanupRoutes();
        await vi.advanceTimersByTimeAsync(1000);
        expect(workerConstructs).toHaveBeenCalledTimes(0);

        unhook();
      } finally {
        (window as any).Worker = origWorker;
        vi.useRealTimers();
        initRoutes();
        await _boot('fastLoad');
      }
    });

    it('preserves newer rpcInflight entries when an older prefetch worker finishes or times out', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const workers: any[] = [];

      class ManualWorker extends EventTarget {
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor() {
          super();
          workers.push(this);
        }
      }

      try {
        (window as any).Worker = ManualWorker;
        const unhook = hookWorker(() => false);
        gmStore.set(
          'ala_mod_fastLoad_rpc:listTpl:v2',
          JSON.stringify({
            endpoint: '/graphql',
            query: 'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            vars: { type: 'ANIME' },
            headers: {}
          })
        );
        gmStore.set('ala_mod_fastLoad_workerUrl', 'https://anilist.co/app.worker.js');

        prefetchWorkerList('ANIME', 55501, 'OldUser');
        const rpcInflight = (window as any).__ALFL_RPC_INFLIGHT__ as Map<string, any>;
        const key = rpcKey([
          '/graphql',
          'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
          { userId: 55501, type: 'ANIME' },
          {}
        ]);
        const firstFlight = rpcInflight.get(key);
        expect(firstFlight).toBeDefined();

        const newerFlight = { promise: new Promise(() => {}), resolve: vi.fn(), reject: vi.fn() };
        rpcInflight.set(key, newerFlight);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(rpcInflight.get(key)).toBe(newerFlight);
        expect(newerFlight.reject).not.toHaveBeenCalled();

        unhook();
      } finally {
        (window as any).Worker = origWorker;
        vi.useRealTimers();
        await _boot('fastLoad');
      }
    });
  });

  describe('BUG-50: Global Bridge, Monkey-Patch, and CoalescedMutationObserver Cleanup', () => {
    it('clears CoalescedMutationObserver timer on disconnect() so subsequent observe() works', async () => {
      vi.useFakeTimers();
      const origMO = window.MutationObserver;
      const undo = installObserverCoalescing();
      try {
        const cb = vi.fn();
        const obs = new window.MutationObserver(cb);
        obs.observe(document.body, { childList: true, subtree: true });

        const el1 = document.createElement('div');
        document.body.appendChild(el1);
        obs.disconnect();

        obs.observe(document.body, { childList: true, subtree: true });
        const el2 = document.createElement('div');
        document.body.appendChild(el2);

        await vi.advanceTimersByTimeAsync(150);
        expect(cb).toHaveBeenCalledTimes(1);

        obs.disconnect();
        el1.remove();
        el2.remove();
      } finally {
        undo();
        expect(window.MutationObserver).toBe(origMO);
        vi.useRealTimers();
      }
    });

    it('restores DOM prototypes, styles, globals, fetch, and Worker on cleanup and re-boots cleanly', async () => {
      disposeFeature('fastLoad');
      const origCreate = Document.prototype.createElement;
      const origInsert = Element.prototype.insertAdjacentHTML;
      const origInnerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');

      const undoLazy = installLazyMedia();
      expect(Document.prototype.createElement).not.toBe(origCreate);
      undoLazy();
      expect(Document.prototype.createElement).toBe(origCreate);
      expect(Element.prototype.insertAdjacentHTML).toBe(origInsert);
      expect(Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')?.set).toBe(origInnerDesc?.set);

      const undoRows = installRowSkipping();
      undoRows();

      const origWorker = window.Worker;
      class TestWorker extends EventTarget {
        postMessage() {}
        terminate() {}
      }

      try {
        (window as any).Worker = TestWorker;
        await _boot('fastLoad');

        const hookedFetch = window.fetch;
        const hookedWorkerCtor = window.Worker;
        const hookedPost = window.Worker.prototype.postMessage;
        expect(hookedWorkerCtor).not.toBe(TestWorker);

        disposeFeature('fastLoad');

        expect((window as any).__ALA_FAST_LOAD__).toBeUndefined();
        expect((window as any).__ALFL_STATS__).toBeUndefined();
        expect((window as any).__ALFL_CLEAR__).toBeUndefined();
        expect((window as any).__ALFL_GQL_STORE__).toBeUndefined();
        expect((window as any).__ALFL_RPC_CACHE__).toBeUndefined();
        expect((window as any).__ALFL_RPC_INFLIGHT__).toBeUndefined();
        expect((window as any).__ALFL_USER_MAP__).toBeUndefined();
        expect((window as any).__ALFL_ID_MAP__).toBeUndefined();
        expect(CoreHooks.getCacheBridge()).toBeNull();
        expect(window.fetch).not.toBe(hookedFetch);
        expect(window.Worker).not.toBe(hookedWorkerCtor);
        expect(window.Worker.prototype.postMessage).not.toBe(hookedPost);
      } finally {
        (window as any).Worker = origWorker;
        window.fetch = ((...args: any[]) => mockNativeFetch(...args)) as any;
        await _boot('fastLoad');
      }
      expect((window as any).__ALA_FAST_LOAD__).toBe('0.4.3');
      expect((window as any).__ALFL_STATS__).toBeDefined();
      expect(CoreHooks.getCacheBridge()).not.toBeNull();
    });

    it('IMP-04: cancels tracked persistRoutes debounce, auto-prefetch timeouts, and pointer dwell timeout on module disposal', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const workerConstructs = vi.fn();

      class SpyWorker extends EventTarget {
        constructor() {
          super();
          workerConstructs();
        }
        postMessage() {}
        terminate() {}
      }

      try {
        (window as any).Worker = SpyWorker;
        await _boot('fastLoad');
        gmStore.set(
          'ala_mod_fastLoad_rpc:listTpl:v2',
          JSON.stringify({
            endpoint: '/graphql',
            query: 'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            vars: { type: 'ANIME' },
            headers: {}
          })
        );
        gmStore.set('ala_mod_fastLoad_workerUrl', 'https://anilist.co/app.worker.js');

        gmStore.del('ala_mod_fastLoad_routes:v4');
        history.replaceState({}, '', '/anime/424242');
        mockNativeFetch.mockResolvedValueOnce(
          createJsonResponse({ data: { Media: { id: 424242 } } })
        );
        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: 'query ($id: Int) { Media(id: $id) { id } }',
            variables: { id: 424242 }
          })
        });
        await vi.advanceTimersByTimeAsync(10);

        history.replaceState({}, '', '/user/TargetBeforeDispose');
        scheduleAutoPrefetch(() => false, 300);

        const link = document.createElement('a');
        link.href = `${window.location.origin}/anime/424242`;
        document.body.appendChild(link);
        link.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));

        disposeFeature('fastLoad');
        await vi.advanceTimersByTimeAsync(2000);

        expect(gmStore.get('ala_mod_fastLoad_routes:v4', null)).toBeNull();
        expect(workerConstructs).toHaveBeenCalledTimes(0);
        link.remove();
      } finally {
        (window as any).Worker = origWorker;
        window.fetch = ((...args: any[]) => mockNativeFetch(...args)) as any;
        vi.useRealTimers();
        await _boot('fastLoad');
      }
    });

    it('IMP-16: captures markFetchOwner(true) lease and releases only its own lease on yield and disposal', async () => {
      const gqlEvents: any[] = [];
      const unsubGql = CoreHooks.onGqlFetch((ev) => gqlEvents.push(ev));
      // Acquire an external fetch-owner lease so `disposeFeature('fastLoad')` is verified
      // to release only its own lease while `externalLease` remains held.
      const externalLease = CoreHooks.markFetchOwner(true);

      try {
        await _boot('fastLoad');

        (window as any).__ANILIST_FAST_LOAD__ = { active: true };
        mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ data: { Media: { id: 9001 } } }));
        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'query { Media(id: 9001) { id } }' })
        });
        expect(gqlEvents).toHaveLength(0);

        delete (window as any).__ANILIST_FAST_LOAD__;
        disposeFeature('fastLoad');

        externalLease();
        mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ data: { Media: { id: 9002 } } }));
        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'query { Media(id: 9002) { id } }' })
        });
        expect(gqlEvents.some((e) => e.phase === 'request')).toBe(true);
      } finally {
        delete (window as any).__ANILIST_FAST_LOAD__;
        externalLease();
        unsubGql();
        window.fetch = ((...args: any[]) => mockNativeFetch(...args)) as any;
        await _boot('fastLoad');
      }
    });
  });

  describe('Cycle 2: BUG-22..BUG-26', () => {
    it('BUG-22: forwards wrappedPost cache hit and in-flight prefetch RPCs to origPost when fastLoad disposes or yields', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const origPostCalls: any[] = [];

      class FallbackWorker extends EventTarget {
        postMessage(data: any) {
          origPostCalls.push(data);
          setTimeout(() => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'RPC', id: data.id, result: { MediaListCollection: { lists: [{ name: 'RealWorker' }] } } }
              })
            );
          }, 0);
        }
        terminate() {}
      }

      try {
        (window as any).Worker = FallbackWorker;

        let unhook = hookWorker(() => false);
        const w1 = new window.Worker('/app.worker.js');
        const rpcCache = (window as any).__ALFL_RPC_CACHE__ as Map<string, any>;
        const hitDisposedParams = [
          '/graphql',
          'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
          { userId: 55511, type: 'ANIME' },
          {}
        ];
        rpcCache.set(rpcKey(hitDisposedParams), {
          time: Date.now(),
          msg: { type: 'RPC', id: 'cached', result: { MediaListCollection: { lists: [{ name: 'Cached' }] } } }
        });

        const w1Msgs: any[] = [];
        w1.addEventListener('message', (ev: MessageEvent) => w1Msgs.push(ev.data));
        w1.postMessage({
          type: 'RPC',
          id: 'hit-disposed',
          method: 'fetch',
          params: [
            '/graphql',
            'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            { userId: 55511, type: 'ANIME' },
            {}
          ]
        });

        unhook();
        await vi.advanceTimersByTimeAsync(10);
        expect(origPostCalls.some((c) => c.id === 'hit-disposed')).toBe(true);
        expect(w1Msgs.some((m) => m.id === 'hit-disposed' && m.result?.MediaListCollection?.lists?.[0]?.name === 'RealWorker')).toBe(true);

        let yieldedFlag = false;
        unhook = hookWorker(() => yieldedFlag);
        const w2 = new window.Worker('/app.worker.js');
        const rpcInflight = (window as any).__ALFL_RPC_INFLIGHT__ as Map<string, any>;
        let rejectFlight!: (err: Error) => void;
        const flightPromise = new Promise((_res, rej) => {
          rejectFlight = rej;
        });
        flightPromise.catch(() => {});
        rpcInflight.set(
          rpcKey([
            '/graphql',
            'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            { userId: 55512, type: 'ANIME' },
            {}
          ]),
          {
            promise: flightPromise,
            resolve: () => {},
            reject: rejectFlight
          }
        );

        const w2Msgs: any[] = [];
        w2.addEventListener('message', (ev: MessageEvent) => w2Msgs.push(ev.data));
        w2.postMessage({
          type: 'RPC',
          id: 'inflight-yielded',
          method: 'fetch',
          params: [
            '/graphql',
            'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            { userId: 55512, type: 'ANIME' },
            {}
          ]
        });

        yieldedFlag = true;
        rejectFlight(new Error('stale'));
        await vi.advanceTimersByTimeAsync(10);
        expect(origPostCalls.some((c) => c.id === 'inflight-yielded')).toBe(true);
        expect(w2Msgs.some((m) => m.id === 'inflight-yielded' && m.result?.MediaListCollection?.lists?.[0]?.name === 'RealWorker')).toBe(true);
        unhook();

        unhook = hookWorker(() => false);
        const w3 = new window.Worker('/app.worker.js');
        let resolveFlight!: (val: any) => void;
        const flightPromise3 = new Promise((res) => {
          resolveFlight = res;
        });
        rpcInflight.set(
          rpcKey([
            '/graphql',
            'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            { userId: 55513, type: 'ANIME' },
            {}
          ]),
          {
            promise: flightPromise3,
            resolve: resolveFlight,
            reject: () => {}
          }
        );

        const w3Msgs: any[] = [];
        w3.addEventListener('message', (ev: MessageEvent) => w3Msgs.push(ev.data));
        w3.postMessage({
          type: 'RPC',
          id: 'inflight-resolved-then-disposed',
          method: 'fetch',
          params: [
            '/graphql',
            'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            { userId: 55513, type: 'ANIME' },
            {}
          ]
        });

        resolveFlight({ type: 'RPC', id: 'pf', result: { MediaListCollection: { lists: [{ name: 'Prefetched' }] } } });
        // Drain promise microtasks so the waiter schedules its `setTimeout(..., 0)` reply before `unhook()`.
        await Promise.resolve();
        await Promise.resolve();
        unhook();
        await vi.advanceTimersByTimeAsync(10);
        expect(origPostCalls.some((c) => c.id === 'inflight-resolved-then-disposed')).toBe(true);
        expect(w3Msgs.some((m) => m.id === 'inflight-resolved-then-disposed' && m.result?.MediaListCollection?.lists?.[0]?.name === 'RealWorker')).toBe(true);
      } finally {
        (window as any).Worker = origWorker;
        vi.useRealTimers();
        await _boot('fastLoad');
      }
    });

    it('BUG-23: terminates prefetch worker and 30s timer on cleanup, guards error wipe, and clears/caps cooldown maps', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const spawned: Array<{ postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; dispatchEvent: (e: Event) => boolean }> = [];

      class TrackedWorker extends EventTarget {
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor() {
          super();
          spawned.push(this);
        }
      }

      try {
        (window as any).Worker = TrackedWorker;
        let yieldedFlag = false;
        let unhook = hookWorker(() => yieldedFlag);
        gmStore.set(
          'ala_mod_fastLoad_rpc:listTpl:v2',
          JSON.stringify({
            endpoint: '/graphql',
            query: 'query($userId:Int,$type:MediaType){MediaListCollection(userId:$userId,type:$type){lists{name}}}',
            vars: { type: 'ANIME' },
            headers: {}
          })
        );
        gmStore.set('ala_mod_fastLoad_workerUrl', 'https://anilist.co/app.worker.js');

        prefetchWorkerList('ANIME', 61001, 'UserOne');
        expect(spawned).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(1);

        unhook();
        expect(spawned[0].terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);

        spawned[0].dispatchEvent(new Event('error'));
        expect(gmStore.get('ala_mod_fastLoad_workerUrl', null)).toBe('https://anilist.co/app.worker.js');

        unhook = hookWorker(() => yieldedFlag);
        prefetchWorkerList('ANIME', 61002, 'UserTwo');
        expect(spawned).toHaveLength(2);
        yieldedFlag = true;
        spawned[1].dispatchEvent(new Event('error'));
        expect(gmStore.get('ala_mod_fastLoad_workerUrl', null)).toBe('https://anilist.co/app.worker.js');
        expect(flWorkerUrl === null).toBe(false);
        yieldedFlag = false;
        unhook();

        unhook = hookWorker(() => false);
        prefetchWorkerList('ANIME', 61003, 'UserThree');
        expect(spawned).toHaveLength(3);
        prefetchWorkerList('ANIME', 61003, 'UserThree');
        expect(spawned).toHaveLength(3);
        (window as any).__ALFL_CLEAR__();
        prefetchWorkerList('ANIME', 61003, 'UserThree');
        expect(spawned).toHaveLength(4);

        for (let i = 0; i < 210; i++) {
          prefetchWorkerList('ANIME', 70000 + i);
        }
        expect(spawned.length).toBe(4 + 210);
        unhook();

        initRoutes();
        history.replaceState({}, '', '/anime/1');
        learned.set('anime/', {
          route: { shape: 'anime/', id: 1, static: false },
          reqs: [{ url: 'https://graphql.anilist.co', body: JSON.stringify({ query: 'query($id:Int){Media(id:$id){id}}', variables: { id: 1 } }), headers: {} }],
          t: Date.now()
        });
        mockNativeFetch.mockResolvedValue(createJsonResponse({ data: { Media: { id: 99 } } }));
        const link = document.createElement('a');
        link.href = `${window.location.origin}/anime/99`;
        const flStats = (window as any).__ALFL_STATS__;
        const beforePrefetched = flStats.prefetched;
        prefetchFor(link, () => false);
        expect(flStats.prefetched).toBe(beforePrefetched + 1);
        prefetchFor(link, () => false);
        expect(flStats.prefetched).toBe(beforePrefetched + 1);
        (window as any).__ALFL_CLEAR__();
        prefetchFor(link, () => false);
        expect(flStats.prefetched).toBe(beforePrefetched + 2);
      } finally {
        (window as any).Worker = origWorker;
        vi.useRealTimers();
        await _boot('fastLoad');
      }
    });

    it('BUG-24: installLazyMedia avoids double-wrapping doc.createElement and restores prototype inheritance cleanly', async () => {
      disposeFeature('fastLoad');
      const origProtoCreate = Document.prototype.createElement;
      expect(Object.prototype.hasOwnProperty.call(document, 'createElement')).toBe(false);

      const createSpy = vi.fn(origProtoCreate);
      Document.prototype.createElement = createSpy as any;

      try {
        const undo = installLazyMedia();
        expect(Document.prototype.createElement).not.toBe(createSpy);
        expect(Object.prototype.hasOwnProperty.call(document, 'createElement')).toBe(false);

        const img = document.createElement('img') as HTMLImageElement;
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(img.loading).toBe('lazy');
        expect(img.decoding).toBe('async');

        undo();
        expect(Document.prototype.createElement).toBe(createSpy);
        expect(Object.prototype.hasOwnProperty.call(document, 'createElement')).toBe(false);

        const postImg = document.createElement('img') as HTMLImageElement;
        expect(postImg.loading).not.toBe('lazy');
        expect(postImg.decoding).not.toBe('async');
      } finally {
        Document.prototype.createElement = origProtoCreate;
        window.fetch = ((...args: any[]) => mockNativeFetch(...args)) as any;
        await _boot('fastLoad');
      }
    });

    it('BUG-25: isolates inline literal MediaListCollection queries, conflicts, and multi-root queries from canonical :{}:<selHash> keys', () => {
      const inlineOther = {
        query: 'query { MediaListCollection(userName: "OtherUser", type: MANGA) { lists { name } } }',
        variables: {}
      };
      const inlineSelHash = hashMediaListSelection(inlineOther.query);
      expect(isUnfilteredMediaListQuery(inlineOther)).toBe(true);
      expect(makeKey({ url: '/graphql', headers: new Headers() }, inlineOther)).toBe(
        `gql:MediaListCollection:MANGA:otheruser:{}:${inlineSelHash}`
      );
      expect(rpcKey(['/graphql', inlineOther.query, inlineOther.variables, {}])).toBe(
        `rpc:MediaListCollection:MANGA:otheruser:{}:${inlineSelHash}`
      );

      const conflicting = {
        query: 'query ($userId: Int, $type: MediaType) { MediaListCollection(userId: 999, type: ANIME) { lists { name } } }',
        variables: { userId: 123, type: 'MANGA' }
      };
      expect(isUnfilteredMediaListQuery(conflicting)).toBe(false);
      const conflictGqlKey = makeKey({ url: '/graphql', headers: new Headers() }, conflicting);
      const conflictRpcKey = rpcKey(['/graphql', conflicting.query, conflicting.variables, {}]);
      expect(conflictGqlKey).not.toBe(`gql:MediaListCollection:MANGA:123:{}:${inlineSelHash}`);
      expect(conflictRpcKey).not.toBe(`rpc:MediaListCollection:MANGA:123:{}:${inlineSelHash}`);

      const inlineFiltered = {
        query: 'query { MediaListCollection(userId: 123, type: ANIME, status: COMPLETED) { lists { name } } }',
        variables: {}
      };
      expect(isUnfilteredMediaListQuery(inlineFiltered)).toBe(false);
      expect(makeKey({ url: '/graphql', headers: new Headers() }, inlineFiltered)).not.toBe(
        `gql:MediaListCollection:ANIME:123:{}:${inlineSelHash}`
      );
      expect(rpcKey(['/graphql', inlineFiltered.query, {}, {}])).not.toBe(
        `rpc:MediaListCollection:ANIME:123:{}:${inlineSelHash}`
      );

      const multiRoot = {
        query: 'query ($userId: Int, $type: MediaType) { MediaListCollection(userId: $userId, type: $type) { lists { name } } Viewer { id } }',
        variables: { userId: 123, type: 'ANIME' }
      };
      expect(isUnfilteredMediaListQuery(multiRoot)).toBe(false);
      expect(makeKey({ url: '/graphql', headers: new Headers() }, multiRoot)).not.toBe(
        `gql:MediaListCollection:ANIME:123:{}:${inlineSelHash}`
      );
      expect(rpcKey(['/graphql', multiRoot.query, multiRoot.variables, {}])).not.toBe(
        `rpc:MediaListCollection:ANIME:123:{}:${inlineSelHash}`
      );
    });

    it('BUG-26: clears RAM caches, userMap, idToUserMap, learned, and auth/pause state on disposeFeature("fastLoad") while preserving coreStorage', async () => {
      try {
        await _boot('fastLoad');
        gmStore.set('ala_mod_fastLoad_workerUrl', 'https://anilist.co/app.worker.js');

        mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ data: { Media: { id: 12345 } } }));
        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'query { Media(id: 12345) { id } }' })
        });
        await flushAsync();
        expect(flStore.size).toBeGreaterThan(0);

        flRpcCache.set('rpc:test', { time: Date.now(), msg: { ok: true } });
        extractUsersFromRpcResult({ User: { id: 4242, name: 'DisposedUser', avatar: { medium: 'x' } } });
        learned.set('anime/', { route: { shape: 'anime/', id: 1 }, reqs: [], t: Date.now() });
        setPausedUntil(Date.now() + 60_000);

        expect(flUserMap.get('disposeduser')).toBe(4242);
        expect(flIdToUserMap.get(4242)).toBe('disposeduser');
        expect(learned.size).toBeGreaterThan(0);

        disposeFeature('fastLoad');

        expect(flStore.size).toBe(0);
        expect(flRpcCache.size).toBe(0);
        expect(flUserMap.size).toBe(0);
        expect(flIdToUserMap.size).toBe(0);
        expect(learned.size).toBe(0);
        expect(flPausedUntil).toBe(0);
        expect(flFreshFloor).toBe(0);
        expect(flLastAuth).toBe('');
        expect(gmStore.get('ala_mod_fastLoad_workerUrl', null)).toBe('https://anilist.co/app.worker.js');
      } finally {
        window.fetch = ((...args: any[]) => mockNativeFetch(...args)) as any;
        await _boot('fastLoad');
      }
    });

    it('IMP-10: populates GqlFetchEvent.errors on HTTP 200 GraphQL error payloads in trackedNativeFetch and worker onIn', async () => {
      const gqlEvents: any[] = [];
      const unsub = CoreHooks.onGqlFetch((ev) => gqlEvents.push(ev));
      const origWorker = window.Worker;

      class MockWorker extends EventTarget {
        postMessage(_data: any) {}
        terminate() {}
      }

      try {
        mockNativeFetch
          .mockResolvedValueOnce(
            createJsonResponse({
              data: { DeleteMediaListEntry: null },
              errors: [{ message: 'Denied by server', status: 403 }]
            })
          )
          .mockResolvedValueOnce(
            createJsonResponse({
              data: { DeleteMediaListEntry: { deleted: true } }
            })
          );

        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: 'mutation DeleteEntry($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }',
            variables: { id: 10 },
            operationName: 'DeleteEntry'
          })
        });
        await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: 'mutation DeleteEntry($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }',
            variables: { id: 11 },
            operationName: 'DeleteEntry'
          })
        });
        await flushAsync();

        const fetchResponses = gqlEvents.filter((e) => e.phase === 'response');
        expect(fetchResponses).toHaveLength(2);
        expect(fetchResponses[0]).toMatchObject({
          ok: true,
          status: 200,
          data: { DeleteMediaListEntry: null },
          errors: [{ message: 'Denied by server', status: 403 }]
        });
        expect(fetchResponses[1].errors).toBeUndefined();

        gqlEvents.length = 0;
        (window as any).Worker = MockWorker;
        const unhook = hookWorker(() => false);
        try {
          const w = new window.Worker('/app.worker.js');
          const mutationQuery = 'mutation SaveEntry($mediaId: Int) { SaveMediaListEntry(mediaId: $mediaId) { id } }';

          w.postMessage({ type: 'RPC', id: 'm1', method: 'fetch', params: ['/graphql', mutationQuery, { mediaId: 1 }, {}] });
          w.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'RPC',
                id: 'm1',
                result: { data: { SaveMediaListEntry: null }, errors: [{ message: 'Worker validation failed' }] }
              }
            })
          );

          w.postMessage({ type: 'RPC', id: 'm2', method: 'fetch', params: ['/graphql', mutationQuery, { mediaId: 2 }, {}] });
          w.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'RPC',
                id: 'm2',
                error: 'Worker transport error'
              }
            })
          );

          w.postMessage({ type: 'RPC', id: 'm3', method: 'fetch', params: ['/graphql', mutationQuery, { mediaId: 3 }, {}] });
          w.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'RPC',
                id: 'm3',
                result: { data: { SaveMediaListEntry: { id: 3 } } }
              }
            })
          );

          const workerResponses = gqlEvents.filter((e) => e.phase === 'response');
          expect(workerResponses).toHaveLength(3);
          expect(workerResponses[0]).toMatchObject({
            ok: true,
            status: 200,
            data: { SaveMediaListEntry: null },
            errors: [{ message: 'Worker validation failed' }]
          });
          expect(workerResponses[1]).toMatchObject({
            ok: false,
            status: 500,
            errors: [{ message: 'Worker transport error' }]
          });
          expect(workerResponses[2]).toMatchObject({
            ok: true,
            status: 200,
            data: { SaveMediaListEntry: { id: 3 } }
          });
          expect(workerResponses[2].errors).toBeUndefined();
        } finally {
          unhook();
        }
      } finally {
        unsub();
        (window as any).Worker = origWorker;
        await _boot('fastLoad');
      }
    });

    it('IMP-15: generates symmetric gql:/rpc: cache keys via buildQueryCacheKey and routes RPC blockers through shared isRpcBlocked', async () => {
      const stripPrefix = (k: string) => k.replace(/^(?:gql|rpc):/, '');

      const origNuxt = (window as any).__NUXT__;
      try {
        (window as any).__NUXT__ = { state: { auth: { user: { id: 55123, name: 'ViewerSelf' } } } };
        const viewerMlc = {
          query: 'query ($type: MediaType) { MediaListCollection(type: $type) { lists { name } } }',
          variables: { type: 'ANIME' }
        };
        const viewerSelHash = hashMediaListSelection(viewerMlc.query);
        const gqlViewerKey = makeKey({ url: 'https://graphql.anilist.co', headers: new Headers() }, viewerMlc);
        const rpcViewerKey = rpcKey(['https://graphql.anilist.co', viewerMlc.query, viewerMlc.variables, {}]);
        expect(gqlViewerKey).toBe(`gql:MediaListCollection:ANIME:55123:{}:${viewerSelHash}`);
        expect(rpcViewerKey).toBe(`rpc:MediaListCollection:ANIME:55123:{}:${viewerSelHash}`);
        expect(buildQueryCacheKey('gql', 'https://graphql.anilist.co', viewerMlc.query, viewerMlc.variables)).toBe(gqlViewerKey);

        delete (window as any).__NUXT__;
        const anonGqlKey = makeKey({ url: '/graphql', headers: new Headers() }, viewerMlc);
        const anonRpcKey = rpcKey(['/graphql', viewerMlc.query, viewerMlc.variables, {}]);
        expect(anonGqlKey).toBe(`gql:MediaListCollection:ANIME:me:{}:${viewerSelHash}`);
        expect(anonRpcKey).toBe(`rpc:MediaListCollection:ANIME:me:{}:${viewerSelHash}`);
      } finally {
        if (origNuxt === undefined) delete (window as any).__NUXT__;
        else (window as any).__NUXT__ = origNuxt;
      }

      const nonCanonicalCases = [
        {
          query: 'query ($userId: Int, $type: MediaType) { MediaListCollection(userId: $userId, type: $type) { lists { name } } Viewer { id } }',
          variables: { userId: 777, type: 'MANGA' }
        },
        {
          query: 'query { MediaListCollection(userId: 777, type: ANIME, status: CURRENT) { lists { name } } }',
          variables: {}
        },
        {
          query: 'query ($userId: Int) { MediaListCollection(userId: 999, type: ANIME) { lists { name } } }',
          variables: { userId: 777 }
        }
      ];
      for (const tc of nonCanonicalCases) {
        const g = makeKey({ url: '/graphql', headers: new Headers() }, tc);
        const r = rpcKey(['/graphql', tc.query, tc.variables, {}]);
        expect(g.startsWith('gql:MediaListCollection:')).toBe(true);
        expect(r.startsWith('rpc:MediaListCollection:')).toBe(true);
        expect(g.endsWith(':{}')).toBe(false);
        expect(stripPrefix(g)).toBe(stripPrefix(r));
      }

      const taxQuery = 'query { GenreCollection MediaTagCollection { id name } }';
      const gqlTax = makeKey({ url: '/graphql', headers: new Headers() }, { query: taxQuery, variables: {} });
      const rpcTax = rpcKey(['/graphql', taxQuery, {}, {}]);
      expect(gqlTax.startsWith('gql:Taxonomy:both:')).toBe(true);
      expect(rpcTax.startsWith('rpc:Taxonomy:both:')).toBe(true);
      expect(stripPrefix(gqlTax)).toBe(stripPrefix(rpcTax));

      const viewerQuery = 'query { Viewer { id name } }';
      const gqlViewer = makeKey(
        { url: '/graphql', headers: new Headers({ Authorization: 'Bearer abc123' }) },
        { query: viewerQuery, variables: {} }
      );
      const rpcViewer = rpcKey(['/graphql', viewerQuery, {}, { authorization: 'Bearer abc123' }]);
      expect(gqlViewer.startsWith('gql:Viewer:')).toBe(true);
      expect(rpcViewer.startsWith('rpc:Viewer:')).toBe(true);
      expect(stripPrefix(gqlViewer)).toBe(stripPrefix(rpcViewer));

      const genericQuery = 'query ($id: Int) { Media(id: $id) { id title { romaji } } }';
      const gqlGeneric = makeKey(
        { url: 'https://graphql.anilist.co', headers: new Headers({ authorization: 'Bearer xyz' }) },
        { query: genericQuery, variables: { id: 42 } }
      );
      const rpcGeneric = rpcKey([
        'https://graphql.anilist.co',
        genericQuery,
        { id: 42 },
        { Authorization: 'Bearer xyz' }
      ]);
      expect(gqlGeneric).toBe(rpcGeneric);

      const pageWin = window as any;
      const unregHookBlocker = CoreHooks.blockRpc((q, v) => q.includes('BlockedOp') && v?.page === 3);
      try {
        expect(isRpcBlocked('query   BlockedOp { Page { id } }', { page: 3 })).toBe(true);
        expect(isRpcBlocked('query   BlockedOp { Page { id } }', { page: 1 })).toBe(false);

        pageWin.__ALFL_RPC_BLOCK__ = (_q: string, v: any) => v?.id === 909 && Number(v?.page) > 1;
        expect(isRpcBlocked('query Any { Page { id } }', { id: 909, page: 2 })).toBe(true);
        expect(isRpcBlocked('query Any { Page { id } }', { id: 909, page: 1 })).toBe(false);

        pageWin.__ALFL_RPC_BLOCK__ = () => {
          throw new Error('blocker boom');
        };
        expect(isRpcBlocked('query Safe { Page { id } }', { id: 1 })).toBe(false);
      } finally {
        unregHookBlocker();
        delete pageWin.__ALFL_RPC_BLOCK__;
      }

      const origWorker = window.Worker;
      const posted: any[] = [];
      class MockBlockWorker extends EventTarget {
        postMessage(data: any) {
          posted.push(data);
        }
        terminate() {}
      }
      const unregWorkerBlocker = CoreHooks.blockRpc((_q, v) => v?.id === 808 && Number(v?.page) > 1);
      (window as any).Worker = MockBlockWorker;
      const unhook = hookWorker(() => false);
      try {
        const w = new window.Worker('/app.worker.js');
        const replies: any[] = [];
        w.addEventListener('message', (ev: any) => replies.push(ev.data));
        w.postMessage({
          type: 'RPC',
          id: 'blk-1',
          method: 'fetch',
          params: ['/graphql', 'query($id:Int,$page:Int){Page(page:$page){mediaList(userId:$id){id}}}', { id: 808, page: 2 }, {}]
        });
        await flushAsync();
        expect(posted).toHaveLength(0);
        expect(replies).toHaveLength(1);
        expect(replies[0].result.data.Page.mediaList).toEqual([]);
      } finally {
        unhook();
        unregWorkerBlocker();
        (window as any).Worker = origWorker;
        await _boot('fastLoad');
      }
    });

    it('runs CoreHooks.interceptGql on both network misses and RAM cache hits before emitGqlFetch without mutating cached snapshots', async () => {
      const gqlEvents: any[] = [];
      const unsubGql = CoreHooks.onGqlFetch((ev) => gqlEvents.push(ev));
      const unsubIntercept = CoreHooks.interceptGql(async (ctx) => {
        if (!ctx.variables?.search) return;
        return {
          data: {
            Page: {
              media: [{ id: 154587, title: { userPreferred: 'Intercepted Frieren' } }]
            }
          }
        };
      });

      const body = JSON.stringify({
        query: 'query ($search: String) { Page { media(search: $search) { id title { userPreferred } } } }',
        variables: { search: 'Freiren' }
      });

      try {
        mockNativeFetch.mockResolvedValueOnce(createJsonResponse({ data: { Page: { media: [] } } }));

        const missRes = await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body
        });
        expect((await missRes.json()).data.Page.media).toEqual([
          { id: 154587, title: { userPreferred: 'Intercepted Frieren' } }
        ]);
        expect(mockNativeFetch).toHaveBeenCalledTimes(1);

        const hitRes = await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body
        });
        expect((await hitRes.json()).data.Page.media).toEqual([
          { id: 154587, title: { userPreferred: 'Intercepted Frieren' } }
        ]);
        expect(mockNativeFetch).toHaveBeenCalledTimes(1);

        const responseEvents = gqlEvents.filter((e) => e.phase === 'response');
        expect(responseEvents).toHaveLength(2);
        expect(responseEvents[0].data.Page.media).toHaveLength(1);
        expect(responseEvents[1].data.Page.media).toHaveLength(1);

        unsubIntercept();
        const plainHit = await window.fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body
        });
        expect((await plainHit.json()).data.Page.media).toEqual([]);
      } finally {
        unsubIntercept();
        unsubGql();
      }
    });

    it('runs CoreHooks.interceptGql and emitGqlFetch on Worker RPC search misses and cache hits', async () => {
      vi.useFakeTimers();
      const origWorker = window.Worker;
      const origPostCalls: any[] = [];
      const gqlEvents: any[] = [];

      class MockWorker extends EventTarget {
        onmessage: ((ev: MessageEvent) => void) | null = null;
        postMessage(data: any) {
          origPostCalls.push(data);
          setTimeout(() => {
            const ev = new MessageEvent('message', {
              data: {
                type: 'RPC',
                id: data.id,
                result: {
                  entities: {
                    page: {
                      'search-char': {
                        pageInfo: { total: 0, hasNextPage: true },
                        pageData: []
                      }
                    }
                  },
                  result: 'search-char'
                }
              }
            });
            this.dispatchEvent(ev);
          }, 0);
        }
        terminate() {}
      }

      const unsubGql = CoreHooks.onGqlFetch((ev) => gqlEvents.push(ev));
      const unsubIntercept = CoreHooks.interceptGql(async (ctx) => {
        if (!ctx.variables.search) return;
        await Promise.resolve();
        return {
          data: {
            Page: {
              pageInfo: { total: 1, hasNextPage: false },
              characters: [{ id: 417, name: { userPreferred: 'Lelouch Lamperouge' } }]
            }
          }
        };
      });

      let stopWorkerHook: (() => void) | null = null;
      try {
        (window as any).Worker = MockWorker;
        stopWorkerHook = hookWorker(() => false);

        const worker = new window.Worker('/search.worker.js');
        const received: any[] = [];
        worker.addEventListener('message', (ev: MessageEvent) => received.push(ev.data));

        const searchRpc = {
          type: 'RPC',
          method: 'fetch',
          params: [
            '/graphql',
            'query ($page: Int, $search: String) { Page(page: $page) { pageInfo { total hasNextPage } characters(search: $search) { id name { userPreferred } } } }',
            { page: 1, search: 'Leluch' },
            {}
          ]
        };

        worker.postMessage({ ...searchRpc, id: 'char-1' });
        await vi.advanceTimersByTimeAsync(10);
        await Promise.resolve();
        await Promise.resolve();

        expect(origPostCalls).toHaveLength(1);
        expect(received).toHaveLength(1);
        expect(received[0].result.entities.page['search-char'].pageData).toEqual([417]);
        expect(received[0].result.entities.character['417'].name.userPreferred).toBe('Lelouch Lamperouge');

        worker.postMessage({ ...searchRpc, id: 'char-2' });
        await vi.advanceTimersByTimeAsync(10);
        await Promise.resolve();
        await Promise.resolve();

        expect(origPostCalls).toHaveLength(1);
        expect(received).toHaveLength(2);
        expect(received[1].id).toBe('char-2');
        expect(received[1].result.entities.page['search-char'].pageData).toEqual([417]);

        const responses = gqlEvents.filter((e) => e.phase === 'response');
        expect(responses).toHaveLength(2);
        expect(responses[0].data.Page.characters[0].id).toBe(417);
      } finally {
        stopWorkerHook?.();
        unsubIntercept();
        unsubGql();
        (window as any).Worker = origWorker;
        vi.useRealTimers();
      }
    });
  });

  describe('Sub-Switch Toggles & Gating', () => {
    const ALL_SUB_KEYS = [
      'fastLoadGqlCache',
      'fastLoadWorkerCache',
      'fastLoadPrefetch',
      'fastLoadEarlyStart',
      'fastLoadLazyMedia',
      'fastLoadRowSkipping',
      'fastLoadCoalesceObservers'
    ] as const;

    const setFlags = (overrides: Partial<Record<(typeof ALL_SUB_KEYS)[number], boolean>>) => {
      for (const k of ALL_SUB_KEYS) {
        Settings.set(k, overrides[k] ?? true);
      }
    };

    const rebootWith = async (overrides: Partial<Record<(typeof ALL_SUB_KEYS)[number], boolean>>) => {
      disposeFeature('fastLoad');
      setFlags(overrides);
      await _boot('fastLoad');
    };

    it('registers all 7 sub-switches defaulting to true with expected sibling dependencies', () => {
      for (const k of ALL_SUB_KEYS) {
        expect(ROWS[k], `missing ROWS[${k}]`).toBeDefined();
        expect(ROWS[k].type).toBe('toggle');
        expect(ROWS[k].def).toBe(true);
      }
      expect(ROWS.fastLoadPrefetch.dependsOnAny).toEqual(['fastLoadGqlCache', 'fastLoadWorkerCache']);
      expect(ROWS.fastLoadEarlyStart.dependsOnAny).toEqual(['fastLoadGqlCache', 'fastLoadWorkerCache']);
    });

    it('decouples Worker RPC caching from GraphQL fetch caching', async () => {
      const origWorker = (window as any).Worker;
      const origFetch = window.fetch;
      const markSpy = vi.spyOn(CoreHooks, 'markFetchOwner');
      const createdWorkers: any[] = [];
      class FakeWorker extends EventTarget {
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor(_url: string) {
          super();
          createdWorkers.push(this);
        }
      }

      try {
        // gqlCache off + workerCache on: fetch stays unwrapped, Worker hooks, bridge registers.
        (window as any).Worker = FakeWorker;
        const baseFetch = vi.fn(async () => createJsonResponse({ data: {} }));
        window.fetch = baseFetch as any;
        markSpy.mockClear();

        await rebootWith({ fastLoadGqlCache: false, fastLoadWorkerCache: true });

        expect(window.fetch).toBe(baseFetch);
        expect(markSpy).not.toHaveBeenCalledWith(true);
        expect(CoreHooks.getCacheBridge()).not.toBeNull();
        expect((window as any).Worker).not.toBe(FakeWorker);

        // gqlCache on + workerCache off: fetch wraps, markFetchOwner(true) called, Worker stays unhooked.
        (window as any).Worker = FakeWorker;
        window.fetch = baseFetch as any;
        markSpy.mockClear();

        await rebootWith({ fastLoadGqlCache: true, fastLoadWorkerCache: false });

        expect(window.fetch).not.toBe(baseFetch);
        expect(markSpy).toHaveBeenCalledWith(true);
        expect(CoreHooks.getCacheBridge()).not.toBeNull();
        expect((window as any).Worker).toBe(FakeWorker);

        // Worker list prefetch is skipped when workerCache is off.
        const anchor = document.createElement('a');
        anchor.href = 'https://anilist.co/user/Alice/animelist';
        prefetchFor(anchor, () => false);
        expect(createdWorkers).toHaveLength(0);
      } finally {
        markSpy.mockRestore();
        (window as any).Worker = origWorker;
        window.fetch = origFetch;
        await rebootWith({});
      }
    });

    it('skips cache bridge and prefetch listeners when disabled or when both caches are off', async () => {
      const origWorker = (window as any).Worker;
      const origFetch = window.fetch;
      const addSpy = vi.spyOn(document, 'addEventListener');
      class FakeWorker extends EventTarget {
        postMessage = vi.fn();
        terminate = vi.fn();
      }

      try {
        (window as any).Worker = FakeWorker;
        const baseFetch = vi.fn(async () => createJsonResponse({ data: {} }));
        window.fetch = baseFetch as any;

        addSpy.mockClear();
        await rebootWith({ fastLoadGqlCache: false, fastLoadWorkerCache: false });

        expect(CoreHooks.getCacheBridge()).toBeNull();
        expect(window.fetch).toBe(baseFetch);
        expect((window as any).Worker).toBe(FakeWorker);
        expect(addSpy.mock.calls.some(([type]) => type === 'pointerover' || type === 'pointerdown')).toBe(false);

        addSpy.mockClear();
        await rebootWith({ fastLoadPrefetch: false });

        expect(addSpy.mock.calls.some(([type]) => type === 'pointerover' || type === 'pointerdown')).toBe(false);
      } finally {
        addSpy.mockRestore();
        (window as any).Worker = origWorker;
        window.fetch = origFetch;
        await rebootWith({});
      }
    });

    it('gates lazyMedia, rowSkipping, coalesceObservers, and earlyStart individually', async () => {
      disposeFeature('fastLoad');
      const origMO = window.MutationObserver;
      const origCreate = Document.prototype.createElement;
      const origFetch = window.fetch;
      const routesKey = 'ala_mod_fastLoad_routes:v4';
      const seededRoute = {
        'anime/': {
          t: Date.now(),
          id: 1,
          static: false,
          reqs: [
            {
              url: 'https://graphql.anilist.co',
              body: JSON.stringify({ query: 'query ($id: Int) { Media(id: $id) { id } }', variables: { id: 1 } }),
              headers: { 'content-type': 'application/json' },
              auth: false
            }
          ]
        }
      };

      try {
        const baseFetch = vi.fn(async () => createJsonResponse({ data: {} }));
        window.fetch = baseFetch as any;
        history.replaceState({}, '', '/anime/1/Test');
        gmStore.set(routesKey, seededRoute);

        await rebootWith({
          fastLoadLazyMedia: false,
          fastLoadRowSkipping: false,
          fastLoadCoalesceObservers: false,
          fastLoadEarlyStart: false
        });

        expect(Document.prototype.createElement).toBe(origCreate);
        expect(window.MutationObserver).toBe(origMO);
        const offStyles = Array.from(document.querySelectorAll('style')).map((s) => s.textContent || '');
        expect(offStyles.some((txt) => txt.includes('content-visibility: auto'))).toBe(false);
        expect(baseFetch).not.toHaveBeenCalled();

        await rebootWith({
          fastLoadLazyMedia: true,
          fastLoadRowSkipping: true,
          fastLoadCoalesceObservers: true,
          fastLoadEarlyStart: true
        });
        await flushAsync();

        expect(Document.prototype.createElement).not.toBe(origCreate);
        expect(window.MutationObserver).not.toBe(origMO);
        const onStyles = Array.from(document.querySelectorAll('style')).map((s) => s.textContent || '');
        expect(onStyles.some((txt) => txt.includes('content-visibility: auto'))).toBe(true);
        expect(baseFetch).toHaveBeenCalled();
      } finally {
        gmStore.del(routesKey);
        learned.clear();
        history.replaceState({}, '', '/');
        window.fetch = origFetch;
        await rebootWith({});
      }
    });
  });

  describe('Tiered TTLs, RPC Stale Fallback, RPC Prefetch, Hero Images & Row Skipping', () => {
    it('computes tiered fresh cache TTLs across query families', () => {
      const def = 15_000;
      const tax = 24 * 3600_000;
      expect(getQueryTtl({ query: 'query { GenreCollection }' }, def, tax)).toBe(tax);
      expect(getQueryTtl({ query: 'query { MediaListCollection(type: ANIME) { lists { name } } }' }, def, tax)).toBe(
        MEDIA_LIST_TTL_MS
      );
      expect(getQueryTtl({ query: 'query { Viewer { id } }' }, def, tax)).toBe(MEDIA_LIST_TTL_MS);
      for (const q of [
        'query ($name: String) { User(name: $name) { id favourites { anime { nodes { id } } } } }',
        'query ($name: String) { User(name: $name) { statistics { anime { count } } } }',
        'query ($id: Int) { Media(id: $id) { id } }',
        'query ($id: Int) { Character(id: $id) { id } }',
        'query ($id: Int) { Staff(id: $id) { id } }',
        'query ($id: Int) { Studio(id: $id) { id } }',
        'query ($id: Int!) { Page(page: 1) { following(userId: $id) { id name } } }',
        'query ($id: Int!) { Page(page: 1) { followers(userId: $id) { id name } } }'
      ]) {
        expect(getQueryTtl({ query: q }, def, tax), q).toBe(SLOW_ENTITY_TTL_MS);
      }
      // Volatile social queries stay on default TTL (and are bypassed by cache guards).
      expect(getQueryTtl({ query: 'query ($id: Int) { User(id: $id) { id } Page { activities(userId: $id) { id } } }' }, def, tax)).toBe(
        def
      );
      expect(getQueryTtl({ query: 'query { Page { media(search: "foo") { id } } }' }, def, tax)).toBe(def);
    });

    it('serves stale Worker RPC snapshots only on transient errors without refreshing timestamp', async () => {
      vi.useFakeTimers();
      const origWorker = (window as any).Worker;
      const statsObj = (window as any).__ALFL_STATS__;
      const startStale = statsObj.staleServed;
      let nextError: any = null;

      class MockWorker extends EventTarget {
        constructor(_url: string) {
          super();
        }
        postMessage(msg: any) {
          setTimeout(() => {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: nextError != null ? { type: 'RPC', id: msg.id, error: nextError } : { type: 'RPC', id: msg.id, result: { Media: { id: 42 } } }
              })
            );
          }, 0);
        }
        terminate() {}
      }

      let stopHook: (() => void) | null = null;
      try {
        (window as any).Worker = MockWorker;
        stopHook = hookWorker(() => false);
        const w = new window.Worker('/app.worker.js');
        const replies: any[] = [];
        w.addEventListener('message', (ev: MessageEvent) => replies.push(ev.data));

        const params = ['/graphql', 'query ($id: Int) { Media(id: $id) { id } }', { id: 42 }, {}];
        w.postMessage({ type: 'RPC', id: 'r1', method: 'fetch', params });
        await vi.advanceTimersByTimeAsync(10);
        expect(replies).toHaveLength(1);
        expect(replies[0].result.Media.id).toBe(42);

        const key = rpcKey(params);
        const cachedTime = flRpcCache.get(key)!.time;

        // Advance past fresh 3m TTL but within 10m stale window.
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        nextError = { status: 429, message: 'Too Many Requests' };
        w.postMessage({ type: 'RPC', id: 'r2', method: 'fetch', params });
        await vi.advanceTimersByTimeAsync(10);

        expect(replies).toHaveLength(2);
        expect(replies[1].error).toBeUndefined();
        expect(replies[1].result.Media.id).toBe(42);
        expect(statsObj.staleServed).toBe(startStale + 1);
        expect(flRpcCache.get(key)!.time).toBe(cachedTime);

        // Definitive 404 must NOT be masked by stale cache.
        nextError = { status: 404, message: 'Not Found' };
        w.postMessage({ type: 'RPC', id: 'r3', method: 'fetch', params });
        await vi.advanceTimersByTimeAsync(10);

        expect(replies).toHaveLength(3);
        expect(replies[2].error).toEqual({ status: 404, message: 'Not Found' });
        expect(statsObj.staleServed).toBe(startStale + 1);
      } finally {
        stopHook?.();
        (window as any).Worker = origWorker;
        vi.useRealTimers();
      }
    });

    it('learns non-list Worker RPC routes without auth tokens and replays on hover prefetch', async () => {
      vi.useFakeTimers();
      const origWorker = (window as any).Worker;
      const dispatched: any[] = [];
      const routesHttpKey = 'ala_mod_fastLoad_routes:v4';
      const routesRpcKey = 'ala_mod_fastLoad_rpcRoutes:v1';

      class MockWorker extends EventTarget {
        constructor(_url: string) {
          super();
        }
        postMessage(msg: any) {
          dispatched.push(msg);
        }
        terminate() {}
      }

      let stopHook: (() => void) | null = null;
      try {
        gmStore.del(routesHttpKey);
        gmStore.del(routesRpcKey);
        learned.clear();
        learnedRpc.clear();
        (window as any).Worker = MockWorker;
        stopHook = hookWorker(() => false, rememberRpcQuery);

        history.replaceState({}, '', '/user/Alice/favorites');
        initRoutes({ timeout: (fn, ms) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); }, debounce: (fn, ms) => { let t: any; const wrapped: any = (...a: any[]) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; wrapped.cancel = () => clearTimeout(t); return wrapped; } }, { gqlCache: true, workerCache: true, prefetch: true, earlyStart: true });

        // Instantiate page worker so workerUrl is captured.
        const pageWorker = new window.Worker('https://anilist.co/js/app.worker.js');
        pageWorker.postMessage({
          type: 'RPC',
          id: 'fav-1',
          method: 'fetch',
          params: [
            '/graphql',
            'query ($name: String) { User(name: $name) { id name favourites { anime { nodes { id } } } } }',
            { name: 'Alice' },
            { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' }
          ]
        });

        await vi.advanceTimersByTimeAsync(1100);
        expect(learnedRpc.has('user/favorites')).toBe(true);
        const persistedRpc = gmStore.get<any>(routesRpcKey, null);
        expect(persistedRpc?.['user/favorites']?.reqs).toHaveLength(1);
        expect(persistedRpc['user/favorites'].reqs[0].headers.Authorization).toBeUndefined();
        expect(persistedRpc['user/favorites'].reqs[0].headers.authorization).toBeUndefined();
        expect(persistedRpc['user/favorites'].reqs[0].auth).toBe(true);
        expect(gmStore.get<any>(routesHttpKey, null)).toBeNull();

        // Hover Bob's favorites link: rewrites name to Bob and injects live auth header.
        dispatched.length = 0;
        const anchor = document.createElement('a');
        anchor.href = 'https://anilist.co/user/Bob/favorites';
        prefetchFor(anchor, () => false);

        expect(dispatched).toHaveLength(1);
        expect(String(dispatched[0].id)).toMatch(/^alfl_prefetch_route_/);
        expect(dispatched[0].params[2]).toEqual({ name: 'Bob' });
        expect(dispatched[0].params[3].Authorization).toBe('Bearer secret-token');
      } finally {
        stopHook?.();
        gmStore.del(routesRpcKey);
        learnedRpc.clear();
        history.replaceState({}, '', '/');
        (window as any).Worker = origWorker;
        vi.useRealTimers();
      }
    });

    it('rewrites options.page.id on Worker RPC route replay and refuses to cache mismatched page IDs', async () => {
      vi.useFakeTimers();
      const origWorker = (window as any).Worker;
      const dispatched: any[] = [];
      let returnWrongPageId = false;

      class MockWorker extends EventTarget {
        constructor(_url: string) {
          super();
        }
        postMessage(msg: any) {
          dispatched.push(msg);
          if (String(msg.id).startsWith('alfl_prefetch_route_')) {
            setTimeout(() => {
              const pageId = returnWrongPageId ? 'mediaFollowing-152677' : msg.params[4]?.page?.id;
              this.dispatchEvent(
                new MessageEvent('message', {
                  data: {
                    type: 'RPC',
                    id: msg.id,
                    result: { entities: { page: { [pageId]: { pageData: [1] } } }, result: pageId }
                  }
                })
              );
            }, 0);
          }
        }
        terminate() {}
      }

      let stopHook: (() => void) | null = null;
      try {
        flRpcCache.clear();
        learnedRpc.clear();
        (window as any).Worker = MockWorker;
        stopHook = hookWorker(() => false, rememberRpcQuery);

        history.replaceState({}, '', '/anime/152677/');
        initRoutes(
          {
            timeout: (fn, ms) => {
              const id = setTimeout(fn, ms);
              return () => clearTimeout(id);
            },
            debounce: (fn, ms) => {
              let t: any;
              const wrapped: any = (...a: any[]) => {
                clearTimeout(t);
                t = setTimeout(() => fn(...a), ms);
              };
              wrapped.cancel = () => clearTimeout(t);
              return wrapped;
            }
          },
          { gqlCache: true, workerCache: true, prefetch: true, earlyStart: true }
        );

        const pageWorker = new window.Worker('https://anilist.co/js/app.worker.js');
        const followingQuery =
          'query($id:Int,$page:Int,$perPage:Int){Page(page:$page,perPage:$perPage){mediaList(mediaId:$id,isFollowing:true){id}}}';
        const forumQuery =
          'query($id:Int,$page:Int,$perPage:Int){Page(page:$page,perPage:$perPage){threads(mediaCategoryId:$id){id}}}';

        pageWorker.postMessage({
          type: 'RPC',
          id: 'follow-1',
          method: 'fetch',
          params: ['/graphql', followingQuery, { id: 152677, page: 1, perPage: 5 }, {}, { page: { id: 'mediaFollowing-152677' } }]
        });
        pageWorker.postMessage({
          type: 'RPC',
          id: 'forum-1',
          method: 'fetch',
          params: ['/graphql', forumQuery, { id: 152677, page: 1, perPage: 2 }, {}, { page: { id: 'forumFeed-recent-{"media":152677}' } }]
        });

        dispatched.length = 0;
        const anchor = document.createElement('a');
        anchor.href = 'https://anilist.co/anime/128712/';
        prefetchFor(anchor, () => false);

        expect(dispatched).toHaveLength(2);
        expect(dispatched[0].params[2]).toEqual({ id: 128712, page: 1, perPage: 5 });
        expect(dispatched[0].params[4]).toEqual({ page: { id: 'mediaFollowing-128712' } });
        expect(dispatched[1].params[2]).toEqual({ id: 128712, page: 1, perPage: 2 });
        expect(dispatched[1].params[4]).toEqual({ page: { id: 'forumFeed-recent-{"media":128712}' } });

        await vi.advanceTimersByTimeAsync(10);
        const goodFollowKey = rpcKey(['/graphql', followingQuery, { id: 128712, page: 1, perPage: 5 }, {}, { page: { id: 'mediaFollowing-128712' } }]);
        expect(flRpcCache.get(goodFollowKey)?.msg?.result?.result).toBe('mediaFollowing-128712');

        // Distinct options.page.id must not collide in rpcKey.
        const otherKey = rpcKey(['/graphql', followingQuery, { id: 128712, page: 1, perPage: 5 }, {}, { page: { id: 'mediaFollowing-999' } }]);
        expect(otherKey).not.toBe(goodFollowKey);

        // If a Worker ever replies with a mismatched normalizr page ID, refuse to cache it.
        flRpcCache.clear();
        returnWrongPageId = true;
        const anchor2 = document.createElement('a');
        anchor2.href = 'https://anilist.co/anime/20811/';
        prefetchFor(anchor2, () => false);
        await vi.advanceTimersByTimeAsync(10);
        const badFollowKey = rpcKey(['/graphql', followingQuery, { id: 20811, page: 1, perPage: 5 }, {}, { page: { id: 'mediaFollowing-20811' } }]);
        expect(flRpcCache.has(badFollowKey)).toBe(false);
      } finally {
        stopHook?.();
        flRpcCache.clear();
        learnedRpc.clear();
        gmStore.del('ala_mod_fastLoad_rpcRoutes:v1');
        history.replaceState({}, '', '/');
        (window as any).Worker = origWorker;
        vi.useRealTimers();
      }
    });

    it('exempts hero cover, avatar, and logo images from lazy loading and excludes unsafe row-skipping selectors', () => {
      document.body.innerHTML = `
        <div class="nav"><div class="logo"><img loading="lazy" decoding="async" alt="logo"></div></div>
        <div class="cover-wrap"><img class="cover" loading="lazy" decoding="async" alt="cover"></div>
        <div class="banner-content"><img class="avatar" loading="lazy" decoding="async" alt="avatar"></div>
      `;

      const undoLazy = installLazyMedia();
      const undoRows = installRowSkipping();
      try {
        const cover = document.querySelector<HTMLImageElement>('.cover-wrap img.cover')!;
        const avatar = document.querySelector<HTMLImageElement>('.banner-content img.avatar')!;
        const logo = document.querySelector<HTMLImageElement>('.logo img')!;
        expect(cover.loading).toBe('eager');
        expect(cover.decoding).toBe('sync');
        expect((cover as any).fetchPriority).toBe('high');
        expect(avatar.loading).toBe('eager');
        expect(avatar.decoding).toBe('sync');
        expect(logo.loading).toBe('eager');
        expect(logo.decoding).toBe('sync');

        const createdImg = document.createElement('img');
        expect(createdImg.loading).toBe('lazy');

        const styles = Array.from(document.querySelectorAll('style')).map((s) => s.textContent || '');
        const sheet = styles.find((txt) => txt.includes('content-visibility: auto')) || '';
        for (const sel of ['.favourites-wrap .favourite', '.role-card', '.recommendation-card']) {
          expect(sheet, `missing selector ${sel}`).toContain(sel);
        }
        for (const unsafe of ['.media-preview-card', '.results .media-card', '.review-card']) {
          expect(sheet, `unsafe selector ${unsafe} should be excluded`).not.toContain(unsafe);
        }
      } finally {
        undoRows();
        undoLazy();
        document.body.innerHTML = '';
      }
    });

    it('temporarily disables row skipping via data-alfast-reflow on zoom/width resize and cleans up', async () => {
      vi.useFakeTimers();
      const origDpr = window.devicePixelRatio;
      const undoRows = installRowSkipping();
      try {
        expect(document.documentElement.dataset.alfastReflow).toBeUndefined();
        Object.defineProperty(window, 'devicePixelRatio', { value: origDpr + 0.5, configurable: true });
        window.dispatchEvent(new Event('resize'));
        expect(document.documentElement.dataset.alfastReflow).toBe('1');

        await vi.advanceTimersByTimeAsync(210);
        expect(document.documentElement.dataset.alfastReflow).toBeUndefined();

        // Also clear attribute immediately if disposed mid-reflow.
        Object.defineProperty(window, 'devicePixelRatio', { value: origDpr + 1, configurable: true });
        window.dispatchEvent(new Event('resize'));
        expect(document.documentElement.dataset.alfastReflow).toBe('1');
        undoRows();
        expect(document.documentElement.dataset.alfastReflow).toBeUndefined();
      } finally {
        Object.defineProperty(window, 'devicePixelRatio', { value: origDpr, configurable: true });
        undoRows();
        vi.useRealTimers();
      }
    });
  });
});
});
