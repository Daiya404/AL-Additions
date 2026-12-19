import type { CatalogEntity, CatalogSelectionFor, CatalogSchemaMap } from '../types';

/** Recursive boolean/nested map representing selected GraphQL fields for a catalog entity. */
export interface SelectionTree {
  [field: string]: true | SelectionTree;
}

/** Argument value parsed from a GraphQL field call (variable name or scalar literal). */
export interface ParsedArgValue {
  kind: 'var' | 'literal';
  value: unknown;
}

/** Minimal GraphQL AST node retaining field name, alias (`responseKey`), arguments, and child selections. */
export interface ParsedAstNode {
  fieldName: string;
  responseKey: string;
  args: Record<string, ParsedArgValue>;
  children: ParsedAstNode[];
}

/** Parsed GraphQL document containing expanded query operations and named fragments. */
export interface ParsedGqlDocument {
  operations: ParsedAstNode[];
  fragments: Map<string, { typeCondition?: string; children: ParsedAstNode[] }>;
}

/** Normalized entity record harvested from a GraphQL response payload. */
export interface ExtractedCatalogRecord {
  entity: CatalogEntity;
  id: number;
  data: Record<string, unknown>;
  resolvedPaths: string[];
  status?: string;
}

const FUZZY_DATE_SCHEMA: SelectionTree = {
  year: true,
  month: true,
  day: true
};

const MEDIA_BASE_SCHEMA: SelectionTree = {
  id: true,
  idMal: true,
  type: true,
  title: {
    romaji: true,
    english: true,
    native: true,
    userPreferred: true
  },
  synonyms: true,
  genres: true,
  tags: {
    name: true,
    rank: true,
    isMediaSpoiler: true
  },
  format: true,
  status: true,
  countryOfOrigin: true,
  source: true,
  externalLinks: {
    id: true,
    site: true,
    url: true,
    type: true
  },
  popularity: true,
  averageScore: true,
  meanScore: true,
  favourites: true,
  isAdult: true,
  siteUrl: true,
  startDate: FUZZY_DATE_SCHEMA,
  endDate: FUZZY_DATE_SCHEMA,
  coverImage: {
    medium: true,
    large: true,
    extraLarge: true,
    color: true
  },
  bannerImage: true,
  studios: {
    nodes: {
      id: true,
      name: true,
      isAnimationStudio: true
    }
  },
  characters: {
    nodes: {
      id: true,
      name: {
        full: true,
        native: true,
        userPreferred: true
      },
      image: {
        medium: true
      }
    }
  }
};

/** Allowlisted field schemas per `CatalogEntity` used to validate and normalize subscriber selections. */
export const CATALOG_SCHEMAS: Record<CatalogEntity, SelectionTree> = {
  'Media:ANIME': {
    ...MEDIA_BASE_SCHEMA,
    episodes: true,
    duration: true,
    season: true,
    seasonYear: true,
    nextAiringEpisode: {
      episode: true,
      airingAt: true,
      timeUntilAiring: true
    }
  },
  'Media:MANGA': {
    ...MEDIA_BASE_SCHEMA,
    chapters: true,
    volumes: true
  },
  Character: {
    id: true,
    name: {
      first: true,
      middle: true,
      last: true,
      full: true,
      native: true,
      alternative: true,
      alternativeSpoiler: true,
      userPreferred: true
    },
    image: {
      medium: true,
      large: true
    },
    gender: true,
    favourites: true,
    siteUrl: true
  },
  Staff: {
    id: true,
    name: {
      first: true,
      middle: true,
      last: true,
      full: true,
      native: true,
      alternative: true,
      userPreferred: true
    },
    image: {
      medium: true,
      large: true
    },
    languageV2: true,
    primaryOccupations: true,
    gender: true,
    favourites: true,
    siteUrl: true
  },
  User: {
    id: true,
    name: true,
    avatar: {
      medium: true,
      large: true
    },
    siteUrl: true
  },
  Studio: {
    id: true,
    name: true,
    isAnimationStudio: true,
    favourites: true,
    siteUrl: true
  }
};

function cloneSchemaTree(node: SelectionTree): SelectionTree {
  const out: SelectionTree = {};
  for (const key of Object.keys(node).sort()) {
    const val = node[key];
    out[key] = val === true ? true : cloneSchemaTree(val);
  }
  return out;
}

function normalizeNode(
  schema: SelectionTree,
  input: Record<string, unknown>,
  path: string
): SelectionTree {
  const out: SelectionTree = {};
  for (const [key, rawVal] of Object.entries(input)) {
    if (rawVal === undefined || rawVal === false || rawVal === null) continue;
    const schemaVal = schema[key];
    if (!schemaVal) {
      throw new Error(`Invalid catalog field "${path ? `${path}.${key}` : key}"`);
    }
    if (rawVal === true) {
      out[key] = schemaVal === true ? true : cloneSchemaTree(schemaVal);
      continue;
    }
    if (typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      if (schemaVal === true) {
        throw new Error(`Catalog field "${path ? `${path}.${key}` : key}" is scalar and cannot select subfields`);
      }
      const sub = normalizeNode(schemaVal, rawVal as Record<string, unknown>, path ? `${path}.${key}` : key);
      if (Object.keys(sub).length > 0) {
        out[key] = sub;
      }
      continue;
    }
    throw new Error(`Invalid selection value for "${path ? `${path}.${key}` : key}"`);
  }
  return out;
}

/**
 * Validates a catalog selection against `CATALOG_SCHEMAS[entity]`.
 * Expands `true` on nested objects to their full sub-schema, strips `id` (always implied), and throws on invalid fields.
 * @param entity Catalog entity type whose schema validates the selection.
 * @param selection Subscriber field selection object.
 * @returns Normalized selection tree without `id`.
 */
export function normalizeCatalogSelection<K extends CatalogEntity>(
  entity: K,
  selection: CatalogSelectionFor<CatalogSchemaMap[K]>
): SelectionTree {
  const schema = CATALOG_SCHEMAS[entity];
  if (!schema) {
    throw new Error(`Unsupported catalog entity: ${String(entity)}`);
  }
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    throw new Error('Catalog selection must be a plain object');
  }
  const tree = normalizeNode(schema, selection as Record<string, unknown>, '');
  delete tree.id;
  if (Object.keys(tree).length === 0) {
    throw new Error(`Catalog selection for "${entity}" must include at least one field`);
  }
  return tree;
}

/**
 * Lists sorted dot-delimited leaf field paths for a `SelectionTree` (used as bitmask keys).
 * @param tree Selection tree to flatten.
 * @param prefix Dot-path prefix applied during recursion; defaults to `''`.
 * @returns Sorted array of leaf field paths.
 */
export function listSelectionLeafPaths(tree: SelectionTree, prefix = ''): string[] {
  const paths: string[] = [];
  for (const key of Object.keys(tree).sort()) {
    const full = prefix ? `${prefix}.${key}` : key;
    const val = tree[key];
    if (val === true) {
      paths.push(full);
    } else {
      paths.push(...listSelectionLeafPaths(val, full));
    }
  }
  return paths;
}

/**
 * Computes the union of multiple `SelectionTree` instances.
 * @param trees Selection trees to merge.
 * @returns Combined selection tree covering all input fields.
 */
export function mergeSelectionTrees(trees: readonly SelectionTree[]): SelectionTree {
  const merged: SelectionTree = {};
  for (const tree of trees) {
    for (const [key, val] of Object.entries(tree)) {
      const existing = merged[key];
      if (val === true) {
        if (!existing) merged[key] = true;
      } else if (existing && existing !== true) {
        merged[key] = mergeSelectionTrees([existing, val]);
      } else {
        merged[key] = cloneSchemaTree(val);
      }
    }
  }
  return merged;
}

/**
 * Computes the subtree of required fields not yet present in `covered` (for delta backfilling).
 * @param required Desired selection tree.
 * @param covered Selection tree already populated in cache.
 * @returns Missing subtree containing only uncovered fields.
 */
export function diffSelectionTree(required: SelectionTree, covered: SelectionTree): SelectionTree {
  const diff: SelectionTree = {};
  for (const [key, reqVal] of Object.entries(required)) {
    const covVal = covered[key];
    if (!covVal) {
      diff[key] = reqVal === true ? true : cloneSchemaTree(reqVal);
      continue;
    }
    if (reqVal === true) {
      continue;
    }
    if (covVal === true) {
      continue;
    }
    const childDiff = diffSelectionTree(reqVal, covVal);
    if (Object.keys(childDiff).length > 0) {
      diff[key] = childDiff;
    }
  }
  return diff;
}

/**
 * Reconstructs a `SelectionTree` from dot-delimited leaf paths.
 * @param paths Dot-delimited leaf field paths.
 * @returns Equivalent nested selection tree.
 */
export function selectionTreeFromLeafPaths(paths: readonly string[]): SelectionTree {
  const root: SelectionTree = {};
  for (const path of paths) {
    const parts = path.split('.').filter(Boolean);
    if (parts.length === 0) continue;
    let cur: SelectionTree = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (i === parts.length - 1) {
        if (!cur[part]) cur[part] = true;
      } else {
        const existing = cur[part];
        if (!existing || existing === true) {
          cur[part] = {};
        }
        cur = cur[part] as SelectionTree;
      }
    }
  }
  return root;
}

/**
 * Serializes a `SelectionTree` into deterministic GraphQL field syntax.
 * @param tree Selection tree to serialize.
 * @param alwaysInclude Scalar field names prepended before sorted tree fields; defaults to `[]`.
 * @returns Space-delimited GraphQL selection set string.
 */
export function serializeSelectionTree(tree: SelectionTree, alwaysInclude: readonly string[] = []): string {
  const fixed = new Set(alwaysInclude);
  const parts: string[] = [];
  for (const field of alwaysInclude) {
    if (!tree[field] || tree[field] === true) {
      parts.push(field);
    }
  }
  for (const key of Object.keys(tree).sort()) {
    const val = tree[key];
    if (val === true) {
      if (!fixed.has(key)) parts.push(key);
    } else {
      parts.push(`${key} { ${serializeSelectionTree(val)} }`);
    }
  }
  return parts.join(' ');
}

/**
 * Builds a paged AniList GraphQL seeding/delta query; throws for non-seedable entities.
 * @param entity Seedable catalog entity type.
 * @param tree Field selection tree to query.
 * @returns Parameterized GraphQL query string.
 */
export function buildCatalogPageQuery(entity: CatalogEntity, tree: SelectionTree): string {
  switch (entity) {
    case 'Media:ANIME':
    case 'Media:MANGA': {
      const fields = serializeSelectionTree(tree, ['id', 'type', 'status']);
      return `query ($page: Int, $perPage: Int, $type: MediaType, $sort: [MediaSort]) { Page(page: $page, perPage: $perPage) { pageInfo { hasNextPage } media(type: $type, sort: $sort) { ${fields} } } }`;
    }
    case 'Character': {
      const fields = serializeSelectionTree(tree, ['id']);
      return `query ($page: Int, $perPage: Int, $sort: [CharacterSort]) { Page(page: $page, perPage: $perPage) { pageInfo { hasNextPage } characters(sort: $sort) { ${fields} } } }`;
    }
    case 'Staff': {
      const fields = serializeSelectionTree(tree, ['id']);
      return `query ($page: Int, $perPage: Int, $sort: [StaffSort]) { Page(page: $page, perPage: $perPage) { pageInfo { hasNextPage } staff(sort: $sort) { ${fields} } } }`;
    }
    default:
      throw new Error(`Entity "${entity}" does not support paged catalog seeding`);
  }
}

/**
 * Builds an `id_in` batch hydration query covering only the fields in `tree`.
 * @param entity Target catalog entity type.
 * @param tree Field selection tree to request.
 * @returns Parameterized GraphQL query string.
 */
export function buildCatalogHydrateQuery(entity: CatalogEntity, tree: SelectionTree): string {
  switch (entity) {
    case 'Media:ANIME':
    case 'Media:MANGA': {
      const fields = serializeSelectionTree(tree, ['id', 'type', 'status']);
      return `query ($ids: [Int], $perPage: Int, $type: MediaType) { Page(page: 1, perPage: $perPage) { media(id_in: $ids, type: $type) { ${fields} } } }`;
    }
    case 'Character': {
      const fields = serializeSelectionTree(tree, ['id']);
      return `query ($ids: [Int], $perPage: Int) { Page(page: 1, perPage: $perPage) { characters(id_in: $ids) { ${fields} } } }`;
    }
    case 'Staff': {
      const fields = serializeSelectionTree(tree, ['id']);
      return `query ($ids: [Int], $perPage: Int) { Page(page: 1, perPage: $perPage) { staff(id_in: $ids) { ${fields} } } }`;
    }
    case 'User': {
      const fields = serializeSelectionTree(tree, ['id']);
      return `query ($ids: [Int], $perPage: Int) { Page(page: 1, perPage: $perPage) { users(id_in: $ids) { ${fields} } } }`;
    }
    case 'Studio': {
      const fields = serializeSelectionTree(tree, ['id']);
      return `query ($ids: [Int], $perPage: Int) { Page(page: 1, perPage: $perPage) { studios(id_in: $ids) { ${fields} } } }`;
    }
  }
}

interface GqlToken {
  type: 'name' | 'string' | 'number' | 'punct' | 'spread';
  value: string;
}

function tokenizeGraphql(source: string): GqlToken[] {
  const tokens: GqlToken[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    if (/\s|,/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      tokens.push({ type: 'spread', value: '...' });
      i += 3;
      continue;
    }
    if (ch === '"') {
      if (source[i + 1] === '"' && source[i + 2] === '"') {
        const end = source.indexOf('"""', i + 3);
        const val = end >= 0 ? source.slice(i + 3, end) : source.slice(i + 3);
        tokens.push({ type: 'string', value: val });
        i = end >= 0 ? end + 3 : len;
      } else {
        let j = i + 1;
        let out = '';
        while (j < len) {
          const c = source[j];
          if (c === '\\' && j + 1 < len) {
            out += source[j + 1];
            j += 2;
            continue;
          }
          if (c === '"') {
            j++;
            break;
          }
          out += c;
          j++;
        }
        tokens.push({ type: 'string', value: out });
        i = j;
      }
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_]/.test(source[j])) j++;
      tokens.push({ type: 'name', value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9-]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9.eE+-]/.test(source[j])) j++;
      tokens.push({ type: 'number', value: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i++;
  }
  return tokens;
}

/**
 * Parses a GraphQL document into expanded `query` AST trees and named fragments.
 * Mutations and subscriptions are ignored so passive catalog harvesting never reads write payloads.
 * @param query Raw GraphQL document string.
 * @returns Parsed query root operations and fragment map.
 */
export function parseGqlDocument(query: string): ParsedGqlDocument {
  const operations: ParsedAstNode[] = [];
  const fragments = new Map<string, { typeCondition?: string; children: ParsedAstNode[] }>();
  if (typeof query !== 'string' || !query.trim()) {
    return { operations, fragments };
  }

  const tokens = tokenizeGraphql(query);
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset];
  const next = () => tokens[pos++];

  const skipGroup = (open: string, close: string) => {
    let depth = 0;
    while (pos < tokens.length) {
      const t = next();
      if (t.type === 'punct' && t.value === open) depth++;
      else if (t.type === 'punct' && t.value === close) {
        depth--;
        if (depth <= 0) return;
      }
    }
  };

  const skipDirectives = () => {
    while (peek()?.type === 'punct' && peek()!.value === '@') {
      next();
      if (peek()?.type === 'name') next();
      if (peek()?.type === 'punct' && peek()!.value === '(') skipGroup('(', ')');
    }
  };

  const parseValue = (): ParsedArgValue => {
    const t = peek();
    if (!t) return { kind: 'literal', value: undefined };
    if (t.type === 'punct' && t.value === '$') {
      next();
      const name = next()?.value || '';
      return { kind: 'var', value: name };
    }
    if (t.type === 'punct' && t.value === '[') {
      skipGroup('[', ']');
      return { kind: 'literal', value: undefined };
    }
    if (t.type === 'punct' && t.value === '{') {
      skipGroup('{', '}');
      return { kind: 'literal', value: undefined };
    }
    next();
    if (t.type === 'string') return { kind: 'literal', value: t.value };
    if (t.type === 'number') {
      const n = Number(t.value);
      return { kind: 'literal', value: Number.isFinite(n) ? n : t.value };
    }
    if (t.type === 'name') {
      if (t.value === 'true') return { kind: 'literal', value: true };
      if (t.value === 'false') return { kind: 'literal', value: false };
      if (t.value === 'null') return { kind: 'literal', value: null };
      return { kind: 'literal', value: t.value };
    }
    return { kind: 'literal', value: undefined };
  };

  const parseArgs = (): Record<string, ParsedArgValue> => {
    const args: Record<string, ParsedArgValue> = {};
    if (peek()?.type !== 'punct' || peek()!.value !== '(') return args;
    next();
    while (pos < tokens.length) {
      const cur = peek();
      if (!cur) break;
      if (cur.type === 'punct' && cur.value === ')') {
        next();
        break;
      }
      if (cur.type !== 'name') {
        next();
        continue;
      }
      const key = next()!.value;
      if (peek()?.type === 'punct' && peek()!.value === ':') {
        next();
        args[key] = parseValue();
      }
    }
    return args;
  };

  interface RawSelection {
    nodes: ParsedAstNode[];
    spreads: string[];
  }

  const parseSelectionSet = (): RawSelection => {
    const result: RawSelection = { nodes: [], spreads: [] };
    if (peek()?.type !== 'punct' || peek()!.value !== '{') return result;
    next();

    while (pos < tokens.length) {
      const cur = peek();
      if (!cur) break;
      if (cur.type === 'punct' && cur.value === '}') {
        next();
        break;
      }
      if (cur.type === 'spread') {
        next();
        if (peek()?.type === 'name' && peek()!.value === 'on') {
          next();
          if (peek()?.type === 'name') next();
          skipDirectives();
          if (peek()?.type === 'punct' && peek()!.value === '{') {
            const inner = parseSelectionSet();
            result.nodes.push(...inner.nodes);
            result.spreads.push(...inner.spreads);
          }
        } else if (peek()?.type === 'punct' && peek()!.value === '{') {
          const inner = parseSelectionSet();
          result.nodes.push(...inner.nodes);
          result.spreads.push(...inner.spreads);
        } else if (peek()?.type === 'name') {
          const fragName = next()!.value;
          skipDirectives();
          result.spreads.push(fragName);
        }
        continue;
      }
      if (cur.type !== 'name') {
        next();
        continue;
      }

      const firstIdent = next()!.value;
      let responseKey = firstIdent;
      let fieldName = firstIdent;
      if (peek()?.type === 'punct' && peek()!.value === ':') {
        next();
        if (peek()?.type === 'name') {
          fieldName = next()!.value;
        }
      }
      const args = parseArgs();
      skipDirectives();

      let children: ParsedAstNode[] = [];
      let childSpreads: string[] = [];
      if (peek()?.type === 'punct' && peek()!.value === '{') {
        const inner = parseSelectionSet();
        children = inner.nodes;
        childSpreads = inner.spreads;
      }

      const node: ParsedAstNode = { fieldName, responseKey, args, children };
      if (childSpreads.length > 0) {
        (node as any)._spreads = childSpreads;
      }
      result.nodes.push(node);
    }

    return result;
  };

  const rawFragments = new Map<string, { typeCondition?: string; raw: RawSelection }>();
  const rawOperations: RawSelection[] = [];

  while (pos < tokens.length) {
    const cur = peek();
    if (!cur) break;
    if (cur.type === 'punct' && cur.value === '{') {
      rawOperations.push(parseSelectionSet());
      continue;
    }
    if (cur.type === 'name' && cur.value === 'fragment') {
      next();
      const fragName = peek()?.type === 'name' ? next()!.value : '';
      let typeCondition: string | undefined;
      if (peek()?.type === 'name' && peek()!.value === 'on') {
        next();
        if (peek()?.type === 'name') typeCondition = next()!.value;
      }
      skipDirectives();
      if (fragName && peek()?.type === 'punct' && peek()!.value === '{') {
        rawFragments.set(fragName, { typeCondition, raw: parseSelectionSet() });
      }
      continue;
    }
    if (
      cur.type === 'name' &&
      (cur.value === 'query' || cur.value === 'mutation' || cur.value === 'subscription')
    ) {
      const opType = next()!.value;
      if (peek()?.type === 'name') next();
      if (peek()?.type === 'punct' && peek()!.value === '(') skipGroup('(', ')');
      skipDirectives();
      if (peek()?.type === 'punct' && peek()!.value === '{') {
        const sel = parseSelectionSet();
        // Only harvest query roots; mutations/subscriptions can return partial or stale projections.
        if (opType === 'query') rawOperations.push(sel);
      }
      continue;
    }
    next();
  }

  const expandRaw = (raw: RawSelection, visited: Set<string>): ParsedAstNode[] => {
    const expandChildren = (nodes: ParsedAstNode[]): ParsedAstNode[] =>
      nodes.map((node) => {
        const spreads: string[] | undefined = (node as any)._spreads;
        const expandedChildren = expandChildren(node.children);
        if (spreads) {
          for (const fname of spreads) {
            if (visited.has(fname)) continue;
            const frag = rawFragments.get(fname);
            if (!frag) continue;
            visited.add(fname);
            expandedChildren.push(...expandRaw(frag.raw, visited));
            visited.delete(fname);
          }
        }
        return {
          fieldName: node.fieldName,
          responseKey: node.responseKey,
          args: node.args,
          children: expandedChildren
        };
      });

    const out = expandChildren(raw.nodes);
    for (const fname of raw.spreads) {
      if (visited.has(fname)) continue;
      const frag = rawFragments.get(fname);
      if (!frag) continue;
      visited.add(fname);
      out.push(...expandRaw(frag.raw, visited));
      visited.delete(fname);
    }
    return out;
  };

  for (const [fname, frag] of rawFragments.entries()) {
    fragments.set(fname, {
      typeCondition: frag.typeCondition,
      children: expandRaw(frag.raw, new Set([fname]))
    });
  }
  for (const rawOp of rawOperations) {
    operations.push(...expandRaw(rawOp, new Set()));
  }

  return { operations, fragments };
}

function resolveArgValue(
  arg: ParsedArgValue | undefined,
  variables: Record<string, unknown> | undefined
): unknown {
  if (!arg) return undefined;
  if (arg.kind === 'var') {
    return variables && typeof arg.value === 'string' ? variables[arg.value] : undefined;
  }
  return arg.value;
}

function findChildAst(node: ParsedAstNode, fieldName: string): ParsedAstNode | null {
  for (const child of node.children) {
    if (child.fieldName === fieldName) return child;
  }
  return null;
}

function findMatchingChildren(node: ParsedAstNode, fieldName: string): ParsedAstNode[] {
  const out: ParsedAstNode[] = [];
  for (const child of node.children) {
    if (child.fieldName === fieldName) out.push(child);
  }
  return out;
}

function mergeExtractedValue(target: Record<string, unknown>, key: string, value: unknown): void {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    target[key] &&
    typeof target[key] === 'object' &&
    !Array.isArray(target[key])
  ) {
    Object.assign(target[key] as Record<string, unknown>, value);
    return;
  }
  target[key] = value;
}

function extractNodeAgainstTree(
  rawObj: Record<string, unknown>,
  astNode: ParsedAstNode,
  activeTree: SelectionTree,
  prefix = ''
): { data: Record<string, unknown>; resolvedPaths: string[] } {
  const out: Record<string, unknown> = {};
  const resolvedPaths: string[] = [];

  for (const key of Object.keys(activeTree)) {
    const activeVal = activeTree[key];
    const matchingAsts = findMatchingChildren(astNode, key);
    if (matchingAsts.length === 0) continue;

    for (const childAst of matchingAsts) {
      const jsonVal = rawObj[childAst.responseKey];
      if (jsonVal === undefined) continue;
      const fullPath = prefix ? `${prefix}.${key}` : key;

      if (activeVal === true) {
        out[key] = jsonVal;
        resolvedPaths.push(fullPath);
        continue;
      }

      if (jsonVal === null) {
        out[key] = null;
        resolvedPaths.push(...listSelectionLeafPaths(activeVal, fullPath));
        continue;
      }

      if (Array.isArray(jsonVal)) {
        const leafPaths = listSelectionLeafPaths(activeVal, fullPath);
        const mappedArr = jsonVal.map((item) => {
          if (!item || typeof item !== 'object') return item;
          return extractNodeAgainstTree(item as Record<string, unknown>, childAst, activeVal, fullPath).data;
        });
        out[key] = mappedArr;
        resolvedPaths.push(...leafPaths);
        continue;
      }

      if (typeof jsonVal === 'object') {
        const nested = extractNodeAgainstTree(
          jsonVal as Record<string, unknown>,
          childAst,
          activeVal,
          fullPath
        );
        mergeExtractedValue(out, key, nested.data);
        resolvedPaths.push(...nested.resolvedPaths);
      }
    }
  }

  return { data: out, resolvedPaths };
}

function isMediaType(val: unknown): val is 'ANIME' | 'MANGA' {
  return val === 'ANIME' || val === 'MANGA';
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function recordIfEntity(
  item: Record<string, unknown>,
  entity: CatalogEntity,
  astNode: ParsedAstNode,
  activeTrees: ReadonlyMap<CatalogEntity, SelectionTree>,
  results: ExtractedCatalogRecord[]
): void {
  const id = typeof item.id === 'number' && Number.isSafeInteger(item.id) && item.id > 0 ? item.id : null;
  if (!id) return;
  const activeTree = activeTrees.get(entity);
  if (!activeTree) return;
  const { data, resolvedPaths } = extractNodeAgainstTree(item, astNode, activeTree);
  if (resolvedPaths.length === 0) return;
  results.push({
    entity,
    id,
    data,
    resolvedPaths: [...new Set(resolvedPaths)].sort(),
    status: typeof item.status === 'string' ? item.status : undefined
  });
}

function visitEntityValue(
  rawVal: unknown,
  astNode: ParsedAstNode,
  activeTrees: ReadonlyMap<CatalogEntity, SelectionTree>,
  variables: Record<string, unknown> | undefined,
  inheritedMediaType: 'ANIME' | 'MANGA' | undefined,
  results: ExtractedCatalogRecord[]
): void {
  if (rawVal == null) return;

  const argTypeRaw = resolveArgValue(astNode.args.type, variables);
  const nextMediaType = isMediaType(argTypeRaw) ? argTypeRaw : inheritedMediaType;

  if (Array.isArray(rawVal)) {
    for (const item of rawVal) {
      visitEntityValue(item, astNode, activeTrees, variables, nextMediaType, results);
    }
    return;
  }

  if (!isPlainRecord(rawVal)) return;

  const field = astNode.fieldName;

  if (field === 'Media' || field === 'media') {
    // Relay-style media connections (e.g. Media.relations.nodes) wrap items in `.nodes`.
    if (Array.isArray(rawVal.nodes)) {
      const nodesAst = findChildAst(astNode, 'nodes');
      if (nodesAst) {
        visitEntityValue(rawVal.nodes, nodesAst, activeTrees, variables, nextMediaType, results);
      }
      return;
    }
    const rawType = typeof rawVal.type === 'string' ? rawVal.type.toUpperCase() : undefined;
    const resolvedMediaType = isMediaType(rawType) ? rawType : nextMediaType;
    if (resolvedMediaType) {
      recordIfEntity(rawVal, `Media:${resolvedMediaType}`, astNode, activeTrees, results);
    }
  } else if (field === 'Character' || field === 'characters') {
    if (Array.isArray(rawVal.nodes)) {
      const nodesAst = findChildAst(astNode, 'nodes');
      if (nodesAst) {
        visitEntityValue(rawVal.nodes, nodesAst, activeTrees, variables, nextMediaType, results);
      }
      return;
    }
    recordIfEntity(rawVal, 'Character', astNode, activeTrees, results);
  } else if (field === 'Staff' || field === 'staff') {
    if (Array.isArray(rawVal.nodes)) {
      const nodesAst = findChildAst(astNode, 'nodes');
      if (nodesAst) {
        visitEntityValue(rawVal.nodes, nodesAst, activeTrees, variables, nextMediaType, results);
      }
      return;
    }
    recordIfEntity(rawVal, 'Staff', astNode, activeTrees, results);
  } else if (field === 'User' || field === 'users') {
    recordIfEntity(rawVal, 'User', astNode, activeTrees, results);
  } else if (field === 'Studio' || field === 'studios') {
    if (Array.isArray(rawVal.nodes)) {
      const nodesAst = findChildAst(astNode, 'nodes');
      if (nodesAst) {
        visitEntityValue(rawVal.nodes, nodesAst, activeTrees, variables, nextMediaType, results);
      }
      return;
    }
    recordIfEntity(rawVal, 'Studio', astNode, activeTrees, results);
  }

  for (const childAst of astNode.children) {
    const childVal = rawVal[childAst.responseKey];
    if (childVal !== undefined && childVal !== null) {
      visitEntityValue(childVal, childAst, activeTrees, variables, nextMediaType, results);
    }
  }
}

/**
 * Walks a GraphQL query AST and its JSON response together to extract matching entity records
 * along with the exact schema leaf paths present in the response.
 * @param query Executed GraphQL query string.
 * @param variables Query variables used to resolve field arguments such as `type`.
 * @param data Response `data` payload object.
 * @param activeTrees Active selection trees keyed by catalog entity.
 * @returns Extracted records with normalized data and resolved leaf paths.
 */
export function extractCatalogEntitiesFromGql(
  query: string,
  variables: Record<string, unknown> | undefined,
  data: unknown,
  activeTrees: ReadonlyMap<CatalogEntity, SelectionTree>
): ExtractedCatalogRecord[] {
  if (!isPlainRecord(data) || activeTrees.size === 0) return [];
  const parsed = parseGqlDocument(query);
  if (parsed.operations.length === 0) return [];

  const results: ExtractedCatalogRecord[] = [];
  for (const rootAst of parsed.operations) {
    const rootVal = data[rootAst.responseKey];
    if (rootVal !== undefined && rootVal !== null) {
      visitEntityValue(rootVal, rootAst, activeTrees, variables, undefined, results);
    }
  }
  return results;
}

/**
 * Projects a stored row record onto a selection tree, shallow-cloning objects/arrays to isolate subscribers.
 * @param id Entity numeric ID attached to the projected object.
 * @param data Full stored entity payload.
 * @param tree Selection tree defining fields to include.
 * @returns Projected copy containing `id` and requested fields.
 */
export function projectRecordToTree<T = Record<string, unknown>>(
  id: number,
  data: Record<string, unknown>,
  tree: SelectionTree
): T {
  const projectObj = (src: Record<string, unknown>, subTree: SelectionTree): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(subTree)) {
      if (!(key in src)) continue;
      const val = src[key];
      const spec = subTree[key];
      if (spec === true || val === null || val === undefined) {
        out[key] = Array.isArray(val) ? val.map((el) => (isPlainRecord(el) ? { ...el } : el)) : isPlainRecord(val) ? { ...val } : val;
        continue;
      }
      if (Array.isArray(val)) {
        out[key] = val.map((item) => (isPlainRecord(item) ? projectObj(item, spec) : item));
        continue;
      }
      if (isPlainRecord(val)) {
        out[key] = projectObj(val, spec);
      }
    }
    return out;
  };

  const projected = projectObj(data, tree);
  projected.id = id;
  return projected as T;
}

/**
 * Strips fields outside `activeTree` from stored row data during compaction.
 * @param data Stored entity payload to prune.
 * @param activeTree Union of currently subscribed field selections.
 * @returns Pruned payload and whether any fields were removed.
 */
export function pruneDataToTree(
  data: Record<string, unknown>,
  activeTree: SelectionTree
): { data: Record<string, unknown>; pruned: boolean } {
  let pruned = false;

  const pruneObj = (src: Record<string, unknown>, specTree: SelectionTree): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      const spec = specTree[key];
      if (!spec) {
        pruned = true;
        continue;
      }
      const val = src[key];
      if (spec === true || val === null || val === undefined) {
        out[key] = val;
        continue;
      }
      if (Array.isArray(val)) {
        out[key] = val.map((item) => (isPlainRecord(item) ? pruneObj(item, spec) : item));
        continue;
      }
      if (isPlainRecord(val)) {
        out[key] = pruneObj(val, spec);
        continue;
      }
      out[key] = val;
    }
    return out;
  };

  const next = pruneObj(data, activeTree);
  return { data: next, pruned };
}
