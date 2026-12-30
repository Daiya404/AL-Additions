import type { CleanupFn, ServiceMap } from '../../types';

export type CompareFuzzyService = ServiceMap['fuzzySearch:matchMedia'];
export type CompareFuzzySession = ReturnType<CompareFuzzyService['prepare']>;
export type CompareFuzzyItem = Parameters<CompareFuzzyService['prepare']>[0][number];

/** Canonical AniList status labels in display order for sidebar filtering. */
export const STATUSES = ['Completed', 'Planning', 'Current', 'Paused', 'Dropped'] as const;
/** Sentinel status label rendered when an entry is absent from one user's list. */
export const MISSING_STATUS = 'Not on list' as const;

export type PresenceKey = 'both' | 'onlyYours' | 'onlyTheirs';

/** Sidebar list-presence checkboxes shown above the status filter. */
export const PRESENCE_ITEMS: readonly { key: PresenceKey; label: string }[] = [
  { key: 'both', label: 'Both lists' },
  { key: 'onlyYours', label: 'Only yours' },
  { key: 'onlyTheirs', label: 'Only theirs' }
];

export const DEFAULT_PRESENCE: readonly PresenceKey[] = ['both'];

/** Parsed row model extracted from a compare list DOM `.entry` element. */
export interface EntryData {
  el: HTMLElement;
  mediaId?: number | null;
  title: string;
  searchTitles?: string[];
  yourScore: number;
  otherScore: number;
  yourStatus: string;
  otherStatus: string;
  yourMissing: boolean;
  otherMissing: boolean;
  presence: PresenceKey;
}

export type SortCol = 'title' | 'yourScore' | 'otherScore';
export type SortDir = 'asc' | 'desc';

/**
 * Accent-folds and lowercases text for plain substring search fallback when `fuzzySearch` is inactive.
 * @param raw Raw title or query string.
 * @returns Normalized lowercase string.
 */
export function normalizeSearchPlain(raw: string): string {
  return (raw || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Mutable per-route state shared across compareView DOM, loader, and observer hooks. */
export interface CompareState {
  activeSortCol: SortCol;
  activeSortDir: SortDir;
  activeStatuses: Set<string>;
  activePresence: Set<PresenceKey>;
  activeQuery: string;
  mediaType: 'ANIME' | 'MANGA';
  fuzzyMatcher: CompareFuzzyService | null;
  fuzzySession: CompareFuzzySession | null;
  fuzzyItems: CompareFuzzyItem[];
  /** Entry count from the last DOM pass, used to skip redundant setup before full load finishes. */
  lastProcessedCount: number;
  currentRoute: string;
  isLoadingAll: boolean;
  isCompareLoaded: boolean;
  /** Set when full list fetch fails so the RPC blocker and observer fall back to AniList's native scroller. */
  loadFailed: boolean;
  /** Re-entrancy guard preventing our own DOM sorts/mounts from re-triggering the body MutationObserver. */
  isMutatingDOM: boolean;
  disposed: boolean;
  /** Per-flight token checked after awaits so an aborted route load cannot clobber a newer route's state. */
  loadAbortState: { abort: boolean } | null;
  headerCleanup: CleanupFn | null;
  prefetchRelease: (() => void) | null;
}

/**
 * Creates an initialized `CompareState` defaulting to descending other-user score sort.
 * @returns Fresh compare view state object.
 */
export function createCompareState(): CompareState {
  return {
    activeSortCol: 'otherScore',
    activeSortDir: 'desc',
    activeStatuses: new Set<string>(STATUSES),
    activePresence: new Set<PresenceKey>(DEFAULT_PRESENCE),
    activeQuery: '',
    mediaType: 'ANIME',
    fuzzyMatcher: null,
    fuzzySession: null,
    fuzzyItems: [],
    lastProcessedCount: -1,
    currentRoute: '',
    isLoadingAll: false,
    isCompareLoaded: false,
    loadFailed: false,
    isMutatingDOM: false,
    disposed: false,
    loadAbortState: null,
    headerCleanup: null,
    prefetchRelease: null
  };
}

/**
 * Resets sort column/direction, list presence defaults, search query, and re-enables all status filter checkboxes.
 * @param state Mutable compare view state to reset.
 */
export function resetCompareFilters(state: CompareState): void {
  state.activeSortCol = 'otherScore';
  state.activeSortDir = 'desc';
  state.activeQuery = '';
  for (const s of STATUSES) state.activeStatuses.add(s);
  state.activePresence.clear();
  for (const p of DEFAULT_PRESENCE) state.activePresence.add(p);
}

/**
 * Checks whether `location.pathname` is an anime or manga list comparison route.
 * @returns `true` on `/animelist/compare` or `/mangalist/compare` routes.
 */
export const isComparePage = (): boolean => /\/(animelist|mangalist)\/compare/i.test(location.pathname);

/**
 * Maps AniList API/DOM status variants (e.g., Watching, Reading, On Hold) into canonical `STATUSES` names.
 * @param raw Raw status string from DOM text or GraphQL data.
 * @returns Canonical status label (defaults to `'Planning'` when empty).
 */
export function normalizeStatus(raw: string): string {
  const s = (raw || '').trim().toLowerCase();
  if (s === 'not on list' || s === '—') return MISSING_STATUS;
  if (s.includes('plan')) return 'Planning';
  if (s.includes('complete')) return 'Completed';
  if (s.includes('current') || s.includes('watch') || s.includes('read') || s.includes('repeat')) return 'Current';
  if (s.includes('pause') || s.includes('hold')) return 'Paused';
  if (s.includes('drop')) return 'Dropped';
  return raw ? raw.trim() : 'Planning';
}

/**
 * Computes the list-presence bucket from each side's missing flag.
 * @param yourMissing Whether the viewer does not have the entry.
 * @param otherMissing Whether the other user does not have the entry.
 * @returns `'both'`, `'onlyYours'`, or `'onlyTheirs'`.
 */
export function resolvePresence(yourMissing: boolean, otherMissing: boolean): PresenceKey {
  if (yourMissing) return 'onlyTheirs';
  if (otherMissing) return 'onlyYours';
  return 'both';
}

/**
 * Extracts the numeric AniList media ID from a compare row's title link.
 * @param el Compare table `.entry` element.
 * @returns Numeric media ID, or `null` if absent.
 */
export function getEntryMediaId(el: HTMLElement): number | null {
  const link = el.querySelector<HTMLAnchorElement>('.title a, a.title');
  if (!link) return null;
  const href = link.getAttribute('href') || link.pathname || '';
  const m = href.match(/\/(?:anime|manga)\/(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Reads a numeric score from the `score` attribute first, falling back to cleaned text.
 * @param el Score cell element.
 * @returns Parsed numeric score, or `0` if missing or unparseable.
 */
const readScore = (el?: HTMLElement): number => {
  const attr = el?.getAttribute('score');
  const parsed = attr ? parseFloat(attr) : parseFloat(el?.textContent?.replace(/[^\d.]/g, '') || '0');
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Extracts and caches parsed `EntryData` on a `.entry` DOM node.
 * Prefers AniList's `label` attributes to identify the viewer's column and falls back to positional order.
 * @param el Compare table `.entry` element.
 * @returns Cached or freshly parsed row model.
 */
export function getEntryData(el: HTMLElement): EntryData {
  // Cache parsed values on the element so repeated sorts/filters avoid re-querying DOM cells.
  const cached = (el as any)._alaCompareData as EntryData | undefined;
  if (cached) return cached;

  const titleLink = el.querySelector<HTMLElement>('.title a, .title');
  const title = (titleLink?.textContent || '').trim();

  const scores = el.querySelectorAll<HTMLElement>('.score');
  const yourScoreEl = el.querySelector<HTMLElement>('.score[label="Score"]') || scores[0];
  const otherScoreEl = Array.from(scores).find((s) => s !== yourScoreEl) || scores[1];

  const statuses = el.querySelectorAll<HTMLElement>('.status');
  const yourStatusEl = el.querySelector<HTMLElement>('.status[label="Your Status"]') || statuses[0];
  const otherStatusEl = Array.from(statuses).find((s) => s !== yourStatusEl) || statuses[1];

  const yourStatus = normalizeStatus(yourStatusEl?.textContent || '');
  const otherStatus = normalizeStatus(otherStatusEl?.textContent || '');
  const yourMissing = yourStatus === MISSING_STATUS;
  const otherMissing = otherStatus === MISSING_STATUS;

  const data: EntryData = {
    el,
    mediaId: getEntryMediaId(el),
    title,
    searchTitles: title ? [normalizeSearchPlain(title)] : [],
    yourScore: readScore(yourScoreEl),
    otherScore: readScore(otherScoreEl),
    yourStatus,
    otherStatus,
    yourMissing,
    otherMissing,
    presence: resolvePresence(yourMissing, otherMissing)
  };
  (el as any)._alaCompareData = data;
  return data;
}

/**
 * Comparator for sorting `EntryData` rows.
 * On score sorts, missing-side rows (`Not on list`) always sink below real entries regardless
 * of direction; remaining ties break by ascending natural title order.
 * @param a First row model.
 * @param b Second row model.
 * @param col Column to sort by.
 * @param dir Sort direction.
 * @returns Negative, zero, or positive sort order value.
 */
export function compareEntries(a: EntryData, b: EntryData, col: SortCol, dir: SortDir): number {
  if (col === 'title') {
    const cmp = a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
    return dir === 'asc' ? cmp : -cmp;
  }

  const aMissing = col === 'yourScore' ? a.yourMissing : a.otherMissing;
  const bMissing = col === 'yourScore' ? b.yourMissing : b.otherMissing;
  if (aMissing !== bMissing) {
    return aMissing ? 1 : -1;
  }

  const aVal = col === 'yourScore' ? a.yourScore : a.otherScore;
  const bVal = col === 'yourScore' ? b.yourScore : b.otherScore;

  if (aVal !== bVal) {
    return dir === 'asc' ? aVal - bVal : bVal - aVal;
  }

  return a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Strips injected sort direction glyphs from a column header label.
 * @param raw Header text potentially containing `▲` or `▼`.
 * @returns Trimmed base header label.
 */
export function cleanHeaderText(raw: string): string {
  return raw.replace(/[▲▼]/g, '').trim();
}
