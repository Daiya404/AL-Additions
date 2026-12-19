import { unsafeWindow } from 'vite-plugin-monkey/dist/client';
import { defineModule } from '../../core/registry';
import type { CatalogHandle } from '../../types';
import { createFuzzySearchGqlInterceptor } from './gqlSearch';
import {
  buildPreparedStrings,
  createLazyCatalogIndex,
  extractMediaSearchStrings,
  extractPersonSearchStrings,
  matchesMediaFilters,
  type FuzzyMediaItem,
  type FuzzyPersonItem,
  type RankedHit
} from './matcher';
import { setupUserListFuzzySearch } from './userList';

export {
  normalizeSearchText,
  damerauLevenshtein,
  fuzzyScoreStrings,
  matchesMediaFilters,
  rankCandidates
} from './matcher';

export { createFuzzySearchGqlInterceptor } from './gqlSearch';
export { setupUserListFuzzySearch } from './userList';

defineModule({
  id: 'fuzzySearch',
  key: 'fuzzySearchEnabled',
  section: 'AniList Enhancements',
  layer: 'preload',
  requiresReload: false,
  title: 'Fuzzy Search',
  help: 'Enable typo-tolerant and prefix fuzzy search across AniList browse/quick search, user lists, and character/staff search.',
  options: [
    {
      key: 'fuzzySearchMedia',
      type: 'toggle',
      def: false,
      title: 'Anime & Manga Search',
      help: 'Show matching anime and manga in Browse and Quick Search when typos or partial titles return few or no results, while respecting active search filters.'
    },
    {
      key: 'fuzzySearchUserList',
      type: 'toggle',
      def: false,
      title: 'User Anime/Manga Lists',
      help: 'Find matching entries when filtering any user\'s anime or manga list, including typos and partial titles that AniList\'s built-in filter misses.'
    },
    {
      key: 'fuzzySearchPeople',
      type: 'toggle',
      def: false,
      title: 'Characters & Staff Search',
      help: 'Show matching characters and staff in Browse and Quick Search when typos or partial names return few or no results.'
    }
  ],
  debug: {
    label: 'Fuzzy Search',
    title: 'Fuzzy Search Debug',
    help: 'Log search query interception, candidate matching, and hydration calls.'
  },
  setup(ctx) {
    const mediaOn = Boolean(ctx.get<boolean>('fuzzySearchMedia'));
    const userListOn = Boolean(ctx.get<boolean>('fuzzySearchUserList'));
    const peopleOn = Boolean(ctx.get<boolean>('fuzzySearchPeople'));

    ctx.log.debug('fuzzySearch setup:', { mediaOn, userListOn, peopleOn });

    if (!mediaOn && !userListOn && !peopleOn) {
      ctx.log.debug('All fuzzySearch toggles are disabled; idle.');
      return;
    }

    // Keep initial IndexedDB/catalog hydration small enough to avoid blocking page startup.
    const MEDIA_SEED_TOP = 3000;
    const PEOPLE_SEED_TOP = 1500;

    const mediaToCandidate = (row: FuzzyMediaItem) => ({
      id: row.id,
      raw: row,
      strings: buildPreparedStrings(extractMediaSearchStrings(row)),
      weight: row.popularity ? Math.log10(Math.max(10, row.popularity)) * 0.035 : 0
    });

    const personToCandidate = (row: FuzzyPersonItem) => ({
      id: row.id,
      raw: row,
      strings: buildPreparedStrings(extractPersonSearchStrings(row)),
      weight: row.favourites ? Math.log10(Math.max(10, row.favourites)) * 0.035 : 0
    });

    let animeHandle: CatalogHandle<any> | null = null;
    let mangaHandle: CatalogHandle<any> | null = null;
    let animeIndex: ReturnType<typeof createLazyCatalogIndex<FuzzyMediaItem>> | null = null;
    let mangaIndex: ReturnType<typeof createLazyCatalogIndex<FuzzyMediaItem>> | null = null;
    const synonymMapAnime = new Map<number, readonly string[]>();
    const synonymMapManga = new Map<number, readonly string[]>();

    if (mediaOn) {
      animeHandle = ctx.catalog.subscribe(
        'Media:ANIME',
        {
          title: true,
          synonyms: true,
          genres: true,
          tags: { name: true, rank: true },
          format: true,
          status: true,
          countryOfOrigin: true,
          source: true,
          externalLinks: { site: true, type: true },
          popularity: true,
          isAdult: true,
          episodes: true,
          seasonYear: true,
          season: true,
          startDate: { year: true, month: true, day: true }
        },
        { seedTop: MEDIA_SEED_TOP }
      );
      mangaHandle = ctx.catalog.subscribe(
        'Media:MANGA',
        {
          title: true,
          synonyms: true,
          genres: true,
          tags: { name: true, rank: true },
          format: true,
          status: true,
          countryOfOrigin: true,
          source: true,
          externalLinks: { site: true, type: true },
          popularity: true,
          isAdult: true,
          chapters: true,
          volumes: true,
          startDate: { year: true, month: true, day: true }
        },
        { seedTop: MEDIA_SEED_TOP }
      );
      animeIndex = createLazyCatalogIndex(animeHandle as CatalogHandle<FuzzyMediaItem>, mediaToCandidate);
      mangaIndex = createLazyCatalogIndex(mangaHandle as CatalogHandle<FuzzyMediaItem>, mediaToCandidate);
      animeHandle.onUpdate(() => {
        void animeHandle?.getStats().then((s) => {
          if (s.count <= 50 || s.count % 500 === 0) {
            ctx.log.debug('Catalog updated Media:ANIME count:', s.count);
          }
        });
      });
      mangaHandle.onUpdate(() => {
        void mangaHandle?.getStats().then((s) => {
          if (s.count <= 50 || s.count % 500 === 0) {
            ctx.log.debug('Catalog updated Media:MANGA count:', s.count);
          }
        });
      });
    }

    let charIndex: ReturnType<typeof createLazyCatalogIndex<FuzzyPersonItem>> | null = null;
    let staffIndex: ReturnType<typeof createLazyCatalogIndex<FuzzyPersonItem>> | null = null;

    if (peopleOn) {
      const charHandle = ctx.catalog.subscribe(
        'Character',
        {
          name: {
            full: true,
            native: true,
            alternative: true,
            userPreferred: true
          },
          favourites: true,
          image: { medium: true },
          gender: true
        },
        { seedTop: PEOPLE_SEED_TOP }
      );
      const staffHandle = ctx.catalog.subscribe(
        'Staff',
        {
          name: {
            full: true,
            native: true,
            alternative: true,
            userPreferred: true
          },
          favourites: true,
          image: { medium: true },
          primaryOccupations: true,
          languageV2: true
        },
        { seedTop: PEOPLE_SEED_TOP }
      );
      charIndex = createLazyCatalogIndex(charHandle as CatalogHandle<FuzzyPersonItem>, personToCandidate);
      staffIndex = createLazyCatalogIndex(staffHandle as CatalogHandle<FuzzyPersonItem>, personToCandidate);
      charHandle.onUpdate(() => {
        void charHandle.getStats().then((s) => {
          if (s.count <= 50 || s.count % 500 === 0) {
            ctx.log.debug('Catalog updated Character count:', s.count);
          }
        });
      });
      staffHandle.onUpdate(() => {
        void staffHandle.getStats().then((s) => {
          if (s.count <= 50 || s.count % 500 === 0) {
            ctx.log.debug('Catalog updated Staff count:', s.count);
          }
        });
      });
    }

    if (mediaOn || peopleOn) {
      // Pre-warm lazy catalog indexes as soon as a search query begins so candidates
      // are ready in RAM by the time the response arrives for interception.
      ctx.hooks.onGqlFetch((ev) => {
        if (ev.phase !== 'request' || typeof ev.variables?.search !== 'string') return;
        const term = ev.variables.search.trim();
        if (term.length < 2) return;
        if (mediaOn) {
          void animeIndex?.getEntries(ctx.signal).catch(() => []);
          void mangaIndex?.getEntries(ctx.signal).catch(() => []);
        }
        if (peopleOn) {
          void charIndex?.getEntries(ctx.signal).catch(() => []);
          void staffIndex?.getEntries(ctx.signal).catch(() => []);
        }
      });

      // Bypass `ctx.api`'s serialized queue for interactive search hydration/probes unless
      // AniList is in a 429 cooldown window; `__alfl: 'internal'` keeps FastLoad from
      // learning these synthetic queries as user route templates.
      const fastSearchQuery = async <T = any>(
        query: string,
        variables: Record<string, any>,
        signal?: AbortSignal
      ): Promise<T> => {
        if (ctx.api.resumeAt() > Date.now()) {
          return ctx.api.query<T>(query, variables, { signal });
        }
        const win = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window) as any;
        const fetchFn = (typeof win.fetch === 'function' ? win.fetch : fetch).bind(win);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        };
        const csrf = typeof win.al_token === 'string' && win.al_token ? win.al_token : '';
        if (csrf) headers['X-CSRF-TOKEN'] = csrf;
        const endpoint = `${win.location?.origin || 'https://anilist.co'}/graphql`;
        const res = await fetchFn(endpoint, {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ query, variables }),
          signal,
          __alfl: 'internal'
        } as RequestInit);
        if (!res.ok) {
          if (res.status === 429) {
            return ctx.api.query<T>(query, variables, { signal });
          }
          throw new Error(`HTTP ${res.status}`);
        }
        const json = await res.json();
        if (json?.errors?.length) {
          throw new Error(json.errors[0]?.message || 'GraphQL error');
        }
        return json.data as T;
      };

      ctx.hooks.interceptGql(
        createFuzzySearchGqlInterceptor({
          isMediaEnabled: () => mediaOn,
          isPeopleEnabled: () => peopleOn,
          api: ctx.api,
          fastQuery: fastSearchQuery,
          onLogDebug: (...args) => ctx.log.debug(...args),
          indexes: {
            async searchMedia(type, query, vars, limit, signal): Promise<RankedHit<FuzzyMediaItem>[]> {
              const idx = type === 'ANIME' ? animeIndex : mangaIndex;
              if (!idx) return [];
              const hits = await idx.search(query, {
                limit,
                signal,
                minScore: 0.68,
                maxDrop: 0.1,
                maxDropMinStrong: 6,
                weakHitLimit: (len) => (len <= 4 ? 12 : len <= 6 ? 16 : 20),
                filter: (row) => matchesMediaFilters(row, vars)
              });
              ctx.log.debug(`Catalog media fuzzy hits (${type}, "${query}"):`, hits.length);
              return hits;
            },
            async searchPeople(kind, query, limit, signal): Promise<RankedHit<FuzzyPersonItem>[]> {
              const idx = kind === 'CHARACTER' ? charIndex : staffIndex;
              if (!idx) return [];
              const hits = await idx.search(query, {
                limit,
                signal,
                minScore: 0.68,
                maxDrop: 0.1,
                maxDropMinStrong: 6,
                weakHitLimit: (len) => (len <= 4 ? 12 : len <= 6 ? 16 : 20)
              });
              ctx.log.debug(`Catalog people fuzzy hits (${kind}, "${query}"):`, hits.length);
              return hits;
            }
          }
        })
      );
    }

    if (userListOn) {
      // Populate a fallback synonym map when media catalogs are active so user-list
      // searches can match alternative titles not returned by `getMediaList`.
      let synonymsLoaded = false;
      const warmSynonyms = async () => {
        if (synonymsLoaded) return;
        synonymsLoaded = true;
        if (animeIndex) {
          const entries = await animeIndex.getEntries(ctx.signal).catch(() => []);
          for (const e of entries) {
            if (Array.isArray(e.raw.synonyms) && e.raw.synonyms.length) {
              synonymMapAnime.set(e.id, e.raw.synonyms);
            }
          }
        }
        if (mangaIndex) {
          const entries = await mangaIndex.getEntries(ctx.signal).catch(() => []);
          for (const e of entries) {
            if (Array.isArray(e.raw.synonyms) && e.raw.synonyms.length) {
              synonymMapManga.set(e.id, e.raw.synonyms);
            }
          }
        }
      };

      setupUserListFuzzySearch(ctx, {
        isEnabled: () => Boolean(ctx.get<boolean>('fuzzySearchUserList')),
        debugLog: (...args) => ctx.log.debug(...args),
        getExtraSynonyms: (type, mediaId) => {
          void warmSynonyms();
          return type === 'ANIME' ? synonymMapAnime.get(mediaId) : synonymMapManga.get(mediaId);
        }
      });
    }
  }
});
