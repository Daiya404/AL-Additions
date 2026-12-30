import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  normalizeSearchText,
  damerauLevenshtein,
  fuzzyScoreStrings,
  matchesMediaFilters,
  rankCandidates,
  buildPreparedStrings,
  extractMediaSearchStrings,
  extractPersonSearchStrings,
  type FuzzyMediaItem,
  type FuzzyPersonItem
} from '../src/modules/fuzzySearch/matcher';
import { createFuzzySearchGqlInterceptor } from '../src/modules/fuzzySearch/gqlSearch';
import { setupUserListFuzzySearch } from '../src/modules/fuzzySearch/userList';
import { extractRpcPayloadData, isSearchCandidateRpc, patchRpcResultWithGqlData } from '../src/utils/rpcPayload';
import { ROWS } from '../src/settings/settings';
import { createFuzzyMediaMatcherService } from '../src/modules/fuzzySearch';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  history.replaceState({}, '', '/');
});

describe('fuzzySearch: Settings Defaults', () => {
  it('registers fuzzySearch module and only the 3 search switches OFF by default', () => {
    expect(ROWS.fuzzySearchEnabled).toMatchObject({ type: 'toggle', def: false });
    expect(ROWS.fuzzySearchMedia).toMatchObject({ type: 'toggle', def: false });
    expect(ROWS.fuzzySearchUserList).toMatchObject({ type: 'toggle', def: false });
    expect(ROWS.fuzzySearchPeople).toMatchObject({ type: 'toggle', def: false });
    expect(ROWS.fuzzySearchMediaSeed).toBeUndefined();
    expect(ROWS.fuzzySearchPeopleSeed).toBeUndefined();
  });
});

describe('fuzzySearch: Matcher & Media Filters', () => {
  it('matches prefixes, adjacent transpositions, dropped letters, and accents', () => {
    expect(normalizeSearchText('Sōsō no Frieren!')).toBe('soso no frieren');
    expect(damerauLevenshtein('freiren', 'frieren', 2)).toBe(1);
    expect(damerauLevenshtein('atatck', 'attack', 2)).toBe(1);

    expect(fuzzyScoreStrings('attac', ['Attack on Titan', 'Shingeki no Kyojin'])).toBeGreaterThanOrEqual(0.9);
    expect(fuzzyScoreStrings('Freiren', ['Sousou no Frieren', "Frieren: Beyond Journey's End"])).toBeGreaterThan(0.75);
    expect(fuzzyScoreStrings('atatck', ['Attack on Titan'])).toBeGreaterThan(0.75);
    expect(fuzzyScoreStrings('Konosba', ['Kono Subarashii Sekai ni Shukufuku wo!'])).toBeGreaterThan(0.7);
    expect(fuzzyScoreStrings('Shingki', ['Shingeki no Kyojin'])).toBeGreaterThan(0.75);
    expect(fuzzyScoreStrings('Leluch', ['Lelouch Lamperouge'])).toBeGreaterThan(0.75);
    expect(fuzzyScoreStrings('Sawno', ['Hiroyuki Sawano'])).toBeGreaterThan(0.7);
    expect(fuzzyScoreStrings('frei', ['Sousou no Frieren', "Frieren: Beyond Journey's End"])).toBeGreaterThanOrEqual(0.68);
    expect(fuzzyScoreStrings('freir', ['Sousou no Frieren', "Frieren: Beyond Journey's End"])).toBeGreaterThanOrEqual(0.72);
    expect(fuzzyScoreStrings('freire', ['Sousou no Frieren', "Frieren: Beyond Journey's End"])).toBeGreaterThanOrEqual(0.75);
    expect(fuzzyScoreStrings('concp', ['Concrete Revolutio'])).toBeGreaterThanOrEqual(0.69);
    expect(fuzzyScoreStrings('frei', ['Oreimo'])).toBe(0);
    expect(fuzzyScoreStrings('frei', ['Ga-Rei-Zero'])).toBe(0);
    expect(fuzzyScoreStrings('frei', ['That Time I Got Reincarnated as a Slime'])).toBe(0);
    expect(fuzzyScoreStrings('frei', ['Fruits Basket (2019)', 'The Fruit of Grisaia'])).toBe(0);
    expect(fuzzyScoreStrings('frei', ['Clean Freak! Aoyama kun'])).toBe(0);
    expect(
      fuzzyScoreStrings('frei', [
        'Otome Game no Hametsu Flag shika Nai Akuyaku Reijou ni Tensei shiteshimatta…',
        'My Next Life as a Villainess: All Routes Lead to Doom!',
        'I Reincarnated into an Otome Game as a Villainess With Only Destruction Flags..',
        'Hamefura',
        'Bakarina'
      ])
    ).toBe(0);
    expect(
      fuzzyScoreStrings('frei', [
        'Reincarnation no Kaben',
        'Petals of Reincarnation'
      ])
    ).toBe(0);
    expect(fuzzyScoreStrings('frei', ['Flag Reijou', 'Fire Reincarnated'])).toBe(0);
    expect(fuzzyScoreStrings('freire', ['Fire Force'])).toBeLessThan(0.68);
    expect(fuzzyScoreStrings('freire', ['Let This Grieving Soul Retire'])).toBeLessThan(0.68);
    expect(fuzzyScoreStrings('completelyunrelatedxyz', ['Attack on Titan'])).toBe(0);
  });

  it('supports word-initial acronyms, boundary jumps, CJK substrings, prefix tie-breaking, and anti-inflation guards', () => {
    expect(fuzzyScoreStrings('sg', ['Steins;Gate'])).toBeGreaterThanOrEqual(0.89);
    expect(fuzzyScoreStrings('aot', ['Attack on Titan'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('aot', ['Naruto'])).toBe(0);
    expect(fuzzyScoreStrings('snk', ['Shingeki no Kyojin'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('fmp', ['Full Metal Panic!'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('ngnl', ['No Game No Life'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('fmab', ['Fullmetal Alchemist: Brotherhood', 'FMAB'])).toBe(1);
    expect(fuzzyScoreStrings('fab', ['Fullmetal Alchemist: Brotherhood'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('fma', ['Full Metal Alchemist'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('ubw', ['Fate/stay night: Unlimited Blade Works'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('ks', ['KonoSuba'])).toBeGreaterThanOrEqual(0.88);

    expect(fuzzyScoreStrings('stgate', ['Steins;Gate'])).toBeGreaterThanOrEqual(0.85);
    expect(fuzzyScoreStrings('steinsg', ['Steins;Gate'])).toBeGreaterThanOrEqual(0.88);
    expect(fuzzyScoreStrings('rezero', ['Re:Zero kara Hajimeru Isekai Seikatsu'])).toBeGreaterThanOrEqual(0.85);
    expect(fuzzyScoreStrings('Stiens Gate', ['Steins;Gate'])).toBeGreaterThanOrEqual(0.8);
    expect(fuzzyScoreStrings('stiensgate', ['Steins;Gate'])).toBeGreaterThanOrEqual(0.75);
    expect(fuzzyScoreStrings('agte', ['Steins;Gate'])).toBeGreaterThanOrEqual(0.68);
    expect(fuzzyScoreStrings('atck', ['Attack on Titan'])).toBe(0);
    expect(fuzzyScoreStrings('nrto', ['Naruto'])).toBe(0);
    expect(fuzzyScoreStrings('bawno', ['Hiroyuki Sawano'])).toBe(0);
    expect(fuzzyScoreStrings('巨人', ['進撃の巨人'])).toBeGreaterThanOrEqual(0.85);

    expect(fuzzyScoreStrings('e of', ['life of'])).toBe(0);
    expect(fuzzyScoreStrings('e of', ['one piece of life of'])).toBe(0);
    expect(fuzzyScoreStrings('e of', ['life of e of'])).toBeGreaterThanOrEqual(0.88);

    expect(fuzzyScoreStrings('rank', ['Frank'])).toBe(0);
    expect(fuzzyScoreStrings('ever', ['Forever'])).toBe(0);
    expect(fuzzyScoreStrings('kill', ['Skill'])).toBe(0);
    const metalMid = fuzzyScoreStrings('metal', ['Fullmetal Alchemist']);
    expect(metalMid).toBeGreaterThanOrEqual(0.68);
    expect(metalMid).toBeLessThanOrEqual(0.74);
    expect(fuzzyScoreStrings('girlfriend', ['The 100 Girlfriends Who Really Love You'])).toBeGreaterThanOrEqual(0.89);

    const baseScore = fuzzyScoreStrings('steins', ['Steins;Gate']);
    const sequelScore = fuzzyScoreStrings('steins', ['Steins;Gate 0']);
    const movieScore = fuzzyScoreStrings('steins', ['Steins;Gate: Fuka Ryouiki no Déjà vu']);
    expect(baseScore).toBeGreaterThan(sequelScore);
    expect(sequelScore).toBeGreaterThan(movieScore);

    expect(fuzzyScoreStrings('gate gate', ['Steins;Gate'])).toBeLessThan(0.68);
    expect(fuzzyScoreStrings('t t', ['Attack on Titan'])).toBe(0);
  });

  it('enforces maxDrop using topTextScore (independent of weights) and noise-budget limits', () => {
    const scored = [
      { id: 1, raw: 'Frieren', strings: buildPreparedStrings(['Sousou no Frieren']), weight: 0.02 },
      { id: 2, raw: 'Friends', strings: buildPreparedStrings(['One Week Friends']), weight: 0.01 }
    ];
    const weightedHits = rankCandidates('frei', scored, { minScore: 0.68, maxDrop: 0.1 });
    expect(weightedHits[0].raw).toBe('Frieren');

    const bandCands = [
      { id: 1, raw: 'Hit76', strings: buildPreparedStrings(['concrez']), weight: 0 },
      { id: 2, raw: 'Hit70', strings: buildPreparedStrings(['zzconcretzz']), weight: 0.01 },
      { id: 3, raw: 'Hit64', strings: buildPreparedStrings(['concrxx']), weight: 0.15 }
    ];
    const bandHits = rankCandidates('concret', bandCands, { minScore: 0.54, maxDrop: 0.1 });
    expect(bandHits.map((h) => h.id)).toEqual([1, 2]);
    expect(bandHits[0].textScore).toBeCloseTo(0.793, 2);
    expect(bandHits[1].textScore).toBeGreaterThanOrEqual(0.69);
    expect(bandHits[1].textScore).toBeLessThan(0.74);

    const adversarialCorpus = [
      { id: 154587, title: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End", weight: 0.018 },
      { id: 21273, title: 'Isshuukan Friends.', english: 'One Week Friends', weight: 0.012 },
      { id: 139630, title: 'Tomodachi Game', synonyms: ['Friends Game'], weight: 0.014 },
      { id: 108553, title: 'Otome Game no Hametsu Flag shika Nai Akuyaku Reijou ni Tensei shiteshimatta…', english: 'My Next Life as a Villainess: All Routes Lead to Doom!', weight: 0.015 },
      { id: 100100, title: 'Reincarnation no Kaben', english: 'Petals of Reincarnation', weight: 0.01 },
      { id: 101280, title: 'Tensei Shitara Slime Datta Ken', english: 'That Time I Got Reincarnated as a Slime', weight: 0.018 },
      { id: 8769, title: 'Ore no Imouto ga Konnani Kawaii Wake ga Nai', english: 'Oreimo', weight: 0.015 },
      { id: 4725, title: 'Ga-Rei-Zero', weight: 0.012 },
      { id: 105333, title: 'Fruits Basket (2019)', weight: 0.015 },
      { id: 97888, title: 'Keppeki Danshi! Aoyama-kun', english: 'Clean Freak! Aoyama kun', weight: 0.01 },
      { id: 16498, title: 'Shingeki no Kyojin', english: 'Attack on Titan', weight: 0.02 },
      { id: 20958, title: 'Shingeki no Kyojin Season 2', english: 'Attack on Titan Season 2', weight: 0.018 },
      { id: 99999, title: 'Attack on Titan: Chronicle', weight: 0.01 }
    ];

    const userCorpusCands = adversarialCorpus.map((x) => ({
      id: x.id,
      raw: x,
      strings: buildPreparedStrings([x.title, x.english, ...(x.synonyms ?? [])]),
      weight: 0
    }));
    const globalCorpusCands = adversarialCorpus.map((x) => ({
      id: x.id,
      raw: x,
      strings: buildPreparedStrings([x.title, x.english, ...(x.synonyms ?? [])]),
      weight: x.weight
    }));

    const userFreiHits = rankCandidates('frei', userCorpusCands, { limit: 150, minScore: 0.68, maxDrop: 0.1 });
    expect(userFreiHits.length).toBeLessThanOrEqual(3);
    expect(userFreiHits.slice(0, 3).some((h) => h.id === 154587)).toBe(true);

    const userAtackHits = rankCandidates('atack', userCorpusCands, { limit: 150, minScore: 0.68, maxDrop: 0.1 });
    expect(userAtackHits.length).toBeLessThanOrEqual(3);
    expect(userAtackHits[0].id).toBe(16498);

    const globalFreiHits = rankCandidates('frei', globalCorpusCands, {
      limit: 30,
      minScore: 0.68,
      maxDrop: 0.1,
      maxDropMinStrong: 6,
      weakHitLimit: (len) => (len <= 4 ? 5 : len <= 6 ? 8 : 12)
    });
    expect(globalFreiHits.length).toBeLessThanOrEqual(5);
    expect(globalFreiHits.slice(0, 3).some((h) => h.id === 154587)).toBe(true);

    const withObscureLiteral = [
      { id: 999901, raw: { id: 999901, title: 'Freiheit' }, strings: buildPreparedStrings(['Freiheit']), weight: 0.004 },
      ...globalCorpusCands
    ];
    const withObscureHits = rankCandidates('frei', withObscureLiteral, {
      limit: 30,
      minScore: 0.68,
      maxDrop: 0.1,
      maxDropMinStrong: 6,
      weakHitLimit: (len) => (len <= 4 ? 12 : len <= 6 ? 16 : 20)
    });
    expect(withObscureHits.some((h) => h.id === 154587)).toBe(true);
    expect(withObscureHits[0].id).toBe(999901);
  });

  it('filters Media records using active AniList GraphQL filter variables', () => {
    const frieren: FuzzyMediaItem = {
      id: 154587,
      title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End" },
      genres: ['Adventure', 'Drama', 'Fantasy'],
      tags: [{ name: 'Magic', rank: 94 }, { name: 'Travel', rank: 88 }],
      format: 'TV',
      status: 'FINISHED',
      countryOfOrigin: 'JP',
      source: 'MANGA',
      season: 'FALL',
      seasonYear: 2023,
      externalLinks: [{ site: 'Crunchyroll', type: 'STREAMING' }],
      isAdult: false,
      popularity: 400000
    };

    expect(
      matchesMediaFilters(frieren, {
        genre_in: ['Fantasy'],
        tag_in: ['Magic'],
        minimumTagRank: 80,
        year: '2023%',
        season: 'FALL',
        format_in: ['TV'],
        status: 'FINISHED',
        countryOfOrigin: 'JP',
        source: 'MANGA',
        licensedBy_in: ['Crunchyroll'],
        isAdult: false
      })
    ).toBe(true);

    expect(matchesMediaFilters(frieren, { genre_in: ['Mecha'] })).toBe(false);
    expect(matchesMediaFilters(frieren, { tag_in: ['Magic'], minimumTagRank: 98 })).toBe(false);
    expect(matchesMediaFilters(frieren, { year: '2024%' })).toBe(false);
    expect(matchesMediaFilters(frieren, { genre_not_in: ['Drama'] })).toBe(false);
    expect(matchesMediaFilters(frieren, { isAdult: true })).toBe(false);
  });
});

describe('fuzzySearch: GraphQL Interceptor (Media, People & Multi-root Quick Search)', () => {
  const sampleMedia: FuzzyMediaItem[] = [
    {
      id: 154587,
      title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End", userPreferred: 'Sousou no Frieren' },
      genres: ['Adventure', 'Fantasy'],
      format: 'TV',
      seasonYear: 2023,
      popularity: 400000
    },
    {
      id: 16498,
      title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan', userPreferred: 'Shingeki no Kyojin' },
      genres: ['Action', 'Drama'],
      format: 'TV',
      seasonYear: 2013,
      popularity: 700000
    }
  ];

  const samplePeople: FuzzyPersonItem[] = [
    {
      id: 417,
      name: { full: 'Lelouch Lamperouge', userPreferred: 'Lelouch Lamperouge' },
      favourites: 160000
    }
  ];

  function makeIndexes() {
    const mediaCands = sampleMedia.map((raw) => ({
      id: raw.id,
      raw,
      strings: buildPreparedStrings(extractMediaSearchStrings(raw)),
      weight: 0.05
    }));
    const peopleCands = samplePeople.map((raw) => ({
      id: raw.id,
      raw,
      strings: buildPreparedStrings(extractPersonSearchStrings(raw)),
      weight: 0.05
    }));

    return {
      searchMedia: vi.fn(async (_t: 'ANIME' | 'MANGA', q: string, vars: Record<string, any>, limit: number) =>
        rankCandidates(q, mediaCands, { limit, filter: (row) => matchesMediaFilters(row, vars) })
      ),
      searchPeople: vi.fn(async (kind: 'CHARACTER' | 'STAFF', q: string, limit: number) =>
        kind === 'CHARACTER' ? rankCandidates(q, peopleCands, { limit }) : []
      )
    };
  }

  it('augments empty /search/anime queries with id_in hydration preserving selection fields and filters while setting hasNextPage = false', async () => {
    const indexes = makeIndexes();
    const apiQuery = vi.fn(async () => ({
      __alaFuzzy_0: {
        items: [
          {
            id: 154587,
            title: { userPreferred: 'Sousou no Frieren' },
            coverImage: { large: 'https://s4.anilist.co/frieren.jpg' }
          }
        ]
      }
    }));

    const intercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes,
      api: { query: apiQuery as any }
    });

    const res = await intercept({
      url: 'https://graphql.anilist.co',
      query: `
        query ($page: Int = 1, $type: MediaType, $search: String, $genre_in: [String]) {
          Page(page: $page, perPage: 20) {
            pageInfo { total hasNextPage }
            media(type: $type, search: $search, genre_in: $genre_in, sort: SEARCH_MATCH) {
              id
              title { userPreferred }
              coverImage { large }
            }
          }
        }
      `,
      variables: { page: 1, type: 'ANIME', search: 'Freiren', genre_in: ['Fantasy'] },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 0, hasNextPage: true }, media: [] } }
    });

    expect(apiQuery).toHaveBeenCalledTimes(1);
    const [hydrateQ, hydrateVars] = apiQuery.mock.calls[0] as unknown as [string, Record<string, any>];
    expect(hydrateQ).toContain('id_in: $__alaFuzzyIds_0');
    expect(hydrateQ).toContain('genre_in: $genre_in');
    expect(hydrateQ).not.toContain('$search');
    expect(hydrateVars.__alaFuzzyIds_0).toEqual([154587]);
    expect(hydrateVars.genre_in).toEqual(['Fantasy']);

    expect(res?.data.Page.media).toHaveLength(1);
    expect(res?.data.Page.media[0].id).toBe(154587);
    expect(res?.data.Page.pageInfo.hasNextPage).toBe(false);
  });

  it('handles multi-root Quick Search aliases independently without re-entering on page > 1 or id_in', async () => {
    const indexes = makeIndexes();
    const apiQuery = vi.fn(async () => ({
      __alaFuzzy_0: {
        items: [{ id: 16498, title: { userPreferred: 'Attack on Titan' } }]
      },
      __alaFuzzy_1: {
        items: [{ id: 417, name: { userPreferred: 'Lelouch Lamperouge' } }]
      }
    }));

    const intercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => true,
      indexes,
      api: { query: apiQuery as any }
    });

    const quickQuery = `
      query ($search: String) {
        anime: Page(perPage: 8) {
          results: media(type: ANIME, search: $search) {
            id
            title { userPreferred }
          }
        }
        characters: Page(perPage: 8) {
          results: characters(search: $search) {
            id
            name { userPreferred }
          }
        }
      }
    `;

    const patched = await intercept({
      url: 'https://graphql.anilist.co',
      query: quickQuery,
      variables: { search: 'attac' },
      status: 200,
      ok: true,
      data: {
        anime: { results: [] },
        characters: { results: [] }
      }
    });

    expect(apiQuery).toHaveBeenCalledTimes(1);
    expect(patched?.data.anime.results[0].id).toBe(16498);

    const page2 = await intercept({
      url: 'https://graphql.anilist.co',
      query: quickQuery,
      variables: { search: 'attac', page: 2 },
      status: 200,
      ok: true,
      data: { anime: { results: [] }, characters: { results: [] } }
    });
    expect(page2).toBeUndefined();

    const idLookup = await intercept({
      url: 'https://graphql.anilist.co',
      query: quickQuery,
      variables: { search: 'attac', id_in: [16498] },
      status: 200,
      ok: true,
      data: { anime: { results: [] }, characters: { results: [] } }
    });
    expect(idLookup).toBeUndefined();
    expect(apiQuery).toHaveBeenCalledTimes(1);
  });

  it('falls back to intact-word API probe on multi-word typos when local catalog misses, and logs debug traces', async () => {
    const emptyIndexes = {
      searchMedia: vi.fn(async () => []),
      searchPeople: vi.fn(async () => [])
    };
    const debugLogs: any[] = [];
    const apiQuery = vi.fn(async (q: string, vars: any) => {
      if (q.includes('__alaProbeSearch')) {
        expect(vars.__alaProbeSearch).toBe('attack');
        return {
          Page: {
            items: [
              { id: 16498, popularity: 700000, title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan', userPreferred: 'Attack on Titan' } }
            ]
          }
        };
      }
      return {
        __alaFuzzy_0: {
          items: [{ id: 16498, title: { userPreferred: 'Attack on Titan' } }]
        }
      };
    });

    const intercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes: emptyIndexes,
      api: { query: apiQuery as any },
      onLogDebug: (...args) => debugLogs.push(args)
    });

    const res = await intercept({
      url: '/graphql',
      query: `query ($page: Int, $type: MediaType, $search: String) {
        Page(page: $page, perPage: 20) {
          pageInfo { total hasNextPage }
          media(type: $type, search: $search) {
            id
            title { userPreferred }
          }
        }
      }`,
      variables: { page: 1, type: 'ANIME', search: 'Attack on Ttan' },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 0, hasNextPage: false }, media: [] } }
    });

    expect(apiQuery).toHaveBeenCalledTimes(2);
    expect(res?.data.Page.media).toHaveLength(1);
    expect(res?.data.Page.media[0].id).toBe(16498);
    expect(debugLogs.length).toBeGreaterThan(0);
  });

  it('intercepts AniList production /search/anime & quickSearch RPC payloads with optional id:$id and nested studios', async () => {
    const prodSearchQuery = `query($page:Int = 1 $id:Int $type:MediaType $isAdult:Boolean $search:String $genres:[String]$sort:[MediaSort]=[POPULARITY_DESC,SCORE_DESC]){Page(page:$page,perPage:20){pageInfo{total perPage currentPage lastPage hasNextPage}media(id:$id type:$type search:$search genre_in:$genres sort:$sort isAdult:$isAdult){id title{userPreferred}mediaListEntry{id status}studios(isMain:true){edges{isMain node{id name}}}}}}`;
    const vars = { page: undefined, type: 'ANIME', search: 'attac', isAdult: false };
    expect(isSearchCandidateRpc(prodSearchQuery, vars)).toBe(true);

    const rawRpcResult = {
      entities: {
        page: {
          'ANIME-{"search":"attac"}': {
            pageInfo: { total: 0, perPage: 20, currentPage: 1, lastPage: 1, hasNextPage: false },
            pageData: []
          }
        }
      },
      result: 'ANIME-{"search":"attac"}'
    };

    const extracted = extractRpcPayloadData(rawRpcResult, prodSearchQuery);
    expect(extracted.entityBucket).toBe('media');
    expect(extracted.listKey).toBe('media');
    expect(extracted.gqlData?.Page?.media).toEqual([]);

    const indexes = makeIndexes();
    const apiQuery = vi.fn(async (q: string) => {
      expect(q).toContain('$type: MediaType');
      expect(q).toContain('$genres: [String]');
      return {
        __alaFuzzy_0: {
          items: [
            {
              id: 16498,
              title: { userPreferred: 'Attack on Titan' },
              mediaListEntry: { id: 901, status: 'COMPLETED' },
              studios: { edges: [{ isMain: true, node: { id: 858, name: 'Wit Studio' } }] }
            }
          ]
        }
      };
    });

    const intercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => true,
      indexes,
      api: { query: apiQuery as any }
    });

    const patched = await intercept({
      url: '/graphql',
      query: prodSearchQuery,
      variables: vars,
      status: 200,
      ok: true,
      data: extracted.gqlData
    });

    expect(patched?.data?.Page?.media).toHaveLength(1);
    const rpcPatched = patchRpcResultWithGqlData(rawRpcResult, patched!.data, extracted);
    expect(rpcPatched.entities.page['ANIME-{"search":"attac"}'].pageData).toEqual([16498]);
    expect(rpcPatched.entities.media['16498'].studios.edges[0].node).toBe(858);
    expect(rpcPatched.entities.studio['858'].name).toBe('Wit Studio');
    expect(rpcPatched.entities.media['16498'].mediaListEntry).toBe(901);
    expect(rpcPatched.entities.listEntry['901'].status).toBe('COMPLETED');

    const qsRaw = {
      entities: {
        page: {
          quickSearch: {
            anime: { pageInfo: { total: 0 }, results: [] },
            manga: { pageInfo: { total: 0 }, results: [] },
            characters: { pageInfo: { total: 0 }, results: [] }
          }
        }
      },
      result: 'quickSearch'
    };
    const qsExtracted = extractRpcPayloadData(qsRaw, 'query($search:String){anime:Page{results:media(type:ANIME,search:$search){id}}}');
    expect(qsExtracted.isQuickSearch).toBe(true);
    expect(qsExtracted.gqlData.anime.results).toEqual([]);
    const qsPatched = patchRpcResultWithGqlData(
      qsRaw,
      { anime: { pageInfo: { total: 1 }, results: [{ id: 16498, title: { userPreferred: 'Attack on Titan' } }] } },
      qsExtracted
    );
    expect(qsPatched.entities.page.quickSearch.anime.results).toEqual([16498]);
    expect(qsPatched.entities.media['16498'].title.userPreferred).toBe('Attack on Titan');
  });

  it('augments partial queries like "atta" even when AniList returns 7 obscure shows and uses card cache on subsequent keystrokes', async () => {
    const indexes = makeIndexes();
    const apiQuery = vi.fn(async () => ({
      __alaFuzzy_0: {
        items: [{ id: 16498, popularity: 700000, title: { userPreferred: 'Attack on Titan' } }]
      }
    }));

    const intercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes,
      api: { query: apiQuery as any }
    });

    const obscureAtta = Array.from({ length: 7 }, (_, i) => ({
      id: 9000 + i,
      popularity: 120 + i,
      title: { userPreferred: `Honto ni Atta! Obscure ${i}` }
    }));

    const query = `query ($page: Int, $type: MediaType, $search: String) {
      Page(page: $page, perPage: 20) {
        pageInfo { total hasNextPage }
        media(type: $type, search: $search) {
          id
          popularity
          title { userPreferred }
        }
      }
    }`;

    const res1 = await intercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'ANIME', search: 'atta' },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 7, hasNextPage: false }, media: obscureAtta } }
    });

    expect(apiQuery).toHaveBeenCalledTimes(1);
    expect(res1?.data.Page.media[0].id).toBe(16498);

    const res2 = await intercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'ANIME', search: 'attac' },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 0, hasNextPage: false }, media: [] } }
    });

    expect(apiQuery).toHaveBeenCalledTimes(1);
    expect(res2?.data.Page.media[0].id).toBe(16498);
  });

  it('uses fastQuery when provided and aborts superseded in-flight search hydrations cleanly', async () => {
    const indexes = makeIndexes();
    const apiQuery = vi.fn();
    const signals: AbortSignal[] = [];

    const fastQuery = vi.fn((_q: string, vars: any, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      if (vars.__alaFuzzyIds_0?.[0] === 154587) {
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          setTimeout(() => resolve({ __alaFuzzy_0: { items: [{ id: 154587, title: { userPreferred: 'Sousou no Frieren' } }] } }), 50);
        });
      }
      return Promise.resolve({
        __alaFuzzy_0: { items: [{ id: 16498, title: { userPreferred: 'Attack on Titan' } }] }
      });
    });

    const intercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes,
      api: { query: apiQuery as any },
      fastQuery: fastQuery as any
    });

    const query = `query ($page: Int, $type: MediaType, $search: String) {
      Page(page: $page, perPage: 20) {
        media(type: $type, search: $search) { id title { userPreferred } }
      }
    }`;

    const p1 = intercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'ANIME', search: 'Freiren' },
      status: 200,
      ok: true,
      data: { Page: { media: [] } }
    });
    await Promise.resolve();
    const res2 = await intercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'ANIME', search: 'attac' },
      status: 200,
      ok: true,
      data: { Page: { media: [] } }
    });
    const res1 = await p1;

    expect(apiQuery).not.toHaveBeenCalled();
    expect(signals[0]?.aborted).toBe(true);
    expect(res1).toBeUndefined();
    expect(res2?.data.Page.media[0].id).toBe(16498);
  });

  it('triggers probeFallbackIds via textScore < 0.72 despite high popularity weight while skipping strong queries and supporting up to 30 hydrated extras', async () => {
    const query = `query ($page: Int, $type: MediaType, $search: String) {
      Page(page: $page, perPage: 20) {
        pageInfo { total hasNextPage }
        media(type: $type, search: $search) { id popularity title { userPreferred } }
      }
    }`;

    const probeApi = vi.fn(async (q: string) => {
      if (q.includes('__alaProbeSearch')) {
        return { Page: { items: [{ id: 86009, popularity: 150000, title: { userPreferred: 'Oyasumi Punpun' } }] } };
      }
      return {
        __alaFuzzy_0: { items: [{ id: 86009, popularity: 150000, title: { userPreferred: 'Oyasumi Punpun' } }] }
      };
    });
    const weakTextIndexes = {
      searchMedia: vi.fn(async () => [{ id: 1, textScore: 0.6, score: 0.77, raw: { id: 1 } as any }]),
      searchPeople: vi.fn(async () => [])
    };
    const weakIntercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes: weakTextIndexes,
      api: { query: probeApi as any }
    });
    await weakIntercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'MANGA', search: 'oyasumi punpn' },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 0, hasNextPage: false }, media: [] } }
    });
    expect(probeApi).toHaveBeenCalledTimes(2);
    expect((probeApi.mock.calls[0] as unknown as [string])[0]).toContain('__alaProbeSearch');

    const gundamExtras = Array.from({ length: 28 }, (_, i) => ({
      id: 7000 + i,
      textScore: 0.94 - i * 0.001,
      score: 0.94 - i * 0.001,
      raw: { id: 7000 + i, popularity: 50000 - i * 100, title: { userPreferred: `Mobile Suit Gundam #${i + 1}` } } as any
    }));
    const gundamApi = vi.fn(async (q: string) => {
      expect(q).not.toContain('__alaProbeSearch');
      return {
        __alaFuzzy_0: {
          items: gundamExtras.map((h) => h.raw)
        }
      };
    });
    const gundamIntercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes: {
        searchMedia: vi.fn(async () => gundamExtras),
        searchPeople: vi.fn(async () => [])
      },
      api: { query: gundamApi as any }
    });
    const nativeGundam = Array.from({ length: 5 }, (_, i) => ({
      id: 8000 + i,
      popularity: 10000,
      title: { userPreferred: `Gundam Native #${i + 1}` }
    }));
    const mergedRes = await gundamIntercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'ANIME', search: 'gundam' },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 5, hasNextPage: false }, media: nativeGundam } }
    });
    expect(gundamApi).toHaveBeenCalledTimes(1);
    expect(mergedRes?.data.Page.media).toHaveLength(33);
    expect(mergedRes?.data.Page.pageInfo.total).toBe(33);

    const fullNativeApi = vi.fn();
    const fullSearchIdx = vi.fn(async () => []);
    const fullIntercept = createFuzzySearchGqlInterceptor({
      isMediaEnabled: () => true,
      isPeopleEnabled: () => false,
      indexes: { searchMedia: fullSearchIdx, searchPeople: vi.fn(async () => []) },
      api: { query: fullNativeApi as any }
    });
    const twentyNative = Array.from({ length: 20 }, (_, i) => ({
      id: 9000 + i,
      title: { userPreferred: i === 0 ? 'Mobile Suit Gundam' : `Gundam Side Story ${i}` }
    }));
    const skippedRes = await fullIntercept({
      url: '/graphql',
      query,
      variables: { page: 1, type: 'ANIME', search: 'gundam' },
      status: 200,
      ok: true,
      data: { Page: { pageInfo: { total: 20, hasNextPage: true }, media: twentyNative } }
    });
    expect(skippedRes).toBeUndefined();
    expect(fullSearchIdx).not.toHaveBeenCalled();
    expect(fullNativeApi).not.toHaveBeenCalled();
  });
});

describe('fuzzySearch: User List Client-Side Filter Augmentation', () => {
  it('places fuzzy matches inside their real list sections instead of a separate category and removes them on x click', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const hooks: { ready?: () => void; body?: () => void } = {};
    const ac = new AbortController();
    const debugLogs: any[] = [];

    const aotEntry = {
      mediaId: 16498,
      score: 9,
      progress: 25,
      status: 'COMPLETED',
      media: {
        id: 16498,
        episodes: 25,
        format: 'TV',
        status: 'FINISHED',
        title: { userPreferred: 'Attack on Titan', romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' },
        coverImage: { large: 'https://s4.anilist.co/aot.jpg' }
      }
    };
    const watchEntry = {
      mediaId: 20958,
      score: 8,
      progress: 3,
      status: 'CURRENT',
      media: {
        id: 20958,
        episodes: 12,
        format: 'TV',
        status: 'FINISHED',
        title: { userPreferred: 'Attack on Titan Season 2' },
        coverImage: { large: 'https://s4.anilist.co/aot2.jpg' }
      }
    };

    const getMediaListMock = vi.fn().mockResolvedValue({
      lists: [
        { name: 'Watching', isCustomList: false, entries: [watchEntry] },
        { name: 'Completed', isCustomList: false, entries: [aotEntry] },
        { name: 'Plan to watch when releasing', isCustomList: true, entries: [aotEntry] }
      ],
      allEntries: [watchEntry, aotEntry]
    });

    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, handler: (rc: any) => void) => {
        const match = location.pathname.match(_re);
        handler({
          match,
          signal: ac.signal,
          getId: (n: string) => `ala-fuzzySearch-${n}`,
          ready: (cb: () => void) => {
            hooks.ready = cb;
          },
          onBodyMutation: (cb: () => void) => {
            hooks.body = cb;
          },
          listen: (target: EventTarget, evt: string, fn: EventListener) => {
            target.addEventListener(evt, fn);
            return () => target.removeEventListener(evt, fn);
          },
          debounce: <T extends (...args: any[]) => void>(fn: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fn(...args), ms);
            };
          },
          api: { getMediaList: getMediaListMock },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    setupUserListFuzzySearch(mockCtx, {
      isEnabled: () => true,
      debugLog: (...args) => debugLogs.push(args)
    });
    hooks.ready?.();

    document.body.innerHTML = `
      <div class="medialist compact">
        <div class="filters">
          <div class="el-input">
            <input type="text" placeholder="Filter" />
            <span class="el-input__suffix"><i class="el-input__clear el-icon-circle-close"></i></span>
          </div>
          <div class="filter-group">
            <span class="active">All <span class="count">243</span></span>
            <span>Watching <span class="count">1</span></span>
          </div>
        </div>
        <div class="lists">
          <div class="list-wrap">
            <h3 class="section-name">Watching</h3>
            <div class="list-section">
              <div class="list-entries">
                <div class="entry row">
                  <div class="title"><a href="/anime/1">Sample</a></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    hooks.body?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    input.value = 'atatck';
    input.dispatchEvent(new Event('input'));

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(getMediaListMock).toHaveBeenCalledTimes(1);
    const listsRoot = document.querySelector('.lists')!;
    expect(listsRoot.textContent).not.toContain('Fuzzy matches');

    const wraps = Array.from(listsRoot.querySelectorAll<HTMLElement>('.list-wrap'));
    expect(wraps.map((w) => w.querySelector('.section-name')?.textContent)).toEqual([
      'Watching',
      'Completed',
      'Plan to watch when releasing'
    ]);
    expect(wraps[0].querySelectorAll('.entry.row')).toHaveLength(2);
    expect(wraps[0].querySelector('a[href="/anime/20958"]')?.textContent).toBe('Attack on Titan Season 2');

    expect(wraps[1].querySelector('a[href="/anime/16498"]')?.textContent).toBe('Attack on Titan');
    expect(wraps[1].querySelector('.entry.row .status')?.textContent).toBe('Completed');
    expect(wraps[1].querySelector('.entry.row .format')?.textContent).toBe('TV');
    expect(wraps[2].querySelector('.list-section')?.classList.contains('custom-list')).toBe(true);
    expect(wraps[2].querySelector('a[href="/anime/16498"]')?.textContent).toBe('Attack on Titan');
    expect(debugLogs.length).toBeGreaterThan(0);

    const clearBtn = document.querySelector<HTMLElement>('.el-input__clear')!;
    input.value = '';
    clearBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30);
    expect(document.querySelectorAll('[data-ala-fuzzy]')).toHaveLength(0);
    expect(listsRoot.querySelectorAll('.list-wrap')).toHaveLength(1);

    ac.abort();
  });

  it('supports 2-character exact full acronyms on userList while ignoring 2-char prefixes and checks pre-compiled aliases natively', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const hooks: { ready?: () => void; body?: () => void } = {};
    const ac = new AbortController();

    const steinsEntry = {
      mediaId: 9253,
      score: 10,
      progress: 24,
      status: 'COMPLETED',
      media: {
        id: 9253,
        episodes: 24,
        format: 'TV',
        status: 'FINISHED',
        title: { userPreferred: 'Steins;Gate', romaji: 'Steins;Gate', english: 'Steins;Gate' },
        coverImage: { large: 'https://s4.anilist.co/sg.jpg' }
      }
    };
    const reZeroEntry = {
      mediaId: 21355,
      score: 9,
      progress: 25,
      status: 'COMPLETED',
      media: {
        id: 21355,
        episodes: 25,
        format: 'TV',
        status: 'FINISHED',
        title: {
          userPreferred: 'Re:Zero kara Hajimeru Isekai Seikatsu',
          english: 'Re:ZERO -Starting Life in Another World-'
        },
        coverImage: { large: 'https://s4.anilist.co/rz.jpg' }
      }
    };
    const getMediaListMock = vi.fn().mockResolvedValue({
      lists: [{ name: 'Completed', isCustomList: false, entries: [steinsEntry, reZeroEntry] }],
      allEntries: [steinsEntry, reZeroEntry]
    });

    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, handler: (rc: any) => void) => {
        const match = location.pathname.match(_re);
        handler({
          match,
          signal: ac.signal,
          getId: (n: string) => `ala-fuzzySearch-${n}`,
          ready: (cb: () => void) => {
            hooks.ready = cb;
          },
          onBodyMutation: (cb: () => void) => {
            hooks.body = cb;
          },
          listen: (target: EventTarget, evt: string, fn: EventListener) => {
            target.addEventListener(evt, fn);
            return () => target.removeEventListener(evt, fn);
          },
          debounce: <T extends (...args: any[]) => void>(fn: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fn(...args), ms);
            };
          },
          api: { getMediaList: getMediaListMock },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
    hooks.ready?.();

    document.body.innerHTML = `
      <div class="medialist compact">
        <div class="filters">
          <input type="text" placeholder="Filter" />
          <div class="el-select"><input type="text" readonly value="Title" /></div>
        </div>
        <div class="lists"></div>
      </div>
    `;
    hooks.body?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;

    input.value = 'sg';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelectorAll('[data-ala-fuzzy] a[href="/anime/9253"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-ala-fuzzy] a[href="/anime/21355"]')).toHaveLength(0);

    input.value = 're';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    expect(document.querySelectorAll('[data-ala-fuzzy]')).toHaveLength(0);

    document.querySelector('.lists')!.innerHTML = `
      <div class="list-wrap">
        <h3 class="section-name">Completed</h3>
        <div class="list-section">
          <div class="list-entries">
            <div class="entry row"><div class="title"><a href="/anime/21355">Re:ZERO -Starting Life in Another World-</a></div></div>
          </div>
        </div>
      </div>
    `;
    input.value = 'hajimeru';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    expect(document.querySelectorAll('[data-ala-fuzzy]')).toHaveLength(0);

    ac.abort();
  });

  it('keeps 2-char native skip symmetric so visible Attack on Titan does not suppress a real "at" acronym hit', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const hooks: { ready?: () => void; body?: () => void } = {};
    const ac = new AbortController();
    const debugLogs: any[] = [];

    const aotEntry = {
      mediaId: 16498,
      score: 9,
      progress: 25,
      status: 'COMPLETED',
      media: {
        id: 16498,
        episodes: 25,
        format: 'TV',
        status: 'FINISHED',
        title: { userPreferred: 'Attack on Titan', english: 'Attack on Titan' }
      }
    };
    const atEntry = {
      mediaId: 50001,
      score: 8,
      progress: 1,
      status: 'COMPLETED',
      media: {
        id: 50001,
        episodes: 1,
        format: 'MOVIE',
        status: 'FINISHED',
        title: { userPreferred: 'Anime Tamago', english: 'Anime Tamago' }
      }
    };

    const getMediaListMock = vi.fn().mockResolvedValue({
      lists: [{ name: 'Completed', isCustomList: false, entries: [aotEntry, atEntry] }],
      allEntries: [aotEntry, atEntry]
    });

    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, handler: (rc: any) => void) => {
        const match = location.pathname.match(_re);
        handler({
          match,
          signal: ac.signal,
          getId: (n: string) => `ala-fuzzySearch-${n}`,
          ready: (cb: () => void) => {
            hooks.ready = cb;
          },
          onBodyMutation: (cb: () => void) => {
            hooks.body = cb;
          },
          listen: (target: EventTarget, evt: string, fn: EventListener) => {
            target.addEventListener(evt, fn);
            return () => target.removeEventListener(evt, fn);
          },
          debounce: <T extends (...args: any[]) => void>(fn: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fn(...args), ms);
            };
          },
          api: { getMediaList: getMediaListMock },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    setupUserListFuzzySearch(mockCtx, {
      isEnabled: () => true,
      debugLog: (...args) => debugLogs.push(args)
    });
    hooks.ready?.();

    document.body.innerHTML = `
      <div class="medialist compact">
        <div class="filters">
          <input type="text" placeholder="Filter" />
          <div class="el-select"><input type="text" readonly value="Title" /></div>
        </div>
        <div class="lists">
          <div class="list-wrap">
            <h3 class="section-name">Completed</h3>
            <div class="list-section">
              <div class="list-entries">
                <div class="entry row"><div class="title"><a href="/anime/16498">Attack on Titan</a></div></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    hooks.body?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    input.value = 'at';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelectorAll('[data-ala-fuzzy] a[href="/anime/50001"]')).toHaveLength(1);
    expect(debugLogs.some((args) => args.some((a: unknown) => Array.isArray(a) && String(a[0]).includes('text=')))).toBe(true);
    expect(debugLogs.some((args) => args.includes('Title'))).toBe(false);

    ac.abort();
  });

  it('inserts missing standard and custom list sections in AniList sidebar order before existing later sections', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const hooks: { ready?: () => void; body?: () => void } = {};
    const ac = new AbortController();

    const makeEntry = (id: number, title: string, status: string) => ({
      mediaId: id,
      score: 8,
      progress: 1,
      status,
      media: { id, episodes: 12, format: 'TV', status: 'FINISHED', title: { userPreferred: title } }
    });
    const wEntry = makeEntry(154587, 'Sousou no Frieren', 'CURRENT');
    const cEntry = makeEntry(182255, "Frieren: Beyond Journey's End Season 2", 'COMPLETED');
    const pEntry = makeEntry(209939, 'Sousou no Frieren 3rd Season', 'PLANNING');

    const getMediaListMock = vi.fn().mockResolvedValue({
      lists: [
        { name: 'Planning', isCustomList: false, entries: [pEntry] },
        { name: 'Custom B', isCustomList: true, entries: [wEntry] },
        { name: 'Watching', isCustomList: false, entries: [wEntry] },
        { name: 'Custom A', isCustomList: true, entries: [pEntry] },
        { name: 'Completed', isCustomList: false, entries: [cEntry] }
      ],
      allEntries: [pEntry, wEntry, cEntry]
    });

    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, handler: (rc: any) => void) => {
        const match = location.pathname.match(_re);
        handler({
          match,
          signal: ac.signal,
          getId: (n: string) => `ala-fuzzySearch-${n}`,
          ready: (cb: () => void) => {
            hooks.ready = cb;
          },
          onBodyMutation: (cb: () => void) => {
            hooks.body = cb;
          },
          listen: (target: EventTarget, evt: string, fn: EventListener) => {
            target.addEventListener(evt, fn);
            return () => target.removeEventListener(evt, fn);
          },
          debounce: <T extends (...args: any[]) => void>(fn: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fn(...args), ms);
            };
          },
          api: { getMediaList: getMediaListMock },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
    hooks.ready?.();

    document.body.innerHTML = `
      <div class="medialist compact">
        <div class="filters">
          <input type="text" placeholder="Filter" />
          <div class="filter-group">
            <span class="active">All <span class="count">50</span></span>
            <span>Watching <span class="count">5</span></span>
            <span>Completed <span class="count">30</span></span>
            <span>Planning <span class="count">10</span></span>
            <span>Custom A <span class="count">2</span></span>
            <span>Custom B <span class="count">3</span></span>
          </div>
        </div>
        <div class="lists">
          <div class="list-wrap">
            <h3 class="section-name">Planning</h3>
            <div class="list-section"><div class="list-entries"><div class="entry row"><div class="title"><a href="/anime/999999">Sample Plan</a></div></div></div></div>
          </div>
          <div class="list-wrap">
            <h3 class="section-name">Custom B</h3>
            <div class="list-section custom-list"><div class="list-entries"><div class="entry row"><div class="title"><a href="/anime/888888">Sample Custom B</a></div></div></div></div>
          </div>
        </div>
      </div>
    `;
    hooks.body?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    input.value = 'frei';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    const sectionNames = Array.from(document.querySelectorAll('.lists .list-wrap .section-name')).map((el) =>
      el.textContent?.trim()
    );
    expect(sectionNames).toEqual(['Watching', 'Completed', 'Planning', 'Custom A', 'Custom B']);

    ac.abort();
  });

  it('activates on category subroutes (/animelist/* and /mangalist/*) and excludes /compare', async () => {
    vi.useFakeTimers();

    const matchedPaths: string[] = [];
    const skippedPaths: string[] = [];
    for (const path of [
      '/user/MatiX221/animelist/Completed',
      '/user/MatiX221/mangalist/My%20Custom%20List',
      '/animelist/Planning',
      '/mangalist/Custom',
      '/user/MatiX221/animelist/compare',
      '/animelist/compare/'
    ]) {
      history.replaceState({}, '', path);
      let registered = false;
      const ac = new AbortController();
      setupUserListFuzzySearch(
        {
          session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
          onRoute: (re: RegExp, handler: (rc: any) => void) => {
            const match = location.pathname.match(re);
            if (!match) return () => {};
            registered = true;
            handler({
              match,
              signal: ac.signal,
              getId: (n: string) => `ala-fuzzySearch-${n}`,
              ready: () => {},
              onBodyMutation: () => {},
              listen: () => () => {},
              debounce: ((fn: any) => fn) as any,
              api: { getMediaList: vi.fn().mockResolvedValue({ lists: [], allEntries: [] }) },
              mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
            });
            return () => {};
          }
        } as any,
        { isEnabled: () => true }
      );
      if (registered) matchedPaths.push(path);
      else skippedPaths.push(path);
      ac.abort();
    }

    expect(matchedPaths).toEqual([
      '/user/MatiX221/animelist/Completed',
      '/user/MatiX221/mangalist/My%20Custom%20List',
      '/animelist/Planning',
      '/mangalist/Custom'
    ]);
    expect(skippedPaths).toEqual(['/user/MatiX221/animelist/compare', '/animelist/compare/']);
  });
});

describe('fuzzySearch: User List Vue Sorting & Xray Integration', () => {
  interface MockMediaMeta {
    id: number;
    title: string;
    format: string;
    country: string;
    synonyms?: string[];
  }

  function createVueListHarness(options?: {
    initialSort?: string;
    useXray?: boolean;
    observable?: boolean;
  }) {
    const ac = new AbortController();
    const hooks: { ready?: () => void; body?: () => void } = {};
    const mediaCatalog = new Map<number, MockMediaMeta>([
      [154587, { id: 154587, title: "Frieren: Beyond Journey's End", format: 'TV', country: 'JP' }],
      [184591, { id: 184591, title: "There's No Freaking Way I'll Be Your Lover! Unless...", format: 'TV', country: 'JP' }],
      [199340, { id: 199340, title: 'Rascal Does Not Dream of a Dear Friend', format: 'MOVIE', country: 'JP' }],
      [16498, { id: 16498, title: 'Attack on Titan', format: 'TV', country: 'JP' }]
    ]);

    const makeMediaListEntry = (mediaId: number, status: string, score: number, progress: number) => {
      const meta = mediaCatalog.get(mediaId)!;
      return {
        id: mediaId * 10,
        mediaId,
        status,
        score,
        progress,
        media: {
          id: mediaId,
          format: meta.format,
          countryOfOrigin: meta.country,
          synonyms: meta.synonyms || [],
          title: { userPreferred: meta.title, romaji: meta.title, english: meta.title }
        }
      };
    };

    const completedRawEntries = [
      makeMediaListEntry(154587, 'COMPLETED', 10, 28),
      makeMediaListEntry(184591, 'COMPLETED', 7, 12),
      makeMediaListEntry(16498, 'COMPLETED', 9, 25)
    ];
    const planningRawEntries = [
      makeMediaListEntry(199340, 'PLANNING', 0, 1)
    ];

    const rootVm: any = {
      entrySort: options?.initialSort ?? 'TITLE',
      $children: [] as any[]
    };
    const rootCtor: any = options?.observable
      ? { observable: <T extends object>(obj: T) => obj }
      : {};

    function nativeFilteredEntries(this: any) {
      const titleQ = typeof this.filters?.title === 'string' ? this.filters.title.trim().toLowerCase() : '';
      const formatQ = this.filters?.format || null;
      const countryQ = this.filters?.country || null;
      return (this.list.entries as any[]).filter((le) => {
        const meta = mediaCatalog.get(Number(le.media));
        if (!meta) return false;
        if (formatQ && meta.format !== formatQ) return false;
        if (countryQ && meta.country !== countryQ) return false;
        if (titleQ && !meta.title.toLowerCase().includes(titleQ)) return false;
        return true;
      });
    }

    function ListSectionComponent(this: any, name: string, entries: Array<{ mediaId: number; score: number; progress: number }>) {
      this.$options = { _componentTag: 'list-section' };
      this.$parent = rootVm;
      this.$root = { constructor: rootCtor };
      this.filters = { title: '', format: null as string | null, country: null as string | null };
      this.list = {
        name,
        entries: entries.map((e) => ({ media: e.mediaId, score: e.score, progress: e.progress }))
      };
      this.forceUpdateCount = 0;
      this.$forceUpdate = () => {
        this.forceUpdateCount += 1;
      };
      this.$store = {
        getters: {
          entity: (id: number) => {
            const meta = mediaCatalog.get(id);
            return meta ? { id: meta.id, title: { userPreferred: meta.title } } : null;
          }
        }
      };

      const watcher = {
        getter: ListSectionComponent.options.computed.filteredEntries,
        dirty: true,
        value: [] as any[]
      };
      this._computedWatchers = { filteredEntries: watcher };

      Object.defineProperty(this, 'filteredEntries', {
        enumerable: true,
        configurable: true,
        get() {
          if (watcher.dirty) {
            watcher.dirty = false;
            watcher.value = watcher.getter.call(this);
          }
          return watcher.value;
        }
      });

      Object.defineProperty(this, 'listEntries', {
        enumerable: true,
        configurable: true,
        get() {
          const list = (this.filteredEntries as any[]).slice();
          const sortMode = rootVm.entrySort;
          if (sortMode === 'SCORE') {
            return list.sort((a, b) => b.score - a.score);
          }
          if (sortMode === 'PROGRESS') {
            return list.sort((a, b) => b.progress - a.progress);
          }
          if (sortMode === 'CUSTOM_TITLE_DESC') {
            return list.sort((a, b) =>
              (mediaCatalog.get(b.media)?.title || '').localeCompare(mediaCatalog.get(a.media)?.title || '')
            );
          }
          return list.sort((a, b) =>
            (mediaCatalog.get(a.media)?.title || '').localeCompare(mediaCatalog.get(b.media)?.title || '')
          );
        }
      });
    }
    ListSectionComponent.options = {
      computed: {
        filteredEntries: nativeFilteredEntries
      }
    };

    const completedSection = new (ListSectionComponent as any)('Completed', [
      { mediaId: 154587, score: 10, progress: 28 },
      { mediaId: 184591, score: 7, progress: 12 },
      { mediaId: 16498, score: 9, progress: 25 }
    ]);
    const planningSection = new (ListSectionComponent as any)('Planning', [
      { mediaId: 199340, score: 0, progress: 1 }
    ]);
    rootVm.$children = [completedSection, planningSection];

    const getMediaListMock = vi.fn().mockResolvedValue({
      lists: [
        { name: 'Completed', isCustomList: false, entries: completedRawEntries },
        { name: 'Planning', isCustomList: false, entries: planningRawEntries }
      ],
      allEntries: [...completedRawEntries, ...planningRawEntries]
    });

    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, handler: (rc: any) => void) => {
        const match = location.pathname.match(_re);
        handler({
          match,
          signal: ac.signal,
          getId: (n: string) => `ala-fuzzySearch-${n}`,
          ready: (cb: () => void) => {
            hooks.ready = cb;
          },
          onBodyMutation: (cb: () => void) => {
            hooks.body = cb;
          },
          listen: (target: EventTarget, evt: string, fn: EventListener) => {
            target.addEventListener(evt, fn);
            return () => target.removeEventListener(evt, fn);
          },
          debounce: <T extends (...args: any[]) => void>(fn: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fn(...args), ms);
            };
          },
          api: { getMediaList: getMediaListMock },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    document.body.innerHTML = `
      <div class="medialist compact">
        <div class="filters">
          <input type="text" placeholder="Filter" />
        </div>
        <div class="lists">
          <div class="list-wrap">
            <h3 class="section-name">Completed</h3>
            <div class="list-section"><div class="list-entries"></div></div>
          </div>
          <div class="list-wrap">
            <h3 class="section-name">Planning</h3>
            <div class="list-section"><div class="list-entries"></div></div>
          </div>
        </div>
      </div>
    `;
    const medialistEl = document.querySelector<any>('.medialist')!;
    // Simulate Firefox Xray vision where `__vue__` lives on `wrappedJSObject` rather than the wrapper element.
    if (options?.useXray) {
      medialistEl.wrappedJSObject = { __vue__: rootVm };
    } else {
      medialistEl.__vue__ = rootVm;
    }

    return {
      ac,
      hooks,
      mockCtx,
      rootVm,
      completedSection,
      planningSection,
      mediaCatalog,
      getMediaListMock,
      ListSectionComponent
    };
  }

  it('re-sorts fuzzy matches natively across built-in and custom sorts without inspecting sort', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const { ac, hooks, mockCtx, rootVm, completedSection, planningSection, mediaCatalog } = createVueListHarness({
      initialSort: 'TITLE',
      observable: true
    });

    setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
    hooks.ready?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    input.value = 'frei';
    completedSection.filters.title = 'frei';
    planningSection.filters.title = 'frei';
    input.dispatchEvent(new Event('input'));

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelectorAll('[data-ala-fuzzy]').length).toBe(0);

    const getTitles = (sec: any) => sec.listEntries.map((e: any) => mediaCatalog.get(e.media)?.title);
    expect(getTitles(completedSection)).toEqual([
      "Frieren: Beyond Journey's End",
      "There's No Freaking Way I'll Be Your Lover! Unless..."
    ]);
    expect(getTitles(planningSection)).toEqual(['Rascal Does Not Dream of a Dear Friend']);

    rootVm.entrySort = 'SCORE';
    expect(getTitles(completedSection)).toEqual([
      "Frieren: Beyond Journey's End",
      "There's No Freaking Way I'll Be Your Lover! Unless..."
    ]);

    rootVm.entrySort = 'CUSTOM_TITLE_DESC';
    expect(getTitles(completedSection)).toEqual([
      "There's No Freaking Way I'll Be Your Lover! Unless...",
      "Frieren: Beyond Journey's End"
    ]);

    input.value = '';
    completedSection.filters.title = '';
    planningSection.filters.title = '';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();

    expect(getTitles(completedSection)).toEqual([
      "There's No Freaking Way I'll Be Your Lover! Unless...",
      "Frieren: Beyond Journey's End",
      'Attack on Titan'
    ]);

    ac.abort();
  });

  it('preserves active non-title filters (format, country) on fuzzy Vue results and suppresses on strong native match', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const { ac, hooks, mockCtx, completedSection, planningSection, mediaCatalog } = createVueListHarness();

    setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
    hooks.ready?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    input.value = 'frei';
    completedSection.filters.title = 'frei';
    completedSection.filters.format = 'MOVIE';
    planningSection.filters.title = 'frei';
    planningSection.filters.format = 'MOVIE';
    input.dispatchEvent(new Event('input'));

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(completedSection.listEntries).toEqual([]);
    expect(planningSection.listEntries.map((e: any) => mediaCatalog.get(e.media)?.title)).toEqual([
      'Rascal Does Not Dream of a Dear Friend'
    ]);

    completedSection.filters.format = null;
    planningSection.filters.format = null;
    input.value = 'attack';
    completedSection.filters.title = 'attack';
    planningSection.filters.title = 'attack';
    input.dispatchEvent(new Event('input'));

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();

    expect(completedSection.listEntries.map((e: any) => mediaCatalog.get(e.media)?.title)).toEqual(['Attack on Titan']);
    expect(planningSection.listEntries).toEqual([]);

    ac.abort();
  });

  it('supports Firefox wrappedJSObject/exportFunction Xray wrappers and restores native filteredEntries on abort', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    // Mock Firefox's `exportFunction` global to verify page-realm function wrapping and cleanup.
    const exportCalls: number[] = [];
    (globalThis as any).exportFunction = vi.fn((fn: (...args: any[]) => any) => {
      exportCalls.push(1);
      return function (this: any, ...args: any[]) {
        return fn.apply(this, args);
      };
    });

    try {
      const { ac, hooks, mockCtx, completedSection, ListSectionComponent, mediaCatalog } = createVueListHarness({
        useXray: true
      });

      setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
      hooks.ready?.();

      expect(exportCalls.length).toBe(1);

      const input = document.querySelector<HTMLInputElement>('.filters input')!;
      input.value = 'frei';
      completedSection.filters.title = 'frei';
      input.dispatchEvent(new Event('input'));

      await vi.advanceTimersByTimeAsync(120);
      await Promise.resolve();
      await Promise.resolve();

      expect(completedSection.listEntries.map((e: any) => mediaCatalog.get(e.media)?.title)).toEqual([
        "Frieren: Beyond Journey's End",
        "There's No Freaking Way I'll Be Your Lover! Unless..."
      ]);

      ac.abort();
      completedSection._computedWatchers.filteredEntries.dirty = true;
      expect(completedSection.listEntries).toEqual([]);
      completedSection.filters.title = 'frie';
      completedSection._computedWatchers.filteredEntries.dirty = true;
      expect(completedSection.listEntries.map((e: any) => mediaCatalog.get(e.media)?.title)).toEqual([
        "Frieren: Beyond Journey's End"
      ]);
      expect(typeof ListSectionComponent.options.computed.filteredEntries).toBe('function');
    } finally {
      delete (globalThis as any).exportFunction;
    }
  });

  it('resolves normalized Vuex listEntry ID arrays via $store.getters.entity and sorts natively', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const ac = new AbortController();
    const hooks: { ready?: () => void; body?: () => void } = {};
    const mediaEntities = new Map<number, any>([
      [154587, { id: 154587, title: { userPreferred: "Frieren: Beyond Journey's End" }, format: 'TV', countryOfOrigin: 'JP' }],
      [184591, { id: 184591, title: { userPreferred: "There's No Freaking Way I'll Be Your Lover! Unless..." }, format: 'TV', countryOfOrigin: 'JP' }]
    ]);
    const listEntities = new Map<number, any>([
      [901, { id: 901, media: 154587, score: 10, progress: 28 }],
      [902, { id: 902, media: 184591, score: 7, progress: 12 }]
    ]);
    const rootVm: any = { entrySort: 'TITLE', $children: [] as any[] };

    // Simulate AniList's normalized Vuex store where `list.entries` holds numeric `listEntry` IDs
    // resolved via `$store.getters.entity(kind, id)` instead of embedded media objects.
    function NormalizedListSection(this: any, name: string, entryIds: number[]) {
      this.$options = { _componentTag: 'list-section' };
      this.$parent = rootVm;
      this.$root = { constructor: {} };
      this.filters = { title: '', format: null };
      this.list = { name, entries: entryIds };
      this.$forceUpdate = () => {};
      this.$store = {
        getters: {
          entity: (kind: string, id: number) =>
            kind === 'listEntry' ? listEntities.get(id) : kind === 'media' ? mediaEntities.get(id) : null
        }
      };
      const watcher = {
        getter: NormalizedListSection.options.computed.filteredEntries,
        dirty: true,
        value: [] as number[]
      };
      this._computedWatchers = { filteredEntries: watcher };
      Object.defineProperty(this, 'filteredEntries', {
        enumerable: true,
        configurable: true,
        get() {
          if (watcher.dirty) {
            watcher.dirty = false;
            watcher.value = watcher.getter.call(this);
          }
          return watcher.value;
        }
      });
      Object.defineProperty(this, 'listEntries', {
        enumerable: true,
        configurable: true,
        get() {
          const ids = (this.filteredEntries as number[]).slice();
          if (rootVm.entrySort === 'SCORE') {
            return ids.sort((a, b) => (listEntities.get(b)?.score ?? 0) - (listEntities.get(a)?.score ?? 0));
          }
          if (rootVm.entrySort === 'CUSTOM_SCORE_ASC') {
            return ids.sort((a, b) => (listEntities.get(a)?.score ?? 0) - (listEntities.get(b)?.score ?? 0));
          }
          return ids.sort((a, b) => {
            const mA = mediaEntities.get(listEntities.get(a)?.media)?.title?.userPreferred || '';
            const mB = mediaEntities.get(listEntities.get(b)?.media)?.title?.userPreferred || '';
            return mA.localeCompare(mB);
          });
        }
      });
    }
    NormalizedListSection.options = {
      computed: {
        filteredEntries(this: any) {
          const q = typeof this.filters?.title === 'string' ? this.filters.title.trim().toLowerCase() : '';
          return (this.list.entries as number[]).filter((entryId) => {
            const le = this.$store.getters.entity('listEntry', entryId);
            const media = this.$store.getters.entity('media', le?.media);
            if (!media) return false;
            if (!q) return true;
            return String(media.title.userPreferred || '').toLowerCase().includes(q);
          });
        }
      }
    };

    const completedSection = new (NormalizedListSection as any)('Completed', [901, 902]);
    rootVm.$children = [completedSection];

    const completedApi = [
      { id: 901, mediaId: 154587, status: 'COMPLETED', score: 10, progress: 28, media: mediaEntities.get(154587) },
      { id: 902, mediaId: 184591, status: 'COMPLETED', score: 7, progress: 12, media: mediaEntities.get(184591) }
    ];
    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, handler: (rc: any) => void) => {
        handler({
          match: location.pathname.match(_re),
          signal: ac.signal,
          getId: (n: string) => `ala-fuzzySearch-${n}`,
          ready: (cb: () => void) => { hooks.ready = cb; },
          onBodyMutation: (cb: () => void) => { hooks.body = cb; },
          listen: (t: EventTarget, e: string, fn: EventListener) => {
            t.addEventListener(e, fn);
            return () => t.removeEventListener(e, fn);
          },
          debounce: <T extends (...args: any[]) => void>(fn: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fn(...args), ms);
            };
          },
          api: {
            getMediaList: vi.fn().mockResolvedValue({
              lists: [{ name: 'Completed', isCustomList: false, entries: completedApi }],
              allEntries: completedApi
            })
          },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    document.body.innerHTML = `<div class="medialist compact"><div class="filters"><input type="text" placeholder="Filter" /></div><div class="lists"></div></div>`;
    document.querySelector<any>('.medialist')!.__vue__ = rootVm;

    setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
    hooks.ready?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    input.value = 'frei';
    completedSection.filters.title = 'frei';
    input.dispatchEvent(new Event('input'));

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    expect(completedSection.listEntries).toEqual([901, 902]);
    rootVm.entrySort = 'CUSTOM_SCORE_ASC';
    expect(completedSection.listEntries).toEqual([902, 901]);

    ac.abort();
  });

  it('augments rootVm.filteredListEntries() for Random List Entry across active sections and restores on abort', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const { ac, hooks, mockCtx, rootVm, completedSection, planningSection, mediaCatalog } = createVueListHarness({
      useXray: false
    });
    const entryFilters = { title: '', format: null as string | null };
    completedSection.filters = entryFilters;
    planningSection.filters = entryFilters;
    completedSection.listId = '1-anime-Completed';
    planningSection.listId = '1-anime-Planning';
    rootVm.entryFilters = entryFilters;
    rootVm.filteredLists = ['1-anime-Planning', '1-anime-Completed'];

    // Simulate AniList's native `filteredListEntries()`: ignores fuzzy matches and samples one section.
    const nativeRandomFn = vi.fn(function (this: any) {
      const q = (this.entryFilters?.title || '').toLowerCase();
      const firstSecEntries = planningSection.list.entries as any[];
      return firstSecEntries.filter((e: any) => {
        const title = mediaCatalog.get(e.media)?.title || '';
        return !q || title.toLowerCase().includes(q);
      });
    });
    rootVm.filteredListEntries = nativeRandomFn;

    setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
    hooks.ready?.();

    const input = document.querySelector<HTMLInputElement>('.filters input')!;
    // Misspelled title yields 0 native hits; Completed has 2 fuzzy hits, Planning has 0.
    input.value = 'frei';
    entryFilters.title = 'frei';
    input.dispatchEvent(new Event('input'));

    await vi.advanceTimersByTimeAsync(120);
    await Promise.resolve();
    await Promise.resolve();

    const pool = rootVm.filteredListEntries();
    // Includes fuzzy hits across both Completed (`154587`, `184591`) and Planning (`199340` "Dear Friend").
    expect(pool.map((e: any) => e.media)).toEqual([154587, 184591, 199340]);

    // Respects `filteredLists` section filtering (only Planning active -> only `199340`).
    rootVm.filteredLists = ['1-anime-Planning'];
    expect(rootVm.filteredListEntries().map((e: any) => e.media)).toEqual([199340]);

    // Respects non-title filters via each section's `filteredEntries` (TV excludes movie `199340`).
    rootVm.filteredLists = ['1-anime-Planning', '1-anime-Completed'];
    entryFilters.format = 'TV';
    completedSection._computedWatchers.filteredEntries.dirty = true;
    planningSection._computedWatchers.filteredEntries.dirty = true;
    expect(rootVm.filteredListEntries().map((e: any) => e.media)).toEqual([154587, 184591]);
    entryFilters.format = null;

    // Strong native match bypasses fuzzy pool and returns native result directly (`199340` "Dear Friend").
    entryFilters.title = 'frie';
    input.value = 'frie';
    expect(rootVm.filteredListEntries().map((e: any) => e.media)).toEqual([199340]);
    expect(nativeRandomFn).toHaveBeenCalled();

    // Abort cleanly restores native `filteredListEntries()` behavior even for fuzzy query.
    entryFilters.title = 'frei';
    input.value = 'frei';
    ac.abort();
    expect(rootVm.filteredListEntries()).toEqual([]);
  });

  it('intercepts .filters .random-btn click in DOM fallback mode when fuzzy matches replace 0 native rows', async () => {
    vi.useFakeTimers();
    history.replaceState({}, '', '/user/MatiX221/animelist');

    const ac = new AbortController();
    const hooks: { ready?: () => void; body?: () => void } = {};
    const apiEntries = [
      {
        id: 1,
        mediaId: 154587,
        status: 'COMPLETED',
        score: 10,
        progress: 28,
        media: {
          id: 154587,
          format: 'TV',
          episodes: 28,
          status: 'FINISHED',
          title: { userPreferred: "Frieren: Beyond Journey's End" }
        }
      }
    ];
    const mockCtx: any = {
      session: { peek: () => ({ userId: 1, username: 'MatiX221' }) },
      onRoute: (_re: RegExp, fn: (rc: any) => void) => {
        fn({
          signal: ac.signal,
          match: ['/user/MatiX221/animelist', 'MatiX221', 'animelist'],
          ready: (cb: () => void) => { hooks.ready = cb; },
          onBodyMutation: (cb: () => void) => { hooks.body = cb; },
          listen: (t: EventTarget, e: string, fnListener: EventListener, opts?: AddEventListenerOptions | boolean) => {
            t.addEventListener(e, fnListener, opts);
            return () => t.removeEventListener(e, fnListener, opts);
          },
          debounce: <T extends (...args: any[]) => void>(fnDeb: T, ms = 90) => {
            let t: any = null;
            return (...args: Parameters<T>) => {
              if (t) clearTimeout(t);
              t = setTimeout(() => fnDeb(...args), ms);
            };
          },
          api: {
            getMediaList: vi.fn().mockResolvedValue({
              lists: [{ name: 'Completed', isCustomList: false, entries: apiEntries }],
              allEntries: apiEntries
            })
          },
          mount: () => ({ el: () => null, refresh: () => {}, unmount: () => {} })
        });
      }
    };

    document.body.innerHTML = `
      <div class="medialist">
        <div class="filters">
          <input type="text" placeholder="Filter" />
          <div class="el-tooltip random-btn"></div>
        </div>
        <div class="lists"></div>
      </div>
    `;

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      setupUserListFuzzySearch(mockCtx, { isEnabled: () => true });
      hooks.ready?.();

      const input = document.querySelector<HTMLInputElement>('.filters input')!;
      input.value = 'frei';
      input.dispatchEvent(new Event('input'));

      await vi.advanceTimersByTimeAsync(120);
      await Promise.resolve();
      await Promise.resolve();

      const btn = document.querySelector<HTMLElement>('.filters .random-btn')!;
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
      btn.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(openSpy).toHaveBeenCalledWith(
        'https://anilist.co/anime/154587',
        '_blank',
        'noopener,noreferrer'
      );
      ac.abort();
    } finally {
      openSpy.mockRestore();
    }
  });
});

describe('fuzzySearch: matchMedia Service Contract', () => {
  it('matches typos, acronyms, and extra synonyms with /animelist parity', () => {
    const warm = vi.fn().mockResolvedValue(undefined);
    const service = createFuzzyMediaMatcherService(
      (type, id) => (type === 'ANIME' && id === 30001 ? ['Short Anthology'] : undefined),
      warm
    );

    const session = service.prepare(
      [
        { id: 154587, title: { userPreferred: "Frieren: Beyond Journey's End" } },
        { id: 16498, title: { userPreferred: 'Attack on Titan' } },
        { id: 30001, title: { userPreferred: 'Anime Tamago' } }
      ],
      'ANIME'
    );

    expect(warm).toHaveBeenCalled();
    // Too short -> null (caller uses substring).
    expect(session.match('f')).toBeNull();
    // Typo with 0 substring hits -> returns fuzzy hit set.
    expect([...(session.match('freiren') ?? [])]).toEqual([154587]);
    // Typo against extra catalog synonym -> matches `30001`.
    expect([...(session.match('antholgy') ?? [])]).toEqual([30001]);
    // Exact strong substring match -> null (/animelist parity: avoid dragging in weaker matches).
    expect(session.match('frieren')).toBeNull();
    // 2-char exact acronym ("at") is not suppressed by substring "Attack on Titan".
    expect([...(session.match('at') ?? [])]).toEqual([30001]);
  });
});
