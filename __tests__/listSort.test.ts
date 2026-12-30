import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROWS } from '../src/settings/settings';
import { setupUserListFuzzySearch } from '../src/modules/fuzzySearch/userList';
import {
  BUILT_IN_SORT_OPTIONS,
  createSortRegistry,
  fuzzyDateToNumber,
  getNestedValue,
  setupListSort,
  sortEntryIds,
  type SortOptionDef
} from '../src/modules/listSort';

describe('listSort: Settings & Registry', () => {
  it('registers listSortEnabled toggle OFF by default', () => {
    expect(ROWS.listSortEnabled).toMatchObject({ type: 'toggle', def: false });
  });

  it('pairs all 10 built-in AniList sorts with their verified direction arrows and reverse options', () => {
    expect(BUILT_IN_SORT_OPTIONS.map((o) => [o.label, o.key, Boolean(o.native)])).toEqual([
      ['Title ▲', 'title', true],
      ['Title ▼', 'title:desc', false],
      ['Score ▼', 'score', true],
      ['Score ▲', 'score:asc', false],
      ['Progress ▼', 'progress', true],
      ['Progress ▲', 'progress:asc', false],
      ['Last Updated ▼', 'updatedAt', true],
      ['Last Updated ▲', 'updatedAt:asc', false],
      ['Last Added ▼', 'id', true],
      ['Last Added ▲', 'id:asc', false],
      ['Start Date ▼', 'startedAt:date', true],
      ['Start Date ▲', 'startedAt:date:asc', false],
      ['Completed Date ▼', 'completedAt:date', true],
      ['Completed Date ▲', 'completedAt:date:asc', false],
      ['Release Date ▼', 'media.startDate:date', true],
      ['Release Date ▲', 'media.startDate:date:asc', false],
      ['Weighted Score ▼', 'media.weightedScore', true],
      ['Weighted Score ▲', 'media.weightedScore:asc', false],
      ['Popularity ▼', 'media.popularity', true],
      ['Popularity ▲', 'media.popularity:asc', false]
    ]);
  });

  it('supports registering custom derived sort options and computing fallbacks', () => {
    const registry = createSortRegistry();
    const custom: SortOptionDef = {
      key: 'custom:repeat:desc',
      label: 'Rewatches ▼',
      baseKey: 'title',
      compare: (a, b) => (Number(b.entry.repeat) || 0) - (Number(a.entry.repeat) || 0)
    };
    registry.register(custom);

    expect(registry.isKnown('custom:repeat:desc')).toBe(true);
    expect(registry.getFallbackKey('custom:repeat:desc')).toBe('title');
    expect(registry.getFallbackKey('score:asc')).toBe('score');
    expect(registry.getFallbackKey('score')).toBe('score');
    expect(registry.getFallbackKey('unknown:key')).toBe('title');

    const map = registry.buildDropdownMap();
    const keys = Object.keys(map);
    expect(keys[keys.length - 1]).toBe('Rewatches');
    expect(map['Rewatches']).toBe('custom:repeat:desc');
  });
});

describe('listSort: Field Helpers & Comparators', () => {
  it('converts fuzzy dates identically to AniList', () => {
    expect(fuzzyDateToNumber(null)).toBe(0);
    expect(fuzzyDateToNumber(undefined)).toBe(0);
    expect(fuzzyDateToNumber({ year: null, month: null, day: null })).toBe(0);
    expect(fuzzyDateToNumber({ year: 2024, month: 4, day: 5 })).toBe(20240405);
    expect(fuzzyDateToNumber({ year: 2023, month: 12, day: 1 })).toBe(20231201);
    expect(fuzzyDateToNumber({ year: 2020, month: null, day: null })).toBe(20200000);
  });

  it('reads nested dot paths safely', () => {
    expect(getNestedValue({ media: { startDate: { year: 2025 } } }, 'media.startDate.year')).toBe(2025);
    expect(getNestedValue({ media: null }, 'media.popularity')).toBeUndefined();
    expect(getNestedValue(undefined, 'a.b')).toBeUndefined();
  });

  it('sorts all 10 reverse options accurately with title asc tie-break and null/undefined last', () => {
    const store = {
      state: {
        entities: {
          listEntry: {
            1: {
              id: 300,
              score: 10,
              progress: 24,
              updatedAt: 1700000300,
              repeat: 1,
              startedAt: { year: 2024, month: 1, day: 10 },
              completedAt: { year: 2024, month: 2, day: 1 },
              media: 101
            },
            2: {
              id: 100,
              score: 0,
              progress: 1,
              updatedAt: 1700000100,
              repeat: 5,
              startedAt: { year: null, month: null, day: null },
              completedAt: { year: 2022, month: 5, day: 5 },
              media: 102
            },
            3: {
              id: 200,
              score: 5,
              progress: 12,
              updatedAt: 1700000200,
              repeat: 0,
              startedAt: { year: 2023, month: 6, day: 1 },
              completedAt: null,
              media: 103
            },
            4: {
              id: 200,
              score: 5,
              progress: 12,
              updatedAt: 1700000200,
              repeat: 2,
              startedAt: { year: 2023, month: 6, day: 1 },
              completedAt: { year: 2023, month: 7, day: 2 },
              media: 104
            }
          },
          media: {
            101: {
              title: { userPreferred: 'Charlie' },
              startDate: { year: 2024, month: 1, day: 1 },
              weightedScore: 88,
              popularity: 50000
            },
            102: {
              title: { userPreferred: 'Alpha' },
              startDate: { year: 2019, month: 10, day: 2 },
              weightedScore: null,
              popularity: 12000
            },
            103: {
              title: { userPreferred: 'Delta' },
              startDate: { year: 2021, month: 4, day: 3 },
              weightedScore: 65,
              popularity: undefined
            },
            104: {
              title: { userPreferred: 'Bravo' },
              startDate: { year: 2021, month: 4, day: 3 },
              weightedScore: 65,
              popularity: 30000
            }
          }
        }
      }
    };

    const registry = createSortRegistry();
    const ids = [1, 2, 3, 4];
    const run = (key: string) => sortEntryIds(ids, registry.get(key)!, store);

    expect(run('title:desc')).toEqual([3, 1, 4, 2]);
    expect(run('score:asc')).toEqual([2, 4, 3, 1]);
    expect(run('progress:asc')).toEqual([2, 4, 3, 1]);
    expect(run('updatedAt:asc')).toEqual([2, 4, 3, 1]);
    expect(run('id:asc')).toEqual([2, 4, 3, 1]);
    expect(run('startedAt:date:asc')).toEqual([2, 4, 3, 1]);
    expect(run('completedAt:date:asc')).toEqual([3, 2, 4, 1]);
    expect(run('media.startDate:date:asc')).toEqual([2, 4, 3, 1]);
    expect(run('media.weightedScore:asc')).toEqual([4, 3, 1, 2]);
    expect(run('media.popularity:asc')).toEqual([2, 4, 1, 3]);

    registry.register({
      key: 'repeat:desc',
      label: 'Rewatches ▼',
      baseKey: 'title',
      compare: (a, b) => (Number(b.entry.repeat) || 0) - (Number(a.entry.repeat) || 0)
    });
    expect(run('repeat:desc')).toEqual([2, 4, 1, 3]);
  });

  it('constructs output arrays using the supplied page-realm Array constructor', () => {
    const store = {
      state: {
        entities: {
          listEntry: { 1: { media: 10 }, 2: { media: 20 } },
          media: {
            10: { title: { userPreferred: 'Alpha' } },
            20: { title: { userPreferred: 'Zeta' } }
          }
        }
      }
    };
    const calls: number[] = [];
    const FakePageArray = function (this: any, len: number) {
      calls.push(len);
      return new Array(len);
    } as unknown as ArrayConstructor;
    const def = createSortRegistry().get('title:desc')!;
    const out = sortEntryIds([1, 2], def, store, FakePageArray);
    expect(out).toEqual([2, 1]);
    expect(calls).toEqual([2]);
  });
});

describe('listSort: Route Matching & Vue Integration', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete (globalThis as any).exportFunction;
  });

  function createVueListHarness(opts?: {
    initialSort?: string;
    useXray?: boolean;
    extrasLoaded?: boolean;
  }) {
    const featureAc = new AbortController();
    const routeAc = new AbortController();
    const cleanups: Array<() => void> = [];
    const bodyListeners: Array<() => void> = [];
    const fetchListExtras = vi.fn();

    const entities = {
      listEntry: {
        1: { id: 1, media: 101, score: 10, progress: 28, startedAt: { year: 2024, month: 1, day: 1 } },
        2: { id: 2, media: 102, score: 7, progress: 12, startedAt: { year: 2023, month: 5, day: 10 } },
        3: { id: 3, media: 103, score: 9, progress: 25, startedAt: { year: 2022, month: 3, day: 15 } }
      },
      media: {
        101: { id: 101, title: { userPreferred: "Frieren: Beyond Journey's End" }, format: 'TV', countryOfOrigin: 'JP' },
        102: { id: 102, title: { userPreferred: 'Attack on Titan' }, format: 'TV', countryOfOrigin: 'JP' },
        103: { id: 103, title: { userPreferred: 'Your Name.' }, format: 'MOVIE', countryOfOrigin: 'JP' }
      }
    };

    const store = {
      state: {
        entities,
        medialist: {
          currentList: 'MatiX221:ANIME',
          lazyLoaded: { extras: { 'MatiX221:ANIME': Boolean(opts?.extrasLoaded) } },
          lazyLoading: { extras: {} }
        }
      },
      getters: {
        entity: (kind: string, id: any) => (entities as any)[kind]?.[id]
      }
    };

    const origSortOptions: Record<string, string> = {
      Title: 'title',
      Score: 'score',
      Progress: 'progress',
      'Last Updated': 'updatedAt',
      'Last Added': 'id',
      'Start Date': 'startedAt:date',
      'Completed Date': 'completedAt:date',
      'Release Date': 'media.startDate:date',
      'Weighted Score': 'media.weightedScore',
      Popularity: 'media.popularity'
    };

    const rootEl = document.createElement('div');
    rootEl.className = 'medialist';
    const filtersEl = document.createElement('div');
    filtersEl.className = 'filters';
    const selectEl = document.createElement('div');
    selectEl.className = 'el-select';
    const sortInput = document.createElement('input');
    sortInput.setAttribute('placeholder', 'Sort');
    selectEl.appendChild(sortInput);
    filtersEl.appendChild(selectEl);
    rootEl.appendChild(filtersEl);
    document.body.appendChild(rootEl);

    const setSelected = vi.fn();
    const selectVm: any = {
      $attrs: { placeholder: 'Sort' },
      $children: [],
      setSelected
    };
    const filtersVm: any = {
      $options: { _componentTag: 'list-filters' },
      $el: filtersEl,
      $children: [selectVm],
      $nextTick: (cb: () => void) => cb(),
      sortOptions: origSortOptions
    };

    function ListSection(this: any) {}
    const nativeListEntries = vi.fn(function (this: any) {
      const list = [...this.filteredEntries];
      if (this.sort === 'score') {
        return list.sort((a, b) => entities.listEntry[b as 1].score - entities.listEntry[a as 1].score);
      }
      return list.sort((a, b) =>
        entities.media[entities.listEntry[a as 1].media as 101].title.userPreferred.localeCompare(
          entities.media[entities.listEntry[b as 1].media as 101].title.userPreferred
        )
      );
    });
    const nativeFilteredEntries = function (this: any) {
      const q = String(this.filters?.title || '').trim().toLowerCase();
      return this.list.entries.filter((id: number) => {
        if (!q) return true;
        const m = entities.media[entities.listEntry[id as 1].media as 101];
        return m.title.userPreferred.toLowerCase().includes(q);
      });
    };
    ListSection.options = {
      computed: {
        filteredEntries: nativeFilteredEntries,
        listEntries: nativeListEntries
      }
    };

    const sectionVm: any = Object.create(ListSection.prototype);
    sectionVm.constructor = ListSection;
    sectionVm.$options = { _componentTag: 'list-section' };
    sectionVm.$children = [];
    sectionVm.$store = store;
    sectionVm.list = { name: 'Completed', entries: [1, 2, 3] };
    sectionVm.filters = { title: '' };
    sectionVm.sort = opts?.initialSort ?? 'title';
    Object.defineProperty(sectionVm, 'filteredEntries', {
      configurable: true,
      get() {
        return ListSection.options.computed.filteredEntries.call(sectionVm);
      }
    });
    const watcher = {
      getter: ListSection.options.computed.listEntries
    };
    sectionVm._computedWatchers = { listEntries: watcher };
    Object.defineProperty(sectionVm, 'listEntries', {
      configurable: true,
      get() {
        return watcher.getter.call(sectionVm);
      }
    });

    const rootVm: any = {
      sort: opts?.initialSort ?? 'title',
      $store: store,
      $children: [filtersVm, sectionVm],
      fetchListExtras
    };

    if (opts?.useXray) {
      Object.defineProperty(rootEl, 'wrappedJSObject', { value: { __vue__: rootVm } });
      Object.defineProperty(selectEl, 'wrappedJSObject', { value: { __vue__: selectVm } });
      (globalThis as any).exportFunction = vi.fn((fn: any) => fn);
    } else {
      (rootEl as any).__vue__ = rootVm;
      (selectEl as any).__vue__ = selectVm;
    }

    const rc: any = {
      url: new URL('https://anilist.co/user/MatiX221/animelist'),
      pathname: '/user/MatiX221/animelist',
      match: '/user/MatiX221/animelist'.match(/^\/(?:user\/([^/]+)\/)?(animelist|mangalist)(?:\/(?!compare(?:\/|$)).*)?$/i),
      signal: routeAc.signal,
      ready: (cb: () => void) => {
        cb();
        return () => {};
      },
      onBodyMutation: (cb: () => void) => {
        bodyListeners.push(cb);
        return () => {};
      },
      onCleanup: (fn: () => void) => {
        cleanups.push(fn);
      },
      getId: (n: string) => `ala-listSort-${n}`,
      listen: () => () => {},
      debounce: <T extends (...args: any[]) => void>(fn: T) => {
        const wrapped: any = (...args: any[]) => fn(...args);
        wrapped.cancel = () => {};
        wrapped.flush = () => {};
        return wrapped;
      },
      timeout: (fn: () => void) => {
        fn();
        return () => {};
      },
      addStyle: (css: string) => {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
        const remove = () => style.remove();
        cleanups.push(remove);
        return remove;
      }
    };

    const routes: Array<{ pattern: RegExp; handler: (rc: any) => void }> = [];
    const ctx = {
      signal: featureAc.signal,
      onRoute: (pattern: RegExp, handler: (rc: any) => void) => {
        routes.push({ pattern, handler });
        if (pattern.test(rc.pathname)) handler(rc);
      },
      log: { debug: vi.fn() }
    };

    return {
      ctx,
      routes,
      rc,
      rootVm,
      filtersVm,
      sectionVm,
      origSortOptions,
      setSelected,
      fetchListExtras,
      nativeListEntries,
      abortRouteOnly: () => {
        routeAc.abort();
        for (const fn of cleanups.splice(0)) fn();
      },
      disposeFeature: () => {
        featureAc.abort();
        routeAc.abort();
        for (const fn of cleanups.splice(0)) fn();
      }
    };
  }

  it.each([
    ['/user/Alice/animelist', true],
    ['/user/Alice/animelist/Completed', true],
    ['/user/Alice/MangaList/Plan%20to%20Read/', true],
    ['/animelist', true],
    ['/mangalist/', true],
    ['/user/Alice/animelist/compare', false],
    ['/user/Alice/mangalist/Compare/OtherUser', false]
  ])('matches route %s -> %s', (pathname, shouldMatch) => {
    const onRoute = vi.fn();
    const ac = new AbortController();
    setupListSort({ onRoute, signal: ac.signal });
    const matcher: RegExp = onRoute.mock.calls[0][0];
    expect(matcher.test(pathname)).toBe(shouldMatch);
  });

  it('extends sort dropdown, sorts reversed keys, triggers lazy extras once, and restores cleanly on disable', () => {
    const h = createVueListHarness({ initialSort: 'title', extrasLoaded: false });
    setupListSort(h.ctx);

    const labels = Object.keys(h.filtersVm.sortOptions);
    expect(labels).toEqual([
      'Title', 'Score', 'Progress', 'Last Updated', 'Last Added',
      'Start Date', 'Completed Date', 'Release Date', 'Weighted Score', 'Popularity'
    ]);
    expect(h.setSelected).toHaveBeenCalledTimes(1);

    expect(h.sectionVm.listEntries).toEqual([2, 1, 3]);
    expect(h.nativeListEntries).toHaveBeenCalledTimes(1);

    h.rootVm.sort = 'title:desc';
    h.sectionVm.sort = 'title:desc';
    expect(h.sectionVm.listEntries).toEqual([3, 1, 2]);

    h.rootVm.sort = 'score:asc';
    h.sectionVm.sort = 'score:asc';
    expect(h.sectionVm.listEntries).toEqual([2, 3, 1]);

    h.rootVm.sort = 'startedAt:date:asc';
    h.sectionVm.sort = 'startedAt:date:asc';
    expect(h.sectionVm.listEntries).toEqual([3, 2, 1]);
    expect(h.fetchListExtras).toHaveBeenCalledTimes(1);
    expect(h.sectionVm.listEntries).toEqual([3, 2, 1]);
    expect(h.fetchListExtras).toHaveBeenCalledTimes(1);

    h.disposeFeature();
    expect(h.rootVm.sort).toBe('startedAt:date');
    expect(h.filtersVm.sortOptions).toBe(h.origSortOptions);
    expect(h.setSelected).toHaveBeenCalledTimes(2);
  });

  it('keeps active custom sort when only the route scope tears down (e.g. category navigation)', () => {
    const h = createVueListHarness({ initialSort: 'title' });
    setupListSort(h.ctx);
    h.rootVm.sort = 'title:desc';
    h.sectionVm.sort = 'title:desc';

    h.abortRouteOnly();
    expect(h.rootVm.sort).toBe('title:desc');
    expect(h.filtersVm.sortOptions).toBe(h.origSortOptions);
  });

  it('works with Firefox Xray wrappedJSObject and exportFunction', () => {
    const h = createVueListHarness({ initialSort: 'title', useXray: true });
    setupListSort(h.ctx);
    expect((globalThis as any).exportFunction).toHaveBeenCalled();
    expect(Object.keys(h.filtersVm.sortOptions)).toHaveLength(10);
    h.sectionVm.sort = 'title:desc';
    expect(h.sectionVm.listEntries).toEqual([3, 1, 2]);
    h.disposeFeature();
  });

  it('flips the sort with the direction button and removes it on disable', () => {
    const h = createVueListHarness({ initialSort: 'title' });
    setupListSort(h.ctx);
    const button = document.querySelector<HTMLButtonElement>('.list-sort-direction')!;

    button.click();
    expect(h.rootVm.sort).toBe('title:desc');
    expect(h.filtersVm.sortOptions.Title).toBe('title:desc');
    expect(button.dataset.direction).toBe('desc');

    h.disposeFeature();
    expect(document.querySelector('.list-sort-direction')).toBeNull();
  });

  it('scopes .entry.row transitions away from padding-bottom while active and cleans up on disable', () => {
    const h = createVueListHarness({ initialSort: 'title' });
    setupListSort(h.ctx);

    const getRowFixStyles = () =>
      Array.from(document.querySelectorAll('style')).filter((s) =>
        (s.textContent || '').includes(
          '.medialist.list .entry.row,.medialist.compact .entry.row{transition-property:background-color,color,box-shadow,opacity}'
        )
      );
    expect(getRowFixStyles()).toHaveLength(1);

    h.disposeFeature();
    expect(getRowFixStyles()).toHaveLength(0);
  });

  it('composes cleanly with fuzzySearch filteredEntries hook on the same list-section', () => {
    const h = createVueListHarness({ initialSort: 'title' });
    setupListSort(h.ctx);

    const fuzzyCtx = {
      session: { peek: () => ({ username: 'MatiX221', userId: 1 }) },
      onRoute: (pattern: RegExp, handler: (rc: any) => void) => {
        if (pattern.test(h.rc.pathname)) handler(h.rc);
      }
    };
    setupUserListFuzzySearch(fuzzyCtx as any, { isEnabled: () => true });

    h.sectionVm.sort = 'score:asc';
    expect(h.sectionVm.listEntries).toEqual([2, 3, 1]);
    h.sectionVm.filters.title = 'frieren';
    expect(h.sectionVm.listEntries).toEqual([1]);
    h.disposeFeature();
  });
});