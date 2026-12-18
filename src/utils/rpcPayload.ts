/** Denormalized GraphQL payload alongside metadata needed to re-normalize patched results back into AniList Worker RPC format. */
export interface ExtractedRpcData {
  gqlData: any;
  isNormalized: boolean;
  isQuickSearch?: boolean;
  pageKey?: string;
  entityBucket?: string;
  listKey?: string;
}

const OP_SEARCH_CHECK_RE = /\bsearch\s*:/i;

/**
 * Checks whether an RPC query looks like a free-text search eligible for search interceptors.
 * Excludes direct ID lookups (`id` / `id_in`) even when a `search` variable is present.
 * @param query GraphQL query text.
 * @param variables Optional GraphQL variables object.
 * @returns `true` when the request is a search candidate.
 */
export function isSearchCandidateRpc(query: string, variables: Record<string, any> | undefined): boolean {
  if (variables && typeof variables.search === 'string' && variables.search.trim().length >= 2) {
    if (variables.id_in !== undefined || variables.id !== undefined) return false;
    return true;
  }
  return OP_SEARCH_CHECK_RE.test(query);
}

// Skip GraphQL string literals ("..." and block """...""") so delimiters inside strings do not skew brace balancing.
function skipGqlQuoted(source: string, i: number): number {
  if (source[i + 1] === '"' && source[i + 2] === '"') {
    const end = source.indexOf('"""', i + 3);
    return end >= 0 ? end + 3 : source.length;
  }
  i++;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '"') return i + 1;
    i++;
  }
  return source.length;
}

function skipGqlBalanced(source: string, i: number, openCh: string, closeCh: string): number {
  let depth = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (ch === '"') {
      i = skipGqlQuoted(source, i);
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return source.length;
}

const PAGE_CHILD_BUCKET_MAP: Record<string, { entityBucket: string; listKey: string }> = {
  characters: { entityBucket: 'character', listKey: 'characters' },
  staff: { entityBucket: 'staff', listKey: 'staff' },
  users: { entityBucket: 'user', listKey: 'users' },
  studios: { entityBucket: 'studio', listKey: 'studios' },
  media: { entityBucket: 'media', listKey: 'media' }
};

// Walk only direct children of `Page { ... }` (skipping nested selection sets) so e.g. `media { characters { ... } }`
// still resolves as a `media` page rather than `characters`.
function detectPageListShape(query: string): { entityBucket: string; listKey: string } {
  const pageRe = /\bPage\b/g;
  let match: RegExpExecArray | null;
  while ((match = pageRe.exec(query)) !== null) {
    let i = match.index + 4;
    while (i < query.length && /[\s,]/.test(query[i])) i++;
    if (query[i] === '(') i = skipGqlBalanced(query, i, '(', ')');
    while (i < query.length && /[\s,]/.test(query[i])) i++;
    if (query[i] !== '{') continue;

    const closeEnd = skipGqlBalanced(query, i, '{', '}');
    i++;
    while (i < closeEnd - 1) {
      while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
      if (query[i] === '#') {
        while (i < closeEnd - 1 && query[i] !== '\n' && query[i] !== '\r') i++;
        continue;
      }
      if (query.startsWith('...', i)) {
        i += 3;
        continue;
      }
      if (!/[A-Za-z_]/.test(query[i])) {
        i++;
        continue;
      }
      const idStart = i;
      while (i < closeEnd - 1 && /[A-Za-z0-9_]/.test(query[i])) i++;
      let fieldName = query.slice(idStart, i);
      while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
      // Resolve aliased fields (`results: characters`) to the underlying schema field name.
      if (query[i] === ':') {
        i++;
        while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
        const aliasTargetStart = i;
        while (i < closeEnd - 1 && /[A-Za-z0-9_]/.test(query[i])) i++;
        if (i > aliasTargetStart) fieldName = query.slice(aliasTargetStart, i);
        while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
      }
      if (query[i] === '(') {
        i = skipGqlBalanced(query, i, '(', ')');
        while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
      }
      while (query[i] === '@') {
        i++;
        while (i < closeEnd - 1 && /[A-Za-z0-9_]/.test(query[i])) i++;
        while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
        if (query[i] === '(') {
          i = skipGqlBalanced(query, i, '(', ')');
          while (i < closeEnd - 1 && /[\s,]/.test(query[i])) i++;
        }
      }
      if (query[i] === '{') {
        i = skipGqlBalanced(query, i, '{', '}');
      }
      if (PAGE_CHILD_BUCKET_MAP[fieldName]) {
        return PAGE_CHILD_BUCKET_MAP[fieldName];
      }
    }
  }
  return { entityBucket: 'media', listKey: 'media' };
}

const QUICK_SEARCH_ROOT_BUCKET: Record<string, string> = {
  anime: 'media',
  manga: 'media',
  characters: 'character',
  staff: 'staff',
  studios: 'studio',
  users: 'user'
};

/**
 * Extracts standard GraphQL `data` from an AniList Worker RPC response,
 * handling `{ data }`, Normalizr-normalized `{ result, entities }`, and unwrapped root objects.
 * @param result Raw Worker RPC result payload.
 * @param query GraphQL query text used to infer the `Page` list field shape when normalized.
 * @returns Denormalized `gqlData` alongside metadata needed for re-normalization.
 */
export function extractRpcPayloadData(result: any, query: string): ExtractedRpcData {
  if (!result || typeof result !== 'object') {
    return { gqlData: undefined, isNormalized: false };
  }

  if (result.data && typeof result.data === 'object') {
    return { gqlData: result.data, isNormalized: false };
  }

  const entities = result.entities;
  if (entities && typeof entities === 'object') {
    if (entities.page && typeof entities.page === 'object') {
      const pageKey =
        typeof result.result === 'string' && entities.page[result.result]
          ? result.result
          : Object.keys(entities.page)[0];
      const pageObj = pageKey ? entities.page[pageKey] : null;
      if (pageObj && typeof pageObj === 'object') {
        if (Array.isArray(pageObj.pageData)) {
          const { entityBucket, listKey } = detectPageListShape(query);
          const bucketMap =
            entities[entityBucket] && typeof entities[entityBucket] === 'object' ? entities[entityBucket] : {};
          const items: any[] = [];
          for (const ref of pageObj.pageData) {
            const rawId = ref && typeof ref === 'object' ? ref.id : ref;
            const item = bucketMap[rawId] ?? bucketMap[String(rawId)];
            if (item && typeof item === 'object') {
              items.push(item);
            }
          }
          return {
            gqlData: {
              Page: {
                ...(pageObj.pageInfo ? { pageInfo: pageObj.pageInfo } : {}),
                [listKey]: items
              }
            },
            isNormalized: true,
            pageKey,
            entityBucket,
            listKey
          };
        }

        // Quick-search queries alias multiple Page roots (anime, manga, characters, etc.) under one page entry.
        const qsData: Record<string, any> = {};
        let hasQuickSearchRoot = false;
        for (const [rootKey, bucketName] of Object.entries(QUICK_SEARCH_ROOT_BUCKET)) {
          const section = pageObj[rootKey];
          if (section && typeof section === 'object' && Array.isArray(section.results)) {
            hasQuickSearchRoot = true;
            const bucketMap =
              entities[bucketName] && typeof entities[bucketName] === 'object' ? entities[bucketName] : {};
            const items: any[] = [];
            for (const ref of section.results) {
              const rawId = ref && typeof ref === 'object' ? ref.id : ref;
              const item = bucketMap[rawId] ?? bucketMap[String(rawId)];
              if (item && typeof item === 'object') items.push(item);
            }
            qsData[rootKey] = {
              ...(section.pageInfo ? { pageInfo: section.pageInfo } : {}),
              results: items
            };
          }
        }
        if (hasQuickSearchRoot) {
          return {
            gqlData: qsData,
            isNormalized: true,
            isQuickSearch: true,
            pageKey
          };
        }
      }
    }

    const singleId = typeof result.result === 'number' || typeof result.result === 'string' ? result.result : null;
    if (singleId !== null) {
      if (entities.media?.[singleId] || entities.media?.[String(singleId)]) {
        return { gqlData: { Media: entities.media[singleId] ?? entities.media[String(singleId)] }, isNormalized: true };
      }
      if (entities.character?.[singleId] || entities.character?.[String(singleId)]) {
        return { gqlData: { Character: entities.character[singleId] ?? entities.character[String(singleId)] }, isNormalized: true };
      }
      if (entities.staff?.[singleId] || entities.staff?.[String(singleId)]) {
        return { gqlData: { Staff: entities.staff[singleId] ?? entities.staff[String(singleId)] }, isNormalized: true };
      }
    }
  }

  if (
    result.Page ||
    result.Media ||
    result.Character ||
    result.Staff ||
    result.User ||
    result.Studio ||
    result.MediaListCollection ||
    result.anime ||
    result.manga ||
    result.characters ||
    result.staff
  ) {
    return { gqlData: result, isNormalized: false };
  }

  return { gqlData: undefined, isNormalized: false };
}

// Re-normalize nested studio nodes and mediaListEntry objects so Vuex/Normalizr entity lookups stay consistent.
function normalizePatchedItem(item: any, entityBucket: string, entitiesOut: Record<string, any>): any {
  if (!item || typeof item !== 'object') return item;
  if (entityBucket !== 'media') return item;

  let copy: any = null;
  if (item.studios && Array.isArray(item.studios.edges)) {
    const nextStudios = { ...(entitiesOut.studio || {}) };
    const nextEdges = item.studios.edges.map((edge: any) => {
      if (edge?.node && typeof edge.node === 'object' && typeof edge.node.id === 'number') {
        const sid = String(edge.node.id);
        nextStudios[sid] = { ...(nextStudios[sid] || {}), ...edge.node };
        return { ...edge, node: edge.node.id };
      }
      return edge;
    });
    entitiesOut.studio = nextStudios;
    copy = { ...item, studios: { ...item.studios, edges: nextEdges } };
  }

  if (item.mediaListEntry && typeof item.mediaListEntry === 'object' && typeof item.mediaListEntry.id === 'number') {
    const nextEntries = { ...(entitiesOut.listEntry || {}) };
    const eid = String(item.mediaListEntry.id);
    nextEntries[eid] = { ...(nextEntries[eid] || {}), ...item.mediaListEntry };
    entitiesOut.listEntry = nextEntries;
    copy = { ...(copy || item), mediaListEntry: item.mediaListEntry.id };
  }

  return copy || item;
}

/**
 * Re-applies modified GraphQL data onto an AniList RPC result without mutating the original
 * object, preserving normalized `entities` and `{ id, schema }` vs numeric ID references.
 * @param origResult Original Worker RPC result payload.
 * @param patchedData Modified GraphQL `data` payload returned by interceptors.
 * @param meta Metadata previously returned by `extractRpcPayloadData`.
 * @returns Cloned RPC result containing the patched data, or `origResult` if inapplicable.
 */
export function patchRpcResultWithGqlData(
  origResult: any,
  patchedData: any,
  meta: ExtractedRpcData
): any {
  if (!origResult || typeof origResult !== 'object' || !patchedData || typeof patchedData !== 'object') {
    return origResult;
  }

  if (!meta.isNormalized) {
    if (origResult.data && typeof origResult.data === 'object') {
      return { ...origResult, data: patchedData };
    }
    return patchedData;
  }

  if (meta.isQuickSearch && meta.pageKey) {
    const origEntities = origResult.entities || {};
    const origPage = origEntities.page?.[meta.pageKey] || {};
    const nextEntities: Record<string, any> = { ...origEntities };
    const nextPageObj: Record<string, any> = { ...origPage };

    for (const [rootKey, bucketName] of Object.entries(QUICK_SEARCH_ROOT_BUCKET)) {
      const patchedRoot = patchedData[rootKey];
      const origRoot = origPage[rootKey];
      if (!patchedRoot || typeof patchedRoot !== 'object' || !Array.isArray(patchedRoot.results)) continue;

      const firstRef = Array.isArray(origRoot?.results) ? origRoot.results[0] : undefined;
      // Preserve AniList's polymorphic `{ id, schema }` reference wrapper when the original page used one.
      const useSchemaRef = Boolean(firstRef && typeof firstRef === 'object' && 'id' in firstRef && 'schema' in firstRef);
      const nextBucket = { ...(nextEntities[bucketName] || {}) };
      const nextIds: any[] = [];

      for (const rawItem of patchedRoot.results) {
        if (!rawItem || typeof rawItem.id !== 'number') continue;
        const item = normalizePatchedItem(rawItem, bucketName, nextEntities);
        const key = String(item.id);
        const existing = nextBucket[key] && typeof nextBucket[key] === 'object' ? nextBucket[key] : {};
        nextBucket[key] = { ...existing, ...item };
        nextIds.push(useSchemaRef ? { id: item.id, schema: firstRef.schema } : item.id);
      }

      nextEntities[bucketName] = nextBucket;
      nextPageObj[rootKey] = {
        ...(origRoot && typeof origRoot === 'object' ? origRoot : {}),
        ...(patchedRoot.pageInfo ? { pageInfo: patchedRoot.pageInfo } : {}),
        results: nextIds
      };
    }

    return {
      ...origResult,
      entities: {
        ...nextEntities,
        page: {
          ...(origEntities.page || {}),
          [meta.pageKey]: nextPageObj
        }
      }
    };
  }

  if (!meta.pageKey || !meta.entityBucket || !meta.listKey) {
    return origResult;
  }

  const patchedPage = patchedData.Page;
  const patchedItems = patchedPage?.[meta.listKey];
  if (!Array.isArray(patchedItems)) {
    return origResult;
  }

  const origEntities = origResult.entities || {};
  const origPage = origEntities.page?.[meta.pageKey] || {};
  const firstRef = Array.isArray(origPage.pageData) ? origPage.pageData[0] : undefined;
  const useSchemaRef = Boolean(firstRef && typeof firstRef === 'object' && 'id' in firstRef && 'schema' in firstRef);

  const nextEntities: Record<string, any> = { ...origEntities };
  const nextBucket = { ...(nextEntities[meta.entityBucket] || {}) };
  const nextPageData: any[] = [];

  for (const rawItem of patchedItems) {
    if (!rawItem || typeof rawItem.id !== 'number') continue;
    const item = normalizePatchedItem(rawItem, meta.entityBucket, nextEntities);
    const key = String(item.id);
    const existing = nextBucket[key] && typeof nextBucket[key] === 'object' ? nextBucket[key] : {};
    nextBucket[key] = { ...existing, ...item };
    nextPageData.push(useSchemaRef ? { id: item.id, schema: firstRef.schema } : item.id);
  }

  const nextPageObj = {
    ...origPage,
    ...(patchedPage.pageInfo ? { pageInfo: patchedPage.pageInfo } : {}),
    pageData: nextPageData
  };

  nextEntities[meta.entityBucket] = nextBucket;
  nextEntities.page = {
    ...(origEntities.page || {}),
    [meta.pageKey]: nextPageObj
  };

  return {
    ...origResult,
    entities: nextEntities
  };
}
