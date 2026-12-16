import { describe, it, expect } from 'vitest';
import {
  buildCatalogHydrateQuery,
  buildCatalogPageQuery,
  diffSelectionTree,
  extractCatalogEntitiesFromGql,
  listSelectionLeafPaths,
  mergeSelectionTrees,
  normalizeCatalogSelection,
  parseGqlDocument,
  projectRecordToTree,
  pruneDataToTree,
  selectionTreeFromLeafPaths,
  type SelectionTree
} from '../src/core/gqlTree';
import type { CatalogEntity } from '../src/types';

describe('core/gqlTree: AST normalization, expansion, merging, and pruning', () => {
  it('expands true wildcards deterministically while keeping schemas cycle-free', () => {
    const animeTree = normalizeCatalogSelection('Media:ANIME', {
      title: true,
      coverImage: { medium: true },
      characters: true,
      genres: true
    });

    expect(animeTree).toEqual({
      title: {
        romaji: true,
        english: true,
        native: true,
        userPreferred: true
      },
      coverImage: { medium: true },
      characters: {
        nodes: {
          id: true,
          image: { medium: true },
          name: {
            full: true,
            native: true,
            userPreferred: true
          }
        }
      },
      genres: true
    });

    expect(() => normalizeCatalogSelection('Media:ANIME', { chapters: true } as any)).toThrow(/Invalid catalog field/);
    expect(() => normalizeCatalogSelection('Media:ANIME', { genres: { sub: true } } as any)).toThrow(/scalar/);
    expect(() => normalizeCatalogSelection('Character', {})).toThrow(/at least one field/);
  });

  it('merges subscriber trees, computes diffs, and builds per-entity queries', () => {
    const subA = normalizeCatalogSelection('Media:ANIME', {
      title: { romaji: true },
      tags: { name: true, rank: true }
    });
    const subB = normalizeCatalogSelection('Media:ANIME', {
      title: true,
      tags: { name: true, isMediaSpoiler: true },
      nextAiringEpisode: { episode: true, airingAt: true }
    });

    const merged = mergeSelectionTrees([subA, subB]);
    expect(listSelectionLeafPaths(merged)).toEqual([
      'nextAiringEpisode.airingAt',
      'nextAiringEpisode.episode',
      'tags.isMediaSpoiler',
      'tags.name',
      'tags.rank',
      'title.english',
      'title.native',
      'title.romaji',
      'title.userPreferred'
    ]);

    const diff = diffSelectionTree(
      merged,
      selectionTreeFromLeafPaths(['tags.name', 'tags.rank', 'title.romaji'])
    );
    expect(diff).toEqual({
      nextAiringEpisode: { airingAt: true, episode: true },
      tags: { isMediaSpoiler: true },
      title: { english: true, native: true, userPreferred: true }
    });

    const animePageQ = buildCatalogPageQuery('Media:ANIME', subA);
    expect(animePageQ).toContain('media(type: $type, sort: $sort)');
    expect(animePageQ).toContain('pageInfo { hasNextPage }');

    const charPageQ = buildCatalogPageQuery(
      'Character',
      normalizeCatalogSelection('Character', { name: { full: true }, favourites: true })
    );
    expect(charPageQ).toContain('$sort: [CharacterSort]');
    expect(charPageQ).toContain('characters(sort: $sort)');

    const staffHydrateQ = buildCatalogHydrateQuery(
      'Staff',
      normalizeCatalogSelection('Staff', { name: { full: true }, primaryOccupations: true })
    );
    expect(staffHydrateQ).toContain('staff(id_in: $ids)');
  });

  it('resolves Media type from parent AST arguments, MediaListCollection, aliases, fragments, and null/empty fields', () => {
    const activeTrees = new Map<CatalogEntity, SelectionTree>([
      [
        'Media:ANIME',
        normalizeCatalogSelection('Media:ANIME', {
          title: { romaji: true, english: true, userPreferred: true },
          genres: true,
          tags: { name: true, rank: true },
          nextAiringEpisode: { episode: true, airingAt: true }
        })
      ],
      [
        'Media:MANGA',
        normalizeCatalogSelection('Media:MANGA', {
          title: { romaji: true, userPreferred: true },
          chapters: true
        })
      ],
      ['Character', normalizeCatalogSelection('Character', { name: { full: true }, favourites: true })]
    ]);

    // 1. Multi-root Quick Search with aliases + explicit type argument + omitted `type` field in selection
    const quickSearchQuery = `
      query ($search: String) {
        anime: Page(perPage: 8) {
          results: media(type: ANIME, isAdult: false, search: $search) {
            id
            title { userPreferred }
          }
        }
        manga: Page(perPage: 8) {
          results: media(type: MANGA, isAdult: false, search: $search) {
            id
            title { userPreferred }
            chapters
          }
        }
        characters: Page(perPage: 8) {
          results: characters(search: $search) {
            id
            name { full }
            favourites
          }
        }
      }
    `;
    const quickResults = extractCatalogEntitiesFromGql(
      quickSearchQuery,
      { search: 'Frieren' },
      {
        anime: { results: [{ id: 154587, title: { userPreferred: 'Frieren' } }] },
        manga: { results: [{ id: 118586, title: { userPreferred: 'Sousou no Frieren' }, chapters: null }] },
        characters: { results: [{ id: 176754, name: { full: 'Frieren' }, favourites: 12000 }] }
      },
      activeTrees
    );

    expect(quickResults).toEqual([
      {
        entity: 'Media:ANIME',
        id: 154587,
        data: { title: { userPreferred: 'Frieren' } },
        resolvedPaths: ['title.userPreferred'],
        status: undefined
      },
      {
        entity: 'Media:MANGA',
        id: 118586,
        data: { title: { userPreferred: 'Sousou no Frieren' }, chapters: null },
        resolvedPaths: ['chapters', 'title.userPreferred'],
        status: undefined
      },
      {
        entity: 'Character',
        id: 176754,
        data: { name: { full: 'Frieren' }, favourites: 12000 },
        resolvedPaths: ['favourites', 'name.full'],
        status: undefined
      }
    ]);

    // 2. MediaListCollection(type: $type) traversal + nullable/empty fields + fragments
    const listQuery = `
      fragment MediaFields on Media {
        id
        title { romaji english }
        tags { name rank }
        nextAiringEpisode { episode airingAt }
        ... on Media { genres }
      }
      query ($userId: Int, $type: MediaType) {
        MediaListCollection(userId: $userId, type: $type) {
          lists {
            entries {
              id
              media {
                ...MediaFields
              }
            }
          }
        }
      }
    `;
    const parsedDoc = parseGqlDocument(listQuery);
    expect(parsedDoc.operations[0].fieldName).toBe('MediaListCollection');

    const listResults = extractCatalogEntitiesFromGql(
      listQuery,
      { userId: 42, type: 'ANIME' },
      {
        MediaListCollection: {
          lists: [
            {
              entries: [
                {
                  id: 1,
                  media: {
                    id: 99,
                    title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' },
                    tags: [],
                    nextAiringEpisode: null,
                    genres: ['Action', 'Drama']
                  }
                }
              ]
            }
          ]
        }
      },
      activeTrees
    );

    expect(listResults).toHaveLength(1);
    expect(listResults[0]).toEqual({
      entity: 'Media:ANIME',
      id: 99,
      data: {
        genres: ['Action', 'Drama'],
        nextAiringEpisode: null,
        tags: [],
        title: { english: 'Attack on Titan', romaji: 'Shingeki no Kyojin' }
      },
      resolvedPaths: [
        'genres',
        'nextAiringEpisode.airingAt',
        'nextAiringEpisode.episode',
        'tags.name',
        'tags.rank',
        'title.english',
        'title.romaji'
      ],
      status: undefined
    });
  });

  it('projects subscriber subsets cleanly and prunes removed subfields', () => {
    const subTree = normalizeCatalogSelection('Media:ANIME', { title: { romaji: true }, genres: true });
    const projected = projectRecordToTree<any>(
      16498,
      {
        title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' },
        genres: ['Action'],
        tags: [{ name: 'Gore', rank: 90 }]
      },
      subTree
    );
    expect(projected).toEqual({
      id: 16498,
      title: { romaji: 'Shingeki no Kyojin' },
      genres: ['Action']
    });

    const pruned = pruneDataToTree(
      {
        title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' },
        genres: ['Action'],
        tags: [{ name: 'Gore', rank: 90 }]
      },
      subTree
    );
    expect(pruned).toEqual({
      pruned: true,
      data: {
        title: { romaji: 'Shingeki no Kyojin' },
        genres: ['Action']
      }
    });
  });
});
