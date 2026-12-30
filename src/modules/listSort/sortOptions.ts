export type SortDirection = 'asc' | 'desc';

/** AniList fuzzy date shape used by list entry and media date fields. */
export interface FuzzyDateLike {
  year?: number | null;
  month?: number | null;
  day?: number | null;
}

/** Normalized record passed to sort value extractors and custom comparators. */
export interface SortEntryRecord {
  id: number | string;
  entry: Record<string, any>;
  media: Record<string, any>;
  title: string;
}

/** Declarative specification for an AniList list sort dropdown option. */
export interface SortOptionDef {
  /** Unique sort key written to AniList's `sort` / `entrySort` state. */
  key: string;
  /** Label displayed in the Sort dropdown menu. */
  label: string;
  /** When true, delegates sorting to AniList's built-in `listEntries` implementation. */
  native?: boolean;
  /** Built-in AniList sort key used when falling back on module teardown. */
  baseKey?: string;
  /** Sort direction applied to `getValue` (defaults to `asc`). */
  direction?: SortDirection;
  /** When true, requires AniList's lazy `extras` payload before values are populated. */
  needsExtras?: boolean;
  /** Extracts the primary comparable field value for single-field sorts. */
  getValue?: (record: SortEntryRecord) => string | number | null | undefined;
  /** Custom comparator for multi-field or derived sorts; tie-breaks by title asc then index. */
  compare?: (a: SortEntryRecord, b: SortEntryRecord) => number;
}

/** Extensible registry managing available list sort options and dropdown label mappings. */
export interface SortOptionRegistry {
  register: (def: SortOptionDef) => void;
  get: (key: string) => SortOptionDef | undefined;
  all: () => SortOptionDef[];
  /** One dropdown item per field; the field holding `currentKey` maps to that exact key. */
  buildDropdownMap: (currentKey?: string) => Record<string, string>;
  /** Opposite-direction key for `key`, or `undefined` when there is none. */
  getToggleKey: (key: string) => string | undefined;
  isKnown: (key: string) => boolean;
  getFallbackKey: (key: string) => string;
}

/**
 * Converts an AniList fuzzy date into a sortable `YYYYMMDD` integer matching AniList's own logic.
 * @param date Fuzzy date object or nullish value.
 * @returns Numeric date key, or `0` when missing.
 */
export function fuzzyDateToNumber(date: FuzzyDateLike | null | undefined): number {
  if (!date) return 0;
  const month = date.month || 0;
  const day = date.day || 0;
  const mm = month < 10 ? `0${month}` : `${month}`;
  const dd = day < 10 ? `0${day}` : `${day}`;
  return parseInt(`${date.year || 0}${mm}${dd}`, 10);
}

/**
 * Reads a dot-separated property path from a possibly nested object without mutating it.
 * @param obj Root object to traverse.
 * @param path Dot-separated field path (for example `media.popularity`).
 * @returns Resolved property value, or `undefined` if any segment is missing.
 */
export function getNestedValue(obj: Record<string, any> | null | undefined, path: string): unknown {
  if (!obj || !path) return undefined;
  const parts = path.split('.');
  let current: any = obj;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function readComparableField(entry: Record<string, any>, media: Record<string, any>, spec: string): string | number | null | undefined {
  const isDate = spec.endsWith(':date');
  const rawPath = isDate ? spec.slice(0, -5) : spec;
  const value = rawPath.startsWith('media.')
    ? getNestedValue(media, rawPath.slice(6))
    : getNestedValue(entry, rawPath);
  if (isDate) return fuzzyDateToNumber(value as FuzzyDateLike | null | undefined);
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number') {
    return value;
  }
  return undefined;
}

function createFieldPair(config: {
  baseKey: string;
  baseLabel: string;
  needsExtras?: boolean;
}): [SortOptionDef, SortOptionDef] {
  const { baseKey, baseLabel, needsExtras } = config;
  return [
    {
      key: baseKey,
      label: `${baseLabel} ▼`,
      native: true,
      baseKey,
      direction: 'desc',
      needsExtras
    },
    {
      key: `${baseKey}:asc`,
      label: `${baseLabel} ▲`,
      native: false,
      baseKey,
      direction: 'asc',
      needsExtras,
      getValue: (record) => readComparableField(record.entry, record.media, baseKey)
    }
  ];
}

/** Built-in AniList sort options paired with their opposite direction variants. */
export const BUILT_IN_SORT_OPTIONS: readonly SortOptionDef[] = [
  {
    key: 'title',
    label: 'Title ▲',
    native: true,
    baseKey: 'title',
    direction: 'asc'
  },
  {
    key: 'title:desc',
    label: 'Title ▼',
    native: false,
    baseKey: 'title',
    direction: 'desc',
    getValue: (record) => record.title
  },
  ...createFieldPair({ baseKey: 'score', baseLabel: 'Score' }),
  ...createFieldPair({ baseKey: 'progress', baseLabel: 'Progress' }),
  ...createFieldPair({ baseKey: 'updatedAt', baseLabel: 'Last Updated' }),
  ...createFieldPair({ baseKey: 'id', baseLabel: 'Last Added' }),
  ...createFieldPair({ baseKey: 'startedAt:date', baseLabel: 'Start Date', needsExtras: true }),
  ...createFieldPair({ baseKey: 'completedAt:date', baseLabel: 'Completed Date', needsExtras: true }),
  ...createFieldPair({ baseKey: 'media.startDate:date', baseLabel: 'Release Date', needsExtras: true }),
  ...createFieldPair({ baseKey: 'media.weightedScore', baseLabel: 'Weighted Score', needsExtras: true }),
  ...createFieldPair({ baseKey: 'media.popularity', baseLabel: 'Popularity', needsExtras: true })
];

/**
 * Creates a mutable registry of sort option definitions preserving insertion order.
 * New custom sort options can be appended via `register()` without modifying hook logic.
 * @param initialDefs Initial definitions to seed the registry with.
 * @returns Registry instance for lookup, dropdown construction, and fallback resolution.
 */
export function createSortRegistry(initialDefs: readonly SortOptionDef[] = BUILT_IN_SORT_OPTIONS): SortOptionRegistry {
  // A Map keeps insertion order, and replacing a key keeps its position.
  const defs = new Map<string, SortOptionDef>();

  const register = (def: SortOptionDef): void => {
    defs.set(def.key, def);
  };

  for (const def of initialDefs) {
    register(def);
  }

  // Direction variants share a label once the trailing arrow is removed.
  const fieldLabel = (def: SortOptionDef): string => def.label.replace(/\s*[▲▼]$/, '');

  return {
    register,
    get: (key) => defs.get(key),
    all: () => Array.from(defs.values()),
    buildDropdownMap: (currentKey) => {
      const map: Record<string, string> = {};
      const current = currentKey ? defs.get(currentKey) : undefined;
      for (const def of defs.values()) {
        const label = fieldLabel(def);
        // The first (native) variant is a field's default direction.
        if (!(label in map)) map[label] = def.key;
        if (current === def) map[label] = def.key;
      }
      return map;
    },
    getToggleKey: (key) => {
      const def = defs.get(key);
      if (!def) return undefined;
      const label = fieldLabel(def);
      return Array.from(defs.values()).find((other) => other.key !== key && fieldLabel(other) === label)?.key;
    },
    isKnown: (key) => defs.has(key),
    getFallbackKey: (key) => {
      const def = defs.get(key);
      if (!def) return 'title';
      return def.native ? def.key : def.baseKey || 'title';
    }
  };
}

function compareScalar(a: string | number | null | undefined, b: string | number | null | undefined, dir: SortDirection): number {
  const aMissing = a === null || a === undefined || (typeof a === 'number' && Number.isNaN(a));
  const bMissing = b === null || b === undefined || (typeof b === 'number' && Number.isNaN(b));
  // Keep null/undefined values at the end in both directions to match Lodash orderBy.
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;

  let cmp = 0;
  if (a < b) cmp = -1;
  else if (a > b) cmp = 1;
  return dir === 'desc' ? -cmp : cmp;
}

function readTitle(media: Record<string, any> | null | undefined): string {
  const raw = media?.title?.userPreferred ?? media?.title?.romaji ?? media?.title?.english ?? media?.title?.native;
  return typeof raw === 'string' ? raw.toLowerCase() : '';
}

function resolveEntity(entryOrId: any, store: any): { entry: Record<string, any>; media: Record<string, any> } {
  const entities = store?.state?.entities;
  const entry =
    entryOrId && typeof entryOrId === 'object'
      ? entryOrId
      : entities?.listEntry?.[entryOrId] ?? store?.getters?.entity?.('listEntry', entryOrId) ?? {};
  const mediaRef = entry?.media;
  const media =
    mediaRef && typeof mediaRef === 'object'
      ? mediaRef
      : entities?.media?.[mediaRef] ?? store?.getters?.entity?.('media', mediaRef) ?? {};
  return { entry, media };
}

/**
 * Sorts a list section's filtered entries according to a custom `SortOptionDef`.
 * Constructs the output with `pageArrayCtor` when supplied to preserve Firefox Xray Vue reactivity.
 * @param entryIds Filtered list entry IDs (or raw entry objects in unit tests).
 * @param def Non-native sort option definition to apply.
 * @param store AniList Vuex store holding normalized `listEntry` and `media` entities.
 * @param pageArrayCtor Optional page-realm `Array` constructor for cross-compartment safety.
 * @returns Newly sorted array of entry IDs.
 */
export function sortEntryIds(
  entryIds: readonly any[],
  def: SortOptionDef,
  store: any,
  pageArrayCtor?: ArrayConstructor
): any[] {
  const rows: Array<{
    record: SortEntryRecord;
    value: string | number | null | undefined;
    index: number;
  }> = new Array(entryIds.length);

  for (let i = 0; i < entryIds.length; i++) {
    const id = entryIds[i];
    const { entry, media } = resolveEntity(id, store);
    const record: SortEntryRecord = {
      id,
      entry,
      media,
      title: readTitle(media)
    };
    rows[i] = {
      record,
      value: def.getValue ? def.getValue(record) : undefined,
      index: i
    };
  }

  const direction: SortDirection = def.direction ?? 'asc';
  rows.sort((a, b) => {
    let cmp = 0;
    if (def.compare) {
      cmp = def.compare(a.record, b.record);
    } else if (def.getValue) {
      cmp = compareScalar(a.value, b.value, direction);
    }
    if (cmp !== 0) return cmp;
    if (def.key !== 'title:desc') {
      const titleCmp = compareScalar(a.record.title, b.record.title, 'asc');
      if (titleCmp !== 0) return titleCmp;
    }
    return a.index - b.index;
  });

  const ids = rows.map((row) => row.record.id);
  if (pageArrayCtor && pageArrayCtor !== Array) {
    try {
      const out = new pageArrayCtor(ids.length);
      for (let i = 0; i < ids.length; i++) out[i] = ids[i];
      return out;
    } catch {}
  }
  return ids;
}