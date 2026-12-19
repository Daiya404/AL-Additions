import type {
  AniListClient,
  CatalogEntity,
  GqlInterceptContext,
  GqlInterceptResult
} from '../../types';
import {
  extractMediaSearchStrings,
  extractPersonSearchStrings,
  fuzzyScoreStrings,
  normalizeSearchText,
  type FuzzyMediaItem,
  type FuzzyPersonItem,
  type RankedHit
} from './matcher';

/** Catalog index query functions consumed by the GraphQL search interceptor. */
export interface SearchIndexProvider {
  searchMedia: (
    type: 'ANIME' | 'MANGA',
    query: string,
    vars: Record<string, any>,
    limit: number,
    signal?: AbortSignal
  ) => Promise<RankedHit<FuzzyMediaItem>[]>;
  searchPeople: (
    kind: 'CHARACTER' | 'STAFF',
    query: string,
    limit: number,
    signal?: AbortSignal
  ) => Promise<RankedHit<FuzzyPersonItem>[]>;
}

/** Configuration for `createFuzzySearchGqlInterceptor`. */
export interface SearchInterceptorConfig {
  isMediaEnabled: () => boolean;
  isPeopleEnabled: () => boolean;
  indexes: SearchIndexProvider;
  api: Pick<AniListClient, 'query'>;
  fastQuery?: <T = any>(query: string, variables: Record<string, any>, signal?: AbortSignal) => Promise<T>;
  onLogDebug?: (...args: any[]) => void;
}

interface ParsedPageTarget {
  pageAlias: string;
  pageArgsRaw: string;
  listField: 'media' | 'characters' | 'staff';
  listAlias: string;
  listArgsRaw: string;
  listSelectionBody: string;
  hasPageInfo: boolean;
  pageInfoKey: string;
  entityKind: CatalogEntity;
  searchArgVal?: string;
  hasIdLookup: boolean;
  pageNum: number;
}

interface GqlFieldSpan {
  fieldName: string;
  responseKey: string;
  argsRaw: string;
  bodyStart: number;
  bodyEnd: number;
  bodyText: string;
}

// Lightweight GraphQL scanner helpers below avoid bundling a full GraphQL AST parser
// while preserving comments, block strings, aliases, directives, variables, and fragments.
function skipBalanced(source: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let i = openIdx;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === '#') {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (ch === '"') {
      if (source[i + 1] === '"' && source[i + 2] === '"') {
        const end = source.indexOf('"""', i + 3);
        i = end >= 0 ? end + 3 : len;
      } else {
        i++;
        while (i < len) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === '"') {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function skipWhitespaceAndComments(source: string, start: number): number {
  let i = start;
  const len = source.length;
  while (i < len) {
    if (/\s|,/.test(source[i])) {
      i++;
    } else if (source[i] === '#') {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
    } else {
      break;
    }
  }
  return i;
}

function parseBlockFields(source: string, openBraceIdx: number, closeBraceIdx: number): GqlFieldSpan[] {
  const fields: GqlFieldSpan[] = [];
  let i = openBraceIdx + 1;
  while (i < closeBraceIdx) {
    i = skipWhitespaceAndComments(source, i);
    if (i >= closeBraceIdx) break;

    if (source.startsWith('...', i)) {
      i += 3;
      i = skipWhitespaceAndComments(source, i);
      if (source.startsWith('on', i) && !/[a-zA-Z0-9_]/.test(source[i + 2] || '')) {
        i += 2;
        i = skipWhitespaceAndComments(source, i);
        while (i < closeBraceIdx && /[a-zA-Z0-9_]/.test(source[i])) i++;
        i = skipWhitespaceAndComments(source, i);
      } else {
        while (i < closeBraceIdx && /[a-zA-Z0-9_]/.test(source[i])) i++;
      }
      if (source[i] === '{') {
        const end = skipBalanced(source, i, '{', '}');
        i = end >= 0 ? end + 1 : closeBraceIdx;
      }
      continue;
    }

    if (!/[a-zA-Z_]/.test(source[i])) {
      i++;
      continue;
    }

    let identEnd = i + 1;
    while (identEnd < closeBraceIdx && /[a-zA-Z0-9_]/.test(source[identEnd])) identEnd++;
    const firstIdent = source.slice(i, identEnd);
    i = skipWhitespaceAndComments(source, identEnd);

    let responseKey = firstIdent;
    let fieldName = firstIdent;
    if (source[i] === ':') {
      i = skipWhitespaceAndComments(source, i + 1);
      if (i < closeBraceIdx && /[a-zA-Z_]/.test(source[i])) {
        let nameEnd = i + 1;
        while (nameEnd < closeBraceIdx && /[a-zA-Z0-9_]/.test(source[nameEnd])) nameEnd++;
        fieldName = source.slice(i, nameEnd);
        i = skipWhitespaceAndComments(source, nameEnd);
      }
    }

    let argsRaw = '';
    if (source[i] === '(') {
      const argsEnd = skipBalanced(source, i, '(', ')');
      if (argsEnd < 0) break;
      argsRaw = source.slice(i + 1, argsEnd);
      i = skipWhitespaceAndComments(source, argsEnd + 1);
    }

    while (source[i] === '@') {
      i++;
      while (i < closeBraceIdx && /[a-zA-Z0-9_]/.test(source[i])) i++;
      i = skipWhitespaceAndComments(source, i);
      if (source[i] === '(') {
        const dirEnd = skipBalanced(source, i, '(', ')');
        if (dirEnd < 0) break;
        i = skipWhitespaceAndComments(source, dirEnd + 1);
      }
    }

    if (source[i] === '{') {
      const bodyEnd = skipBalanced(source, i, '{', '}');
      if (bodyEnd < 0) break;
      fields.push({
        fieldName,
        responseKey,
        argsRaw,
        bodyStart: i,
        bodyEnd,
        bodyText: source.slice(i + 1, bodyEnd)
      });
      i = bodyEnd + 1;
    } else {
      fields.push({
        fieldName,
        responseKey,
        argsRaw,
        bodyStart: i,
        bodyEnd: i,
        bodyText: ''
      });
    }
  }
  return fields;
}

function parseArgPairs(argsRaw: string): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  const len = argsRaw.length;
  while (i < len) {
    i = skipWhitespaceAndComments(argsRaw, i);
    if (i >= len) break;
    if (!/[a-zA-Z_]/.test(argsRaw[i])) {
      i++;
      continue;
    }
    let keyEnd = i + 1;
    while (keyEnd < len && /[a-zA-Z0-9_]/.test(argsRaw[keyEnd])) keyEnd++;
    const key = argsRaw.slice(i, keyEnd);
    i = skipWhitespaceAndComments(argsRaw, keyEnd);
    if (argsRaw[i] !== ':') continue;
    i = skipWhitespaceAndComments(argsRaw, i + 1);
    const valStart = i;
    while (i < len) {
      const ch = argsRaw[i];
      if (ch === '"' && argsRaw[i + 1] === '"' && argsRaw[i + 2] === '"') {
        const end = argsRaw.indexOf('"""', i + 3);
        i = end >= 0 ? end + 3 : len;
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < len) {
          if (argsRaw[i] === '\\') {
            i += 2;
            continue;
          }
          if (argsRaw[i] === '"') {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '[') {
        const end = skipBalanced(argsRaw, i, '[', ']');
        i = end >= 0 ? end + 1 : len;
        continue;
      }
      if (ch === '{') {
        const end = skipBalanced(argsRaw, i, '{', '}');
        i = end >= 0 ? end + 1 : len;
        continue;
      }
      if (ch === '(') {
        const end = skipBalanced(argsRaw, i, '(', ')');
        i = end >= 0 ? end + 1 : len;
        continue;
      }
      if (/[\s,]/.test(ch)) break;
      i++;
    }
    out.set(key, argsRaw.slice(valStart, i).trim());
  }
  return out;
}

function resolveStringArg(raw: string | undefined, vars: Record<string, any>): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('$')) {
    const val = vars[raw.slice(1)];
    return typeof val === 'string' ? val : undefined;
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function resolveNumberArg(raw: string | undefined, vars: Record<string, any>): number | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('$')) {
    const rawVal = vars[raw.slice(1)];
    if (rawVal === undefined || rawVal === null || rawVal === '') return undefined;
    const val = Number(rawVal);
    return Number.isFinite(val) && val > 0 ? val : undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function hasConcreteArgValue(raw: string | undefined, vars: Record<string, any>): boolean {
  if (!raw) return false;
  if (raw.startsWith('$')) {
    const v = vars[raw.slice(1)];
    return v !== undefined && v !== null;
  }
  return raw !== 'null';
}

function parseVarDecls(declRaw: string, out: Map<string, string>): void {
  let i = 0;
  const len = declRaw.length;
  while (i < len) {
    i = skipWhitespaceAndComments(declRaw, i);
    if (i >= len) break;
    if (declRaw[i] !== '$') {
      i++;
      continue;
    }
    i++;
    const nameStart = i;
    while (i < len && /[a-zA-Z0-9_]/.test(declRaw[i])) i++;
    const name = declRaw.slice(nameStart, i);
    i = skipWhitespaceAndComments(declRaw, i);
    if (!name || declRaw[i] !== ':') continue;
    i = skipWhitespaceAndComments(declRaw, i + 1);
    const typeStart = i;

    const scanValueExpr = () => {
      while (i < len) {
        const ch = declRaw[i];
        if (ch === '[') {
          const end = skipBalanced(declRaw, i, '[', ']');
          i = end >= 0 ? end + 1 : len;
          continue;
        }
        if (ch === '{') {
          const end = skipBalanced(declRaw, i, '{', '}');
          i = end >= 0 ? end + 1 : len;
          continue;
        }
        if (ch === '"') {
          if (declRaw[i + 1] === '"' && declRaw[i + 2] === '"') {
            const end = declRaw.indexOf('"""', i + 3);
            i = end >= 0 ? end + 3 : len;
          } else {
            i++;
            while (i < len) {
              if (declRaw[i] === '\\') {
                i += 2;
                continue;
              }
              if (declRaw[i] === '"') {
                i++;
                break;
              }
              i++;
            }
          }
          continue;
        }
        if (/[\s,$]/.test(ch)) break;
        i++;
      }
    };

    scanValueExpr();
    while (declRaw[i] === '!') i++;

    const afterType = skipWhitespaceAndComments(declRaw, i);
    if (declRaw[afterType] === '=') {
      i = skipWhitespaceAndComments(declRaw, afterType + 1);
      scanValueExpr();
    }

    const typeExpr = declRaw.slice(typeStart, i).trim();
    if (typeExpr) {
      out.set(name, typeExpr);
    }
  }
}

function parseOperationHeaderAndFragments(query: string): {
  varDecls: Map<string, string>;
  opOpenIdx: number;
  opCloseIdx: number;
  fragmentsText: string;
} | null {
  const varDecls = new Map<string, string>();
  const fragmentChunks: string[] = [];
  let opOpenIdx = -1;
  let opCloseIdx = -1;

  let i = 0;
  const len = query.length;
  while (i < len) {
    i = skipWhitespaceAndComments(query, i);
    if (i >= len) break;

    if (query[i] === '{') {
      const end = skipBalanced(query, i, '{', '}');
      if (end < 0) break;
      if (opOpenIdx < 0) {
        opOpenIdx = i;
        opCloseIdx = end;
      }
      i = end + 1;
      continue;
    }

    if (/[a-zA-Z_]/.test(query[i])) {
      let kwEnd = i + 1;
      while (kwEnd < len && /[a-zA-Z0-9_]/.test(query[kwEnd])) kwEnd++;
      const kw = query.slice(i, kwEnd);
      i = skipWhitespaceAndComments(query, kwEnd);

      if (kw === 'fragment') {
        const brace = query.indexOf('{', i);
        if (brace < 0) break;
        const end = skipBalanced(query, brace, '{', '}');
        if (end < 0) break;
        fragmentChunks.push(`fragment ${query.slice(i, end + 1).trim()}`);
        i = end + 1;
        continue;
      }

      if (kw === 'mutation' || kw === 'subscription') {
        return null;
      }

      if (kw === 'query') {
        if (query[i] && /[a-zA-Z_]/.test(query[i])) {
          while (i < len && /[a-zA-Z0-9_]/.test(query[i])) i++;
          i = skipWhitespaceAndComments(query, i);
        }
        if (query[i] === '(') {
          const endArgs = skipBalanced(query, i, '(', ')');
          if (endArgs < 0) break;
          parseVarDecls(query.slice(i + 1, endArgs), varDecls);
          i = skipWhitespaceAndComments(query, endArgs + 1);
        }
        while (query[i] === '@') {
          i++;
          while (i < len && /[a-zA-Z0-9_]/.test(query[i])) i++;
          i = skipWhitespaceAndComments(query, i);
          if (query[i] === '(') {
            const dEnd = skipBalanced(query, i, '(', ')');
            if (dEnd < 0) break;
            i = skipWhitespaceAndComments(query, dEnd + 1);
          }
        }
        if (query[i] === '{') {
          const end = skipBalanced(query, i, '{', '}');
          if (end < 0) break;
          if (opOpenIdx < 0) {
            opOpenIdx = i;
            opCloseIdx = end;
          }
          i = end + 1;
          continue;
        }
      }
    }
    i++;
  }

  if (opOpenIdx < 0 || opCloseIdx < 0) return null;
  return {
    varDecls,
    opOpenIdx,
    opCloseIdx,
    fragmentsText: fragmentChunks.join('\n')
  };
}

function inferMediaTypeFallback(pageAlias: string): 'ANIME' | 'MANGA' | null {
  if (/anime/i.test(pageAlias)) return 'ANIME';
  if (/manga/i.test(pageAlias)) return 'MANGA';
  if (typeof location !== 'undefined') {
    if (/^\/search\/anime(?:\/|$)/i.test(location.pathname)) return 'ANIME';
    if (/^\/search\/manga(?:\/|$)/i.test(location.pathname)) return 'MANGA';
  }
  return null;
}

// Strips search/id/sort args so hydration (`id_in`) keeps all active browse filters
// (e.g. `genre_in`, `isAdult`, `format_in`) without conflicting search constraints.
function sanitizeHydrationArgs(argsRaw: string, idVarName: string): string {
  const pairs = parseArgPairs(argsRaw);
  const kept: string[] = [`id_in: $${idVarName}`];
  for (const [k, v] of pairs.entries()) {
    if (k === 'search' || k === 'id' || k === 'id_in' || k === 'id_not_in' || k === 'sort') continue;
    kept.push(`${k}: ${v}`);
  }
  return kept.join(', ');
}

function sanitizeProbeArgs(argsRaw: string, probeVarName: string, kind: CatalogEntity): string {
  const pairs = parseArgPairs(argsRaw);
  const sortVal = kind === 'Character' || kind === 'Staff' ? 'FAVOURITES_DESC' : 'POPULARITY_DESC';
  const kept: string[] = [`search: $${probeVarName}`, `sort: ${sortVal}`];
  for (const [k, v] of pairs.entries()) {
    if (k === 'search' || k === 'id' || k === 'id_in' || k === 'id_not_in' || k === 'sort') continue;
    kept.push(`${k}: ${v}`);
  }
  return kept.join(', ');
}

// Picks the longest >= 4-char token from a multi-word query so a single-word typo
// (e.g. "Attack on Ttan") can still probe the remote catalog via an intact word.
function pickIntactProbeWord(searchQuery: string): string | null {
  const tokens = normalizeSearchText(searchQuery)
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (tokens.length < 2) return null;
  let best = '';
  for (const tok of tokens) {
    if (tok.length >= 4 && tok.length > best.length) {
      best = tok;
    }
  }
  return best || null;
}

function buildReferencedQueryVars(
  bodyText: string,
  varDecls: Map<string, string>,
  sourceVars: Record<string, any> | undefined,
  extraDecls: Record<string, { type: string; value: unknown }>
): { opHeader: string; variables: Record<string, any> } {
  const referencedVars = new Set<string>();
  const varRefRe = /\$([a-zA-Z_][a-zA-Z0-9_]*)/g;
  let vm: RegExpExecArray | null;
  while ((vm = varRefRe.exec(bodyText)) !== null) {
    referencedVars.add(vm[1]);
  }

  const opVarDecls: string[] = [];
  const variables: Record<string, any> = {};
  for (const vName of referencedVars) {
    const extra = extraDecls[vName];
    if (extra) {
      opVarDecls.push(`$${vName}: ${extra.type}`);
      variables[vName] = extra.value;
      continue;
    }
    const declType = varDecls.get(vName);
    if (declType) {
      opVarDecls.push(`$${vName}: ${declType}`);
      if (sourceVars && vName in sourceVars) {
        variables[vName] = sourceVars[vName];
      }
    }
  }

  return {
    opHeader: opVarDecls.length > 0 ? `query (${opVarDecls.join(', ')})` : 'query',
    variables
  };
}

// Skip augmentation when AniList already returned a near-full page (>= 16 items)
// containing at least one strong fuzzy match (>= 0.85).
function hasStrongFullPageMatch(
  searchQuery: string,
  items: readonly any[],
  kind: CatalogEntity
): boolean {
  if (items.length < 16) return false;
  let best = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const strs =
      kind === 'Character' || kind === 'Staff'
        ? extractPersonSearchStrings(item)
        : extractMediaSearchStrings(item);
    const s = fuzzyScoreStrings(searchQuery, strs);
    if (s > best) best = s;
  }
  return best >= 0.85;
}

function dedupeAndRankResults(
  searchQuery: string,
  nativeItems: readonly any[],
  hydratedItems: readonly any[],
  candidateOrder: readonly number[],
  kind: CatalogEntity,
  limit: number
): any[] {
  const byId = new Map<number, any>();
  for (const item of hydratedItems) {
    if (item && typeof item.id === 'number') byId.set(item.id, item);
  }
  for (const item of nativeItems) {
    if (item && typeof item.id === 'number' && !byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }

  const orderRank = new Map<number, number>();
  for (let i = 0; i < candidateOrder.length; i++) {
    orderRank.set(candidateOrder[i], candidateOrder.length - i);
  }

  const scored: Array<{ item: any; score: number }> = [];
  for (const item of byId.values()) {
    const strs =
      kind === 'Character' || kind === 'Staff'
        ? extractPersonSearchStrings(item)
        : extractMediaSearchStrings(item);
    const textScore = fuzzyScoreStrings(searchQuery, strs);
    const stat =
      kind === 'Character' || kind === 'Staff'
        ? Number(item.favourites || 0)
        : Number(item.popularity || 0);
    const boost = stat > 0 ? Math.log10(Math.max(10, stat)) * 0.035 : (orderRank.get(item.id) ?? 0) * 0.001;
    scored.push({ item, score: textScore + boost });
  }

  scored.sort((a, b) => b.score - a.score || (a.item.id ?? 0) - (b.item.id ?? 0));
  return scored.slice(0, limit).map((s) => s.item);
}

const MAX_HYDRATE_PER_ROOT = 30;
const MAX_CACHED_CARDS_PER_SHAPE = 250;

/**
 * Creates a `CoreHooks.interceptGql` handler that inspects Browse and multi-root Quick Search
 * `Page` queries, merges local catalog fuzzy hits (plus intact-word probe fallbacks) with
 * native results, and hydrates missing entries via `id_in` using a per-selection-shape LRU cache.
 * @param config Index providers, GraphQL query client, enablement checks, and debug logger.
 * @returns Async GraphQL interceptor callback.
 */
export function createFuzzySearchGqlInterceptor(config: SearchInterceptorConfig) {
  // Per `(entityKind, normalized selection body)` LRU cache avoids re-fetching cards across keystrokes.
  const cardCache = new Map<string, Map<number, any>>();
  // Per-target AbortController map cancels superseded hydrations when the user types faster than network RTT.
  const activeFlights = new Map<string, AbortController>();

  const runSearchQuery = <T = any>(
    query: string,
    variables: Record<string, any>,
    signal?: AbortSignal
  ): Promise<T> => {
    if (config.fastQuery) {
      return config.fastQuery<T>(query, variables, signal);
    }
    return config.api.query<T>(query, variables, { signal });
  };

  const getShapeCache = (entityKind: CatalogEntity, selectionBody: string): Map<number, any> => {
    const key = `${entityKind}:${selectionBody.replace(/\s+/g, '')}`;
    let map = cardCache.get(key);
    if (!map) {
      map = new Map();
      cardCache.set(key, map);
    }
    return map;
  };

  const rememberCards = (cache: Map<number, any>, items: readonly any[]) => {
    for (const item of items) {
      if (!item || typeof item.id !== 'number') continue;
      if (cache.has(item.id)) cache.delete(item.id);
      cache.set(item.id, item);
      while (cache.size > MAX_CACHED_CARDS_PER_SHAPE) {
        cache.delete(cache.keys().next().value as number);
      }
    }
  };

  return async (ctx: GqlInterceptContext): Promise<GqlInterceptResult | void> => {
    if (!ctx.ok || ctx.errors?.length || !ctx.data || typeof ctx.data !== 'object') return;
    if (!config.isMediaEnabled() && !config.isPeopleEnabled()) return;
    // Never re-enter on our own `id_in` hydration queries or direct entity lookups.
    if (ctx.variables?.id_in !== undefined || ctx.variables?.id !== undefined) return;

    const parsedOp = parseOperationHeaderAndFragments(ctx.query);
    if (!parsedOp) return;

    const topFields = parseBlockFields(ctx.query, parsedOp.opOpenIdx, parsedOp.opCloseIdx);
    const targets: ParsedPageTarget[] = [];

    for (const pageField of topFields) {
      if (pageField.fieldName !== 'Page' || pageField.bodyEnd <= pageField.bodyStart) continue;
      const pageArgs = parseArgPairs(pageField.argsRaw);
      const explicitPage = resolveNumberArg(pageArgs.get('page'), ctx.variables);
      const rawVarPage = ctx.variables?.page;
      const varPage =
        rawVarPage !== undefined && rawVarPage !== null && rawVarPage !== '' ? Number(rawVarPage) : NaN;
      const pageNum = explicitPage ?? (Number.isFinite(varPage) && varPage > 0 ? varPage : 1);
      // Only augment page 1 so infinite-scroll page 2+ does not duplicate injected hits.
      if (pageNum !== 1) continue;

      const innerFields = parseBlockFields(ctx.query, pageField.bodyStart, pageField.bodyEnd);
      const pageInfoField = innerFields.find((f) => f.fieldName === 'pageInfo');

      for (const listField of innerFields) {
        if (listField.bodyEnd <= listField.bodyStart) continue;
        if (listField.fieldName !== 'media' && listField.fieldName !== 'characters' && listField.fieldName !== 'staff') {
          continue;
        }

        const listArgs = parseArgPairs(listField.argsRaw);
        const hasIdLookup =
          hasConcreteArgValue(listArgs.get('id'), ctx.variables) ||
          hasConcreteArgValue(listArgs.get('id_in'), ctx.variables);
        if (hasIdLookup) continue;

        const explicitSearch = resolveStringArg(listArgs.get('search'), ctx.variables);
        const searchTerm = explicitSearch ?? (typeof ctx.variables?.search === 'string' ? ctx.variables.search : undefined);
        if (!searchTerm || normalizeSearchText(searchTerm).length < 2) continue;

        if (listField.fieldName === 'media') {
          if (!config.isMediaEnabled()) continue;
          const rawType = resolveStringArg(listArgs.get('type'), ctx.variables);
          const resolvedType =
            rawType === 'ANIME' || rawType === 'MANGA' ? rawType : inferMediaTypeFallback(pageField.responseKey);
          if (!resolvedType) continue;

          targets.push({
            pageAlias: pageField.responseKey,
            pageArgsRaw: pageField.argsRaw,
            listField: 'media',
            listAlias: listField.responseKey,
            listArgsRaw: listField.argsRaw,
            listSelectionBody: listField.bodyText,
            hasPageInfo: Boolean(pageInfoField),
            pageInfoKey: pageInfoField?.responseKey ?? 'pageInfo',
            entityKind: resolvedType === 'ANIME' ? 'Media:ANIME' : 'Media:MANGA',
            searchArgVal: searchTerm,
            hasIdLookup,
            pageNum
          });
        } else if (listField.fieldName === 'characters' || listField.fieldName === 'staff') {
          if (!config.isPeopleEnabled()) continue;
          targets.push({
            pageAlias: pageField.responseKey,
            pageArgsRaw: pageField.argsRaw,
            listField: listField.fieldName,
            listAlias: listField.responseKey,
            listArgsRaw: listField.argsRaw,
            listSelectionBody: listField.bodyText,
            hasPageInfo: Boolean(pageInfoField),
            pageInfoKey: pageInfoField?.responseKey ?? 'pageInfo',
            entityKind: listField.fieldName === 'characters' ? 'Character' : 'Staff',
            searchArgVal: searchTerm,
            hasIdLookup,
            pageNum
          });
        }
      }
    }

    if (targets.length === 0) return;

    const flightKey = targets.map((t) => `${t.entityKind}:${t.pageAlias}`).sort().join('|');
    activeFlights.get(flightKey)?.abort();
    const flightAc = new AbortController();
    activeFlights.set(flightKey, flightAc);
    const onCallerAbort = () => flightAc.abort();
    ctx.signal?.addEventListener('abort', onCallerAbort, { once: true });
    if (ctx.signal?.aborted) flightAc.abort();

    const finishFlight = () => {
      ctx.signal?.removeEventListener('abort', onCallerAbort);
      if (activeFlights.get(flightKey) === flightAc) {
        activeFlights.delete(flightKey);
      }
    };

    try {
      config.onLogDebug?.(
        'Inspecting search targets:',
        targets.map((t) => `${t.entityKind}:${t.pageAlias}("${t.searchArgVal}")`)
      );

      const probeFallbackIds = async (
        t: ParsedPageTarget,
        searchTerm: string,
        existing: Set<number>
      ): Promise<number[]> => {
        if (flightAc.signal.aborted) return [];
        const probeWord = pickIntactProbeWord(searchTerm);
        if (!probeWord) return [];
        const probeVarName = '__alaProbeSearch';
        const probeArgs = sanitizeProbeArgs(t.listArgsRaw, probeVarName, t.entityKind);
        const selection =
          t.entityKind === 'Character' || t.entityKind === 'Staff'
            ? 'id favourites name { full native alternative userPreferred }'
            : 'id popularity title { romaji english native userPreferred } synonyms';
        const selectionBlock = `Page(page: 1, perPage: 50) { items: ${t.listField}(${probeArgs}) { ${selection} } }`;
        const { opHeader, variables } = buildReferencedQueryVars(
          selectionBlock,
          parsedOp.varDecls,
          ctx.variables,
          { [probeVarName]: { type: 'String', value: probeWord } }
        );
        const probeQuery = `${opHeader} {\n${selectionBlock}\n}`;
        try {
          const res = await runSearchQuery<any>(probeQuery, variables, flightAc.signal);
          if (flightAc.signal.aborted) return [];
          const rawItems = Array.isArray(res?.Page?.items) ? res.Page.items : [];
          const scored: Array<{ id: number; score: number }> = [];
          for (const item of rawItems) {
            if (!item || typeof item.id !== 'number' || existing.has(item.id)) continue;
            const strs =
              t.entityKind === 'Character' || t.entityKind === 'Staff'
                ? extractPersonSearchStrings(item)
                : extractMediaSearchStrings(item);
            const s = fuzzyScoreStrings(searchTerm, strs);
            if (s >= 0.54) {
              scored.push({ id: item.id, score: s });
            }
          }
          scored.sort((a, b) => b.score - a.score || a.id - b.id);
          const out = scored.slice(0, 15).map((r) => r.id);
          config.onLogDebug?.(`Probe fallback "${probeWord}" for "${searchTerm}" (${t.entityKind}) ->`, out.length, 'ids');
          return out;
        } catch (err) {
          if (!flightAc.signal.aborted) {
            config.onLogDebug?.('Probe fallback query failed:', err);
          }
          return [];
        }
      };

      interface PendingHydration {
        target: ParsedPageTarget;
        nativeItems: any[];
        candidateIds: number[];
        cachedItems: any[];
        missingIds: number[];
        shapeCache: Map<number, any>;
        idVarName: string;
        aliasKey: string;
      }

      const pending: PendingHydration[] = [];

      for (let i = 0; i < targets.length; i++) {
        if (flightAc.signal.aborted) return;
        const t = targets[i];
        const pageData = ctx.data[t.pageAlias];
        if (!pageData || typeof pageData !== 'object') continue;
        const nativeRaw = pageData[t.listAlias];
        if (!Array.isArray(nativeRaw)) continue;

        const shapeCache = getShapeCache(t.entityKind, t.listSelectionBody);
        rememberCards(shapeCache, nativeRaw);

        const searchTerm = t.searchArgVal!;
        if (hasStrongFullPageMatch(searchTerm, nativeRaw, t.entityKind)) {
          config.onLogDebug?.('Native full-page results strong, skipping:', t.entityKind, searchTerm, 'count:', nativeRaw.length);
          continue;
        }

        const existingIds = new Set(nativeRaw.map((x: any) => x?.id).filter((id: any) => typeof id === 'number'));
        const hits =
          t.entityKind === 'Media:ANIME' || t.entityKind === 'Media:MANGA'
            ? await config.indexes.searchMedia(
                t.entityKind === 'Media:ANIME' ? 'ANIME' : 'MANGA',
                searchTerm,
                ctx.variables,
                MAX_HYDRATE_PER_ROOT,
                flightAc.signal
              )
            : await config.indexes.searchPeople(
                t.entityKind === 'Character' ? 'CHARACTER' : 'STAFF',
                searchTerm,
                MAX_HYDRATE_PER_ROOT,
                flightAc.signal
              );

        if (flightAc.signal.aborted) return;

        const topHits = hits.filter((h) => !existingIds.has(h.id)).slice(0, MAX_HYDRATE_PER_ROOT);
        const candidateIds = topHits.map((h) => h.id);
        let topExtraTextScore = 0;
        for (const h of topHits) {
          const ts = h.textScore ?? h.score;
          if (ts > topExtraTextScore) topExtraTextScore = ts;
        }
        if (candidateIds.length === 0 || (candidateIds.length < 2 && topExtraTextScore < 0.72)) {
          const taken = new Set<number>([...existingIds, ...candidateIds]);
          const extraIds = await probeFallbackIds(t, searchTerm, taken);
          if (flightAc.signal.aborted) return;
          for (const id of extraIds) {
            if (candidateIds.length >= MAX_HYDRATE_PER_ROOT) break;
            candidateIds.push(id);
          }
        }

        if (candidateIds.length === 0) {
          config.onLogDebug?.('No missing fuzzy candidates for:', t.entityKind, searchTerm);
          continue;
        }

        const cachedItems: any[] = [];
        const missingIds: number[] = [];
        for (const id of candidateIds) {
          const hitCard = shapeCache.get(id);
          if (hitCard) cachedItems.push(hitCard);
          else missingIds.push(id);
        }

        config.onLogDebug?.(
          'Queuing augmentation for',
          t.entityKind,
          searchTerm,
          `cached=${cachedItems.length}`,
          `fetch=${missingIds.length}`
        );
        pending.push({
          target: t,
          nativeItems: nativeRaw,
          candidateIds,
          cachedItems,
          missingIds,
          shapeCache,
          idVarName: `__alaFuzzyIds_${i}`,
          aliasKey: `__alaFuzzy_${i}`
        });
      }

      if (pending.length === 0 || flightAc.signal.aborted) return;

      const toFetch = pending.filter((p) => p.missingIds.length > 0);
      let hydratedData: any = null;

      if (toFetch.length > 0) {
        const rootSelections: string[] = [];
        const extraHydrateDecls: Record<string, { type: string; value: unknown }> = {};

        for (const p of toFetch) {
          const filteredArgs = sanitizeHydrationArgs(p.target.listArgsRaw, p.idVarName);
          const argsPart = filteredArgs ? `(${filteredArgs})` : '';
          rootSelections.push(
            `${p.aliasKey}: Page(page: 1, perPage: ${p.missingIds.length}) { items: ${p.target.listField}${argsPart} { ${p.target.listSelectionBody} } }`
          );
          extraHydrateDecls[p.idVarName] = { type: '[Int]', value: p.missingIds };
        }

        const combinedBody = `${rootSelections.join('\n')}\n${parsedOp.fragmentsText}`;
        const { opHeader, variables: hydrateVars } = buildReferencedQueryVars(
          combinedBody,
          parsedOp.varDecls,
          ctx.variables,
          extraHydrateDecls
        );
        const hydrateQuery = `${opHeader} {\n${rootSelections.join('\n')}\n}${
          parsedOp.fragmentsText ? `\n${parsedOp.fragmentsText}` : ''
        }`;

        try {
          hydratedData = await runSearchQuery(hydrateQuery, hydrateVars, flightAc.signal);
        } catch (err) {
          if (flightAc.signal.aborted) return;
          config.onLogDebug?.('Fuzzy hydration query failed:', err);
          if (pending.every((p) => p.cachedItems.length === 0)) return;
        }
      }

      if (flightAc.signal.aborted) return;

      const nextData = { ...ctx.data };
      let changed = false;

      for (const p of pending) {
        const fetchedItems = Array.isArray(hydratedData?.[p.aliasKey]?.items) ? hydratedData[p.aliasKey].items : [];
        if (fetchedItems.length > 0) {
          rememberCards(p.shapeCache, fetchedItems);
        }
        const hydratedItems = [...p.cachedItems, ...fetchedItems];
        if (hydratedItems.length === 0) continue;

        const pageCopy = { ...nextData[p.target.pageAlias] };
        const limit = Math.max(p.nativeItems.length + hydratedItems.length, 20);
        const merged = dedupeAndRankResults(
          p.target.searchArgVal!,
          p.nativeItems,
          hydratedItems,
          p.candidateIds,
          p.target.entityKind,
          limit
        );
        pageCopy[p.target.listAlias] = merged;

        if (p.target.hasPageInfo && pageCopy[p.target.pageInfoKey]) {
          const prevInfo = pageCopy[p.target.pageInfoKey];
          const prevTotal = typeof prevInfo.total === 'number' ? prevInfo.total : 0;
          pageCopy[p.target.pageInfoKey] = {
            ...prevInfo,
            // Force `hasNextPage: false` when native page 1 was empty so AniList's infinite
            // scroll does not request page 2 of an empty remote search.
            ...(p.nativeItems.length === 0 ? { hasNextPage: false } : {}),
            total: Math.max(prevTotal, merged.length)
          };
        }

        nextData[p.target.pageAlias] = pageCopy;
        changed = true;
        config.onLogDebug?.(
          'Augmented search results:',
          p.target.entityKind,
          p.target.searchArgVal,
          `native=${p.nativeItems.length}`,
          `cached=${p.cachedItems.length}`,
          `fetched=${fetchedItems.length}`,
          `merged=${merged.length}`
        );
      }

      if (!changed) return;

      return { data: nextData };
    } finally {
      finishFlight();
    }
  };
}
