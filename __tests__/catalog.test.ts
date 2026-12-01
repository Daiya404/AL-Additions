import { describe, it, expect, vi } from 'vitest';
import { CoreHooks } from '../src/core/bus';
import { createCatalogEngine } from '../src/core/catalog';

function createMockIdbFactory(): IDBFactory {
  const storesByDb = new Map<string, Map<string, Map<any, any>>>();

  const makeReq = <T>(run: () => T): IDBRequest<T> => {
    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  return {
    open(name: string) {
      const openReq: any = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null
      };

      let dbStores = storesByDb.get(name);
      const isNew = !dbStores;
      if (!dbStores) {
        dbStores = new Map();
        storesByDb.set(name, dbStores);
      }

      const db: any = {
        name,
        version: 1,
        onversionchange: null,
        objectStoreNames: {
          contains: (storeName: string) => dbStores!.has(storeName)
        },
        createObjectStore(storeName: string) {
          if (!dbStores!.has(storeName)) dbStores!.set(storeName, new Map());
          return {};
        },
        close() {},
        transaction(storeNames: string | string[]) {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const tx: any = { oncomplete: null, onerror: null, onabort: null };
          let completed = false;
          const scheduleComplete = () => {
            if (completed) return;
            completed = true;
            queueMicrotask(() => tx.oncomplete?.({ target: tx }));
          };
          tx.objectStore = (storeName: string) => {
            if (!names.includes(storeName)) {
              throw new Error(`Store ${storeName} not in transaction`);
            }
            const map = dbStores!.get(storeName)!;
            return {
              get: (key: any) => makeReq(() => (map.has(key) ? structuredClone(map.get(key)) : undefined)),
              getAll: () => makeReq(() => Array.from(map.values()).map((v) => structuredClone(v))),
              put: (val: any) => {
                const key = val.entity ?? val.id;
                map.set(key, structuredClone(val));
                scheduleComplete();
                return makeReq(() => key);
              },
              delete: (key: any) => {
                map.delete(key);
                scheduleComplete();
                return makeReq(() => undefined);
              },
              clear: () => {
                map.clear();
                scheduleComplete();
                return makeReq(() => undefined);
              }
            };
          };
          return tx;
        }
      };

      openReq.result = db;
      queueMicrotask(() => {
        if (isNew) openReq.onupgradeneeded?.({ target: openReq });
        openReq.onsuccess?.({ target: openReq });
      });
      return openReq;
    }
  } as unknown as IDBFactory;
}

describe('core/catalog: IndexedDB shared offline catalog', () => {
  it('merges multi-subscriber selections, harvests onGqlFetch without clobbering, and persists through mock IDB', async () => {
    const idbFactory = createMockIdbFactory();
    const engine = createCatalogEngine({
      idbFactory,
      flushDelayMs: 5,
      maintenanceInitialMs: 60_000
    });

    const subA = engine.subscribe('Media:ANIME', {
      title: { romaji: true, english: true },
      genres: true,
      tags: { name: true, isMediaSpoiler: true }
    });
    const subB = engine.subscribe('Media:ANIME', {
      title: { native: true },
      tags: { name: true, rank: true }
    });

    const onUpdateA = vi.fn();
    subA.onUpdate(onUpdateA);

    // 1. Rich Search response captured on bus
    CoreHooks.emitGqlFetch({
      phase: 'response',
      url: 'https://graphql.anilist.co',
      query: `query {
        Page {
          media(type: ANIME) {
            id
            title { romaji english native }
            genres
            tags { name rank isMediaSpoiler }
          }
        }
      }`,
      variables: {},
      status: 200,
      ok: true,
      data: {
        Page: {
          media: [
            {
              id: 16498,
              title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan', native: '進撃の巨人' },
              genres: ['Action', 'Drama'],
              tags: [
                { name: 'Tragedy', rank: 92, isMediaSpoiler: false },
                { name: 'Time Manipulation', rank: 80, isMediaSpoiler: true }
              ]
            }
          ]
        }
      }
    });

    // Wait a tick for async flush + reads
    await new Promise((r) => setTimeout(r, 25));
    expect(onUpdateA).toHaveBeenCalledTimes(1);

    // 2. Sparse list query updates title.native ONLY without wiping genres/tags/isMediaSpoiler
    CoreHooks.emitGqlFetch({
      phase: 'response',
      url: 'https://graphql.anilist.co',
      query: `query ($type: MediaType) {
        MediaListCollection(type: $type) {
          lists {
            entries {
              media {
                id
                title { romaji native }
                tags { name rank }
              }
            }
          }
        }
      }`,
      variables: { type: 'ANIME' },
      status: 200,
      ok: true,
      data: {
        MediaListCollection: {
          lists: [
            {
              entries: [
                {
                  media: {
                    id: 16498,
                    title: { romaji: 'Shingeki no Kyojin', native: '進撃の巨人' },
                    tags: [
                      { name: 'Tragedy', rank: 95 },
                      { name: 'Time Manipulation', rank: 81 }
                    ]
                  }
                }
              ]
            }
          ]
        }
      }
    });

    await engine.flushAll();

    const rowsA = await subA.getAll();
    const rowsB = await subB.getAll();
    expect(rowsA).toEqual([
      {
        id: 16498,
        title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' },
        genres: ['Action', 'Drama'],
        tags: [
          { name: 'Tragedy', isMediaSpoiler: false },
          { name: 'Time Manipulation', isMediaSpoiler: true }
        ]
      }
    ]);
    expect(rowsB).toEqual([
      {
        id: 16498,
        title: { native: '進撃の巨人' },
        tags: [
          { name: 'Tragedy', rank: 95 },
          { name: 'Time Manipulation', rank: 81 }
        ]
      }
    ]);

    engine.dispose();

    // 3. Re-open a fresh engine against the same IDBFactory to verify persistence across reloads
    const engine2 = createCatalogEngine({
      idbFactory,
      flushDelayMs: 5,
      maintenanceInitialMs: 60_000
    });
    const subReloaded = engine2.subscribe('Media:ANIME', {
      title: { romaji: true, english: true },
      genres: true
    });
    const reloaded = await subReloaded.getByIds([16498]);
    expect(reloaded).toEqual([
      {
        id: 16498,
        title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' },
        genres: ['Action', 'Drama']
      }
    ]);
    engine2.dispose();
  });

  it('backfills newly subscribed fields only, seeds POPULARITY_DESC/FAVOURITES_DESC, compacts disabled fields, and hydrates batches', async () => {
    const queryCalls: Array<{ query: string; vars: Record<string, any> }> = [];
    let currentTime = 1_000_000;

    const engine = createCatalogEngine({
      now: () => currentTime,
      flushDelayMs: 5,
      maintenanceInitialMs: 60_000,
      getApi: () => ({
        resumeAt: () => 0,
        query: async <T = any>(query: string, vars: Record<string, any> = {}): Promise<T> => {
          queryCalls.push({ query, vars });
          if (vars.ids) {
            if (query.includes('nextAiringEpisode') && !query.includes('genres')) {
              return {
                Page: {
                  media: (vars.ids as number[]).map((id) => ({
                    id,
                    type: 'ANIME',
                    status: 'RELEASING',
                    nextAiringEpisode: { episode: 7 }
                  }))
                }
              } as T;
            }
            if (query.includes('media(id_in:')) {
              return {
                Page: {
                  media: (vars.ids as number[]).map((id) => ({
                    id,
                    type: 'ANIME',
                    status: 'FINISHED',
                    title: { romaji: `Hydrated ${id}` },
                    genres: ['Sci-Fi']
                  }))
                }
              } as T;
            }
          }
          if (query.includes('characters(sort: $sort)')) {
            return {
              Page: {
                pageInfo: { hasNextPage: false },
                characters: [{ id: 500, name: { full: 'Lelouch' }, favourites: 50000 }]
              }
            } as T;
          }
          if (query.includes('media(type: $type, sort: $sort)')) {
            return {
              Page: {
                pageInfo: { hasNextPage: false },
                media: [
                  { id: 1, type: 'ANIME', status: 'FINISHED', title: { romaji: 'Cowboy Bebop' }, genres: ['Action'] }
                ]
              }
            } as T;
          }
          return { Page: { media: [] } } as T;
        }
      })
    });

    // Subscribe Anime (seedTop: 50) + Character (seedTop: 50)
    const animeSub = engine.subscribe('Media:ANIME', { title: { romaji: true }, genres: true }, { seedTop: 50 });
    const charSub = engine.subscribe('Character', { name: { full: true }, favourites: true }, { seedTop: 50 });
    await new Promise((r) => setTimeout(r, 10));

    // Step 1: maintenance seeds Media:ANIME with POPULARITY_DESC
    await engine.runMaintenanceCycle();
    expect(queryCalls[0].vars).toMatchObject({ page: 1, perPage: 50, sort: 'POPULARITY_DESC', type: 'ANIME' });
    expect(await animeSub.getAll()).toEqual([{ id: 1, title: { romaji: 'Cowboy Bebop' }, genres: ['Action'] }]);

    // Step 2: maintenance seeds Character with FAVOURITES_DESC
    await engine.runMaintenanceCycle();
    expect(queryCalls[1].vars).toMatchObject({ page: 1, perPage: 50, sort: 'FAVOURITES_DESC' });
    expect(await charSub.getAll()).toEqual([{ id: 500, name: { full: 'Lelouch' }, favourites: 50000 }]);

    // Step 3: new subscriber adds nextAiringEpisode.episode -> backfill fetches ONLY missing subfield
    const airingSub = engine.subscribe('Media:ANIME', { nextAiringEpisode: { episode: true } });
    await new Promise((r) => setTimeout(r, 10));
    await engine.runMaintenanceCycle();

    const backfillCall = queryCalls[2];
    expect(backfillCall.vars.ids).toEqual([1]);
    expect(backfillCall.query).toContain('nextAiringEpisode { episode }');
    expect(backfillCall.query).not.toContain('genres');
    expect(await airingSub.getByIds([1])).toEqual([{ id: 1, nextAiringEpisode: { episode: 7 } }]);

    // Step 4: unsubscribe airingSub -> lazy compaction prunes nextAiringEpisode on maintenance
    airingSub.unsubscribe();
    await new Promise((r) => setTimeout(r, 10));
    await engine.runMaintenanceCycle();

    // Resubscribing after compaction sees nextAiringEpisode missing again (completeCount = 0)
    const airingSub2 = engine.subscribe('Media:ANIME', { nextAiringEpisode: { episode: true } });
    await new Promise((r) => setTimeout(r, 10));
    const statsAfterCompact = await airingSub2.getStats();
    expect(statsAfterCompact.count).toBe(1);
    expect(statsAfterCompact.completeCount).toBe(0);

    // On-demand hydrate fetches missing IDs (deduplicating already-complete ID 1)
    airingSub2.unsubscribe();
    const hydrated = await animeSub.hydrate([1, 200]);
    expect(hydrated).toEqual([
      { id: 1, title: { romaji: 'Cowboy Bebop' }, genres: ['Action'] },
      { id: 200, title: { romaji: 'Hydrated 200' }, genres: ['Sci-Fi'] }
    ]);

    await animeSub.clear();
    expect(await animeSub.getAll()).toEqual([]);

    engine.dispose();
  });
});
