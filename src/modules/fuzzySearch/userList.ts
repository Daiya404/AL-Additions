import { unsafeWindow } from 'vite-plugin-monkey/dist/client';
import type { FeatureContext, MediaListEntryItem, RouteContext } from '../../types';
import {
  buildPreparedStrings,
  extractMediaSearchStrings,
  fuzzyScoreStrings,
  hasExactAcronymMatch,
  normalizeSearchText,
  rankCandidates,
  scoreCandidateStrings,
  type PreparedSearchString,
  type SearchCandidateRecord
} from './matcher';

// Exclude `/compare` subroutes while matching `/animelist/*` and `/mangalist/*` category URLs.
const USER_LIST_RE = /^\/(?:user\/([^/]+)\/)?(animelist|mangalist)(?:\/(?!compare(?:\/|$)).*)?$/i;
export const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

// Allow 2-char queries only as a single token (for exact acronym lookups like `sg` or `at`).
export const isQueryableNorm = (norm: string): boolean => norm.length >= 3 || (norm.length === 2 && !norm.includes(' '));

function safeCoverUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

function collectScopeAttrs(el: Element | null | undefined): string[] {
  if (!el) return [];
  const out: string[] = [];
  for (const attr of Array.from(el.attributes)) {
    if (attr.name.startsWith('data-v-')) {
      out.push(attr.name);
    }
  }
  return out;
}

function applyScopeAttrs(el: Element, attrs: readonly string[]): void {
  for (const name of attrs) {
    if (!el.hasAttribute(name)) {
      el.setAttribute(name, '');
    }
  }
}

interface ListDomTemplate {
  wrapAttrs: string[];
  sectionNameAttrs: string[];
  sectionAttrs: string[];
  entriesAttrs: string[];
  headClone: HTMLElement | null;
  rowAttrs: string[];
  rowChildAttrs: Record<string, string[]>;
  cardAttrs: string[];
  cardChildAttrs: Record<string, string[]>;
}

function captureChildScopeAttrs(root: Element | null, selectors: string[]): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  if (!root) return map;
  for (const sel of selectors) {
    const child = root.querySelector(sel);
    if (child) map[sel] = collectScopeAttrs(child);
  }
  return map;
}

function getSearchInputs(): HTMLInputElement[] {
  const found = document.querySelectorAll<HTMLInputElement>(
    '.filters input, .filter-group input, input[placeholder*="Filter" i]'
  );
  const out: HTMLInputElement[] = [];
  for (const el of found) {
    if (el.closest('.el-select')) continue;
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'text' || t === 'search' || t === '') {
      out.push(el);
    }
  }
  return out;
}

function formatEntryTitle(entry: MediaListEntryItem): string {
  const t = entry.media?.title;
  return t?.userPreferred || t?.romaji || t?.english || t?.native || `Media #${entry.mediaId}`;
}

function formatEntryTotal(entry: MediaListEntryItem, type: 'ANIME' | 'MANGA'): string {
  const total = type === 'ANIME' ? entry.media?.episodes : entry.media?.chapters;
  const prog = entry.progress ?? 0;
  if (total && prog === total) return String(prog);
  return total ? `${prog}/${total}` : `${prog}`;
}

function formatEntryStatus(status: unknown): string {
  if (typeof status !== 'string' || !status) return '';
  const low = status.toLowerCase();
  return low.charAt(0).toUpperCase() + low.slice(1);
}

const FORMAT_LABELS: Record<string, string> = {
  TV: 'TV',
  TV_SHORT: 'TV Short',
  MOVIE: 'Movie',
  SPECIAL: 'Special',
  OVA: 'OVA',
  ONA: 'ONA',
  MUSIC: 'Music',
  MANGA: 'Manga',
  NOVEL: 'Novel',
  ONE_SHOT: 'One Shot'
};

function formatMediaFormat(format: unknown): string {
  if (typeof format !== 'string' || !format) return '';
  return FORMAT_LABELS[format] || format;
}

type ListSectionFilteredGetter = (this: any) => any[];
type ListSectionFilterHook = (sectionVm: any, origFn: ListSectionFilteredGetter) => any[];

interface PatchedListSectionEntry {
  origFn: ListSectionFilteredGetter;
  wrappedFn: ListSectionFilteredGetter;
  activeHook: ListSectionFilterHook | null;
}

const patchedListSectionCtors = new WeakMap<object, PatchedListSectionEntry>();

type RootFilteredEntriesFn = (this: any) => any[];
type RootFilteredEntriesHook = (rootVm: any, origFn: RootFilteredEntriesFn) => any[];

interface PatchedRootRandomEntry {
  origFn: RootFilteredEntriesFn;
  wrappedFn: RootFilteredEntriesFn;
  activeHook: RootFilteredEntriesHook | null;
}

const patchedRootVms = new WeakMap<object, PatchedRootRandomEntry>();

const getPageWin = (): any => (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window);

// Under Firefox Xray vision, Vue attaches `__vue__` on the unwrapped page DOM element (`wrappedJSObject`).
const getVueInstance = (el: Element | null | undefined): any =>
  (el as any)?.wrappedJSObject?.__vue__ ?? (el as any)?.__vue__ ?? null;

// Export hook wrappers into the page compartment via `exportFunction` so page-realm
// Vue watchers can invoke them without Firefox Xray permission errors.
const wrapForPage = <T extends (...args: any[]) => any>(fn: T, pageWin: any): T => {
  const exp = (globalThis as any).exportFunction;
  if (typeof exp === 'function') {
    try {
      return exp(fn, pageWin);
    } catch {}
  }
  return fn;
};

// Keep 2-char Latin native suppression symmetric with `rankCandidates`: only an exact
// full acronym (not a 2-char substring) counts as a strong native match so visible
// "Attack on Titan" does not suppress an "at" acronym match like "Anime Tamago".
export function isStrongTitleMatch(
  queryNorm: string,
  queryTokens: string[],
  isTwoCharLatin: boolean,
  rawQuery: string,
  preparedStrings?: readonly PreparedSearchString[],
  fallbackTitle?: string
): boolean {
  if (isTwoCharLatin) {
    if (preparedStrings) return hasExactAcronymMatch(queryNorm, preparedStrings);
    return fallbackTitle ? hasExactAcronymMatch(queryNorm, buildPreparedStrings([fallbackTitle])) : false;
  }
  if (preparedStrings && scoreCandidateStrings(queryNorm, queryTokens, preparedStrings) >= 0.85) {
    return true;
  }
  return fallbackTitle ? fuzzyScoreStrings(rawQuery, [fallbackTitle]) >= 0.85 : false;
}

/**
 * Installs user anime/manga list fuzzy filter augmentation on list routes.
 * Integrates with AniList's Vue `<list-section>` `filteredEntries` computed property when
 * available so native sorting and non-title filters remain intact, with a scoped DOM fallback.
 * @param ctx Minimal feature context providing `session` and `onRoute`.
 * @param opts Feature enablement predicate, optional extra synonym lookup, and debug logger.
 */
export function setupUserListFuzzySearch(
  ctx: Pick<FeatureContext<any, any>, 'session' | 'onRoute'>,
  opts: {
    isEnabled: () => boolean;
    getExtraSynonyms?: (type: 'ANIME' | 'MANGA', mediaId: number) => readonly string[] | undefined;
    debugLog?: (...args: any[]) => void;
  }
) {
  ctx.onRoute(USER_LIST_RE, (rc: RouteContext) => {
    if (!opts.isEnabled() || !rc.match) return;

    const snap = ctx.session.peek({ reconcile: false });
    let userName = '';
    if (rc.match[1]) {
      userName = rc.match[1];
      try {
        userName = decodeURIComponent(userName);
      } catch {}
    } else if (snap.username) {
      userName = snap.username;
    }

    const type: 'ANIME' | 'MANGA' = rc.match[2].toLowerCase().startsWith('manga') ? 'MANGA' : 'ANIME';
    const mediaPathKind = type === 'ANIME' ? 'anime' : 'manga';
    const matchingViewerId =
      snap.userId && (!rc.match[1] || (snap.username && snap.username.toLowerCase() === userName.toLowerCase()))
        ? snap.userId
        : undefined;

    if (!userName && !matchingViewerId) {
      opts.debugLog?.('userList skipping route (no target username or viewer id)');
      return;
    }

    opts.debugLog?.('userList active on', location.pathname, 'target:', userName || matchingViewerId, 'type:', type);

    let compiledPromise: Promise<SearchCandidateRecord<MediaListEntryItem>[]> | null = null;
    let loadedCandidatesById: Map<number, SearchCandidateRecord<MediaListEntryItem>> | null = null;
    let activeHits: MediaListEntryItem[] = [];
    const activeHitIds = new Set<number>();
    let currentQuery = '';
    let resolvedQuery = '';
    let mutatingOwnDom = false;
    let activeRootVm: any = null;
    let activeCtorEntry: PatchedListSectionEntry | null = null;
    let activeRandomEntry: PatchedRootRandomEntry | null = null;
    const patchedSections = new Set<any>();
    let fuzzyState: { rev: number } | null = null;
    let fuzzyStateReactive = false;
    let vueHookInstalled = false;
    const entrySectionsMap = new Map<number, Array<{ sectionName: string; isCustomList: boolean }>>();
    const sectionOrder: string[] = [];
    const FUZZY_MARKER_ATTR = 'data-ala-fuzzy';

    // AniList's Vuex store may represent `list.entries` either as full entry objects or as
    // normalized numeric `listEntry` IDs resolved via `$store.getters.entity`.
    const resolveVueListEntry = (entry: any, sectionVm: any): any => {
      if (typeof entry === 'number') {
        const entityFn = sectionVm?.$store?.getters?.entity;
        return typeof entityFn === 'function' ? entityFn('listEntry', entry) : null;
      }
      return entry;
    };

    const extractVueMediaId = (entry: any, sectionVm: any): number => {
      const resolved = resolveVueListEntry(entry, sectionVm);
      const id = Number(resolved?.media?.id ?? resolved?.media ?? resolved?.mediaId ?? 0);
      return Number.isFinite(id) && id > 0 ? id : 0;
    };

    const extractVueMediaTitle = (entry: any, sectionVm: any, mediaId: number): string => {
      const resolved = resolveVueListEntry(entry, sectionVm);
      const directTitle = resolved?.media?.title;
      const entityFn = sectionVm?.$store?.getters?.entity;
      const storeMedia =
        !directTitle && mediaId > 0 && typeof entityFn === 'function' ? entityFn('media', mediaId) : null;
      const titleObj = directTitle || storeMedia?.title;
      if (!titleObj || typeof titleObj !== 'object') return '';
      return String(titleObj.userPreferred || titleObj.romaji || titleObj.english || titleObj.native || '');
    };

    const getListSections = (rootVm: any): any[] => {
      if (!rootVm || !Array.isArray(rootVm.$children)) return [];
      const out: any[] = [];
      for (const child of rootVm.$children) {
        if (child?.$options?._componentTag === 'list-section') {
          out.push(child);
        }
      }
      return out;
    };

    // Create a reactive revision token read inside `vueFilterHook` so async candidate loading
    // triggers `filteredEntries` re-evaluation; fall back to dirtying watchers when `observable` is absent.
    const ensureVueState = (sampleSection: any) => {
      if (fuzzyState) return;
      const RootCtor = sampleSection?.$root?.constructor;
      if (typeof RootCtor?.observable === 'function') {
        fuzzyState = RootCtor.observable({ rev: 0 });
        fuzzyStateReactive = true;
      } else {
        fuzzyState = { rev: 0 };
        fuzzyStateReactive = false;
      }
    };

    const bumpVueRevision = () => {
      if (fuzzyState) {
        fuzzyState.rev += 1;
      }
      if (!vueHookInstalled && patchedSections.size === 0) return;
      const rootVm = activeRootVm || getVueInstance(document.querySelector('.medialist'));
      const sections = rootVm ? getListSections(rootVm) : Array.from(patchedSections);
      for (const sec of sections) {
        const w = sec?._computedWatchers;
        if (w?.filteredEntries) w.filteredEntries.dirty = true;
        if (!fuzzyStateReactive && w) {
          if (w.listEntries) w.listEntries.dirty = true;
          if (w.visibleList) w.visibleList.dirty = true;
        }
        if ((!fuzzyStateReactive || typeof sec?.$forceUpdate === 'function') && typeof sec?.$forceUpdate === 'function') {
          sec.$forceUpdate();
        }
      }
    };

    const hasStrongNativeMatchInVue = (rootVm: any, query: string, origFn: (this: any) => any): boolean => {
      const sections = getListSections(rootVm);
      if (sections.length === 0) return false;
      const queryNorm = normalizeSearchText(query);
      const queryTokens = queryNorm ? queryNorm.split(' ').filter(Boolean) : [];
      const isTwoCharLatin = queryNorm.length === 2 && !CJK_CHAR_RE.test(queryNorm);

      for (const sec of sections) {
        let entries: any;
        try {
          entries = origFn.call(sec);
        } catch {
          continue;
        }
        if (!Array.isArray(entries)) continue;
        for (const le of entries) {
          const mediaId = extractVueMediaId(le, sec);
          const record = mediaId > 0 ? loadedCandidatesById?.get(mediaId) : undefined;
          const fallbackTitle = record ? undefined : extractVueMediaTitle(le, sec, mediaId);
          if (
            isStrongTitleMatch(queryNorm, queryTokens, isTwoCharLatin, query, record?.strings, fallbackTitle)
          ) {
            return true;
          }
        }
      }
      return false;
    };

    // Build a prototype-inheriting proxy VM in the page realm with `filters.title = null` so
    // AniList's own `filteredEntries` applies all non-title filters (format, country, custom lists)
    // without Xray wrappers or duplicating filter logic.
    const createNonTitleVmProxy = (sectionVm: any) => {
      const pageWin = getPageWin();
      const Obj = pageWin?.Object || Object;
      const noTitleFilters = Obj.assign(new Obj(), sectionVm.filters);
      noTitleFilters.title = null;
      const desc = new Obj();
      desc.value = noTitleFilters;
      desc.configurable = true;
      desc.enumerable = true;
      const descs = new Obj();
      descs.filters = desc;
      return Obj.create(sectionVm, descs);
    };

    // Allocate the merged list via page-realm `Array` so Vue's downstream `listEntries` sorter
    // can sort and iterate it cleanly across Firefox Xrays.
    const mergeVueEntries = (native: any, nonTitleEntries: any, sectionVm: any): any[] => {
      const pageWin = getPageWin();
      const Arr = pageWin?.Array || Array;
      const merged = new Arr();
      const seenIds = new Set<number>();

      if (Array.isArray(native)) {
        for (const item of native) {
          merged.push(item);
          const id = extractVueMediaId(item, sectionVm);
          if (id > 0) seenIds.add(id);
        }
      }
      if (Array.isArray(nonTitleEntries)) {
        for (const item of nonTitleEntries) {
          const id = extractVueMediaId(item, sectionVm);
          if (id > 0 && activeHitIds.has(id) && !seenIds.has(id)) {
            seenIds.add(id);
            merged.push(item);
          }
        }
      }
      return merged;
    };

    const vueFilterHook = (sectionVm: any, origFn: (this: any) => any): any => {
      const native = origFn.call(sectionVm);
      if (fuzzyState) void fuzzyState.rev;
      if (rc.signal.aborted || !opts.isEnabled()) return native;

      const titleFilter = sectionVm?.filters?.title;
      if (typeof titleFilter !== 'string') return native;
      const norm = normalizeSearchText(titleFilter);
      if (!isQueryableNorm(norm)) return native;

      const rootVm = activeRootVm || sectionVm?.$parent || getVueInstance(document.querySelector('.medialist'));
      if (hasStrongNativeMatchInVue(rootVm, titleFilter, origFn)) {
        return native;
      }

      if (resolvedQuery !== titleFilter) {
        if (currentQuery !== titleFilter) {
          currentQuery = titleFilter;
          debouncedEvaluate(titleFilter);
        }
        return native;
      }

      if (activeHitIds.size === 0) return native;

      const proxyVm = createNonTitleVmProxy(sectionVm);
      const nonTitleEntries = origFn.call(proxyVm);
      return mergeVueEntries(native, nonTitleEntries, sectionVm);
    };

    // AniList's `openRandomEntry()` calls `rootVm.filteredListEntries()`, which samples one
    // section with native `entryFilters` and bypasses `<list-section>.filteredEntries`.
    const vueRandomEntriesHook = (rootVm: any, origFn: RootFilteredEntriesFn): any[] => {
      const native = origFn.call(rootVm);
      if (rc.signal.aborted || !opts.isEnabled()) return native;

      const titleFilter = rootVm?.entryFilters?.title;
      if (typeof titleFilter !== 'string') return native;
      const norm = normalizeSearchText(titleFilter);
      if (!isQueryableNorm(norm)) return native;
      if (resolvedQuery !== titleFilter || activeHitIds.size === 0) return native;
      if (activeCtorEntry && hasStrongNativeMatchInVue(rootVm, titleFilter, activeCtorEntry.origFn)) {
        return native;
      }

      const sections = getListSections(rootVm);
      const allowedListIds = Array.isArray(rootVm?.filteredLists) ? new Set(rootVm.filteredLists) : null;
      const pageWin = getPageWin();
      const Arr = pageWin?.Array || Array;
      const pool = new Arr();
      const seen = new Set<any>();

      for (const sec of sections) {
        const secListId = sec?.listId ?? sec?.list?.id;
        if (allowedListIds && secListId !== undefined && !allowedListIds.has(secListId)) {
          continue;
        }
        let entries: any;
        try {
          entries = sec?.filteredEntries;
        } catch {
          continue;
        }
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          const key = typeof item === 'number' ? item : extractVueMediaId(item, sec) || item;
          if (seen.has(key)) continue;
          seen.add(key);
          pool.push(item);
        }
      }

      return pool.length > 0 ? pool : native;
    };

    const bindVueRandomEntry = (rootVm: any): void => {
      if (!rootVm || typeof rootVm.filteredListEntries !== 'function') return;
      let entry = patchedRootVms.get(rootVm);
      if (!entry) {
        // Vue 2 binds methods as own properties on each instance, so patch `rootVm` directly.
        const origFn = rootVm.filteredListEntries as RootFilteredEntriesFn;
        const pageWin = getPageWin();
        const patchedEntry: PatchedRootRandomEntry = {
          origFn,
          activeHook: null,
          wrappedFn: origFn
        };
        patchedEntry.wrappedFn = wrapForPage(function (this: any) {
          return patchedEntry.activeHook ? patchedEntry.activeHook(this, origFn) : origFn.call(this);
        }, pageWin);
        rootVm.filteredListEntries = patchedEntry.wrappedFn;
        patchedRootVms.set(rootVm, patchedEntry);
        entry = patchedEntry;
      }
      entry.activeHook = vueRandomEntriesHook;
      activeRandomEntry = entry;
    };

    // Patch `<list-section>`'s `filteredEntries` computed getter once per Vue component
    // constructor and swap `entry.activeHook` per route so aborting cleanly restores native behavior.
    const bindVueMedialist = (): boolean => {
      const medialistEl = document.querySelector('.medialist');
      const rootVm = getVueInstance(medialistEl);
      const sections = getListSections(rootVm);
      if (!rootVm || sections.length === 0) return false;

      activeRootVm = rootVm;
      ensureVueState(sections[0]);

      const sampleCtor = sections[0]?.constructor;
      const ctorComputed = sampleCtor?.options?.computed;
      if (!sampleCtor || !ctorComputed || typeof ctorComputed.filteredEntries !== 'function') {
        return false;
      }

      let entry = patchedListSectionCtors.get(sampleCtor);
      if (!entry) {
        const origFn = ctorComputed.filteredEntries as (this: any) => any;
        const pageWin = getPageWin();
        const patchedEntry: PatchedListSectionEntry = {
          origFn,
          activeHook: null,
          wrappedFn: origFn
        };
        patchedEntry.wrappedFn = wrapForPage(function (this: any) {
          return patchedEntry.activeHook ? patchedEntry.activeHook(this, origFn) : origFn.call(this);
        }, pageWin);
        ctorComputed.filteredEntries = patchedEntry.wrappedFn;
        patchedListSectionCtors.set(sampleCtor, patchedEntry);
        entry = patchedEntry;
      }

      entry.activeHook = vueFilterHook;
      activeCtorEntry = entry;
      bindVueRandomEntry(rootVm);

      let newlyBound = !vueHookInstalled;
      for (const sec of sections) {
        const watcher = sec?._computedWatchers?.filteredEntries;
        if (watcher && watcher.getter !== entry.wrappedFn) {
          watcher.getter = entry.wrappedFn;
          watcher.dirty = true;
        }
        if (!patchedSections.has(sec)) {
          patchedSections.add(sec);
          newlyBound = true;
        }
      }

      vueHookInstalled = true;
      removeInjectedDom();
      if (newlyBound && activeHitIds.size > 0) {
        bumpVueRevision();
      }
      return true;
    };
    const domTemplate: ListDomTemplate = {
      wrapAttrs: [],
      sectionNameAttrs: [],
      sectionAttrs: [],
      entriesAttrs: [],
      headClone: null,
      rowAttrs: [],
      rowChildAttrs: {},
      cardAttrs: [],
      cardChildAttrs: {}
    };

    const captureTemplateMetadata = () => {
      const listsRoot = document.querySelector('.lists');
      if (!listsRoot) return;
      const sampleWrap = Array.from(listsRoot.querySelectorAll<HTMLElement>('.list-wrap')).find(
        (el) => !el.hasAttribute(FUZZY_MARKER_ATTR)
      );
      if (!sampleWrap) return;

      if (domTemplate.wrapAttrs.length === 0) {
        domTemplate.wrapAttrs = collectScopeAttrs(sampleWrap);
      }
      if (domTemplate.sectionNameAttrs.length === 0) {
        domTemplate.sectionNameAttrs = collectScopeAttrs(sampleWrap.querySelector('.section-name'));
      }
      if (domTemplate.sectionAttrs.length === 0) {
        domTemplate.sectionAttrs = collectScopeAttrs(sampleWrap.querySelector('.list-section'));
      }
      if (domTemplate.entriesAttrs.length === 0) {
        domTemplate.entriesAttrs = collectScopeAttrs(sampleWrap.querySelector('.list-entries'));
      }
      if (!domTemplate.headClone) {
        const head = sampleWrap.querySelector<HTMLElement>('.list-head');
        if (head) {
          domTemplate.headClone = head.cloneNode(true) as HTMLElement;
        }
      }
      if (domTemplate.rowAttrs.length === 0) {
        const row = sampleWrap.querySelector<HTMLElement>('.list-entries .entry');
        if (row) {
          domTemplate.rowAttrs = collectScopeAttrs(row);
          domTemplate.rowChildAttrs = captureChildScopeAttrs(row, [
            '.cover',
            '.cover .image',
            '.title',
            '.title a',
            '.score',
            '.progress',
            '.format'
          ]);
        }
      }
      if (domTemplate.cardAttrs.length === 0) {
        const card = sampleWrap.querySelector<HTMLElement>('.list-entries .entry-card');
        if (card) {
          domTemplate.cardAttrs = collectScopeAttrs(card);
          domTemplate.cardChildAttrs = captureChildScopeAttrs(card, [
            '.cover',
            '.cover .image',
            '.title',
            '.title a',
            '.score',
            '.progress'
          ]);
        }
      }
    };

    const loadCandidates = (): Promise<SearchCandidateRecord<MediaListEntryItem>[]> => {
      if (compiledPromise) return compiledPromise;

      compiledPromise = rc.api
        .getMediaList(matchingViewerId ?? userName, type, {
          userId: matchingViewerId,
          userName: matchingViewerId ? undefined : userName,
          signal: rc.signal
        })
        .then((res) => {
          opts.debugLog?.('userList loaded entries:', res.allEntries.length);
          entrySectionsMap.clear();
          sectionOrder.length = 0;

          if (Array.isArray(res.lists)) {
            for (const list of res.lists) {
              const name = typeof list?.name === 'string' && list.name.trim() ? list.name.trim() : '';
              if (!name) continue;
              if (!sectionOrder.includes(name)) sectionOrder.push(name);
              const isCustomList = Boolean(list.isCustomList);
              if (!Array.isArray(list.entries)) continue;
              for (const e of list.entries) {
                let listRefs = entrySectionsMap.get(e.mediaId);
                if (!listRefs) {
                  listRefs = [];
                  entrySectionsMap.set(e.mediaId, listRefs);
                }
                if (!listRefs.some((s) => s.sectionName.toLowerCase() === name.toLowerCase())) {
                  listRefs.push({ sectionName: name, isCustomList });
                }
              }
            }
          }

          const records = res.allEntries.map((entry) => {
            if (!entrySectionsMap.has(entry.mediaId)) {
              const fallbackName = formatEntryStatus(entry.status) || 'Other';
              entrySectionsMap.set(entry.mediaId, [{ sectionName: fallbackName, isCustomList: false }]);
              if (!sectionOrder.includes(fallbackName)) sectionOrder.push(fallbackName);
            }
            const extraSyns = opts.getExtraSynonyms?.(type, entry.mediaId) ?? [];
            const strs = buildPreparedStrings([
              ...extractMediaSearchStrings(entry.media ?? {}),
              ...extraSyns
            ]);
            return {
              id: entry.mediaId,
              raw: entry,
              strings: strs,
              weight: 0
            };
          });
          const byId = new Map<number, SearchCandidateRecord<MediaListEntryItem>>();
          for (const rec of records) {
            byId.set(rec.id, rec);
          }
          loadedCandidatesById = byId;
          return records;
        })
        .catch(() => []);

      return compiledPromise;
    };

    const createChildEl = (
      tag: keyof HTMLElementTagNameMap,
      className: string,
      scopedAttrs: readonly string[],
      fallbackAttrs: readonly string[]
    ): HTMLElement => {
      const el = document.createElement(tag);
      if (className) el.className = className;
      applyScopeAttrs(el, scopedAttrs.length > 0 ? scopedAttrs : fallbackAttrs);
      return el;
    };

    // Guard our own DOM fallback insertions with `mutatingOwnDom` so `onBodyMutation` -> `bindInputs` does not re-enter.
    const removeInjectedDom = () => {
      mutatingOwnDom = true;
      try {
        document.querySelectorAll(`[${FUZZY_MARKER_ATTR}]`).forEach((node) => node.remove());
      } finally {
        mutatingOwnDom = false;
      }
    };

    const buildEntryElement = (entry: MediaListEntryItem, isCardsView: boolean): HTMLElement => {
      const baseAttrs = isCardsView ? domTemplate.cardAttrs : domTemplate.rowAttrs;
      const childMap = isCardsView ? domTemplate.cardChildAttrs : domTemplate.rowChildAttrs;

      const row = createChildEl(
        'div',
        isCardsView ? 'entry-card row' : 'entry row',
        baseAttrs,
        domTemplate.entriesAttrs
      );
      row.setAttribute(FUZZY_MARKER_ATTR, '1');

      const coverUrl = safeCoverUrl(entry.media?.coverImage?.large || entry.media?.coverImage?.medium);
      const cover = createChildEl('div', 'cover', childMap['.cover'] || [], baseAttrs);
      const image = createChildEl('div', 'image', childMap['.cover .image'] || [], baseAttrs);
      if (coverUrl) {
        image.style.backgroundImage = `url("${coverUrl}")`;
      }
      cover.appendChild(image);
      row.appendChild(cover);

      const titleWrap = createChildEl('div', 'title', childMap['.title'] || [], baseAttrs);
      const link = createChildEl('a', '', childMap['.title a'] || [], baseAttrs) as HTMLAnchorElement;
      link.href = `/${mediaPathKind}/${entry.mediaId}`;
      link.textContent = formatEntryTitle(entry);
      titleWrap.appendChild(link);
      row.appendChild(titleWrap);

      const scoreEl = createChildEl('div', 'score', childMap['.score'] || [], baseAttrs);
      scoreEl.setAttribute('score', String(entry.score ?? 0));
      scoreEl.setAttribute('label', 'Score');
      scoreEl.textContent = entry.score ? String(entry.score) : '';
      row.appendChild(scoreEl);

      const progressEl = createChildEl('div', 'progress', childMap['.progress'] || [], baseAttrs);
      progressEl.setAttribute('label', 'Progress');
      progressEl.textContent = formatEntryTotal(entry, type);
      row.appendChild(progressEl);

      if (!isCardsView) {
        if (type === 'MANGA') {
          const volEl = createChildEl('div', 'progress progress-volumes', childMap['.progress'] || [], baseAttrs);
          volEl.setAttribute('label', 'Volumes');
          const vp = (entry as any).progressVolumes ?? 0;
          const vt = entry.media?.volumes;
          volEl.textContent = vt ? `${vp}/${vt}` : `${vp}`;
          row.appendChild(volEl);
        }

        const statusEl = createChildEl('div', 'status', [], baseAttrs);
        statusEl.setAttribute('label', 'Status');
        statusEl.textContent = formatEntryStatus(entry.status);
        row.appendChild(statusEl);

        const formatEl = createChildEl('div', 'format', childMap['.format'] || [], baseAttrs);
        formatEl.setAttribute('label', 'Format');
        formatEl.textContent = formatMediaFormat(entry.media?.format);
        row.appendChild(formatEl);
      }

      const mediaStatus = typeof entry.media?.status === 'string' ? entry.media.status : '';
      const releaseDot = document.createElement('span');
      releaseDot.className = mediaStatus ? `release-status ${mediaStatus}` : 'release-status';
      row.appendChild(releaseDot);

      return row;
    };

    const extractSidebarLabel = (el: Element): string => {
      let directText = '';
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) {
          directText += node.textContent || '';
        }
      }
      return (directText || el.textContent || '')
        .replace(/\(\d+\)\s*$/, '')
        .replace(/\s+\d+\s*$/, '')
        .trim();
    };

    const getSidebarSectionOrder = (): string[] => {
      const listsGroup = document.querySelector('.filters .filter-group');
      if (!listsGroup) return [];
      const out: string[] = [];
      const seen = new Set<string>();
      for (const span of listsGroup.querySelectorAll<HTMLElement>('span')) {
        if (span.parentElement !== listsGroup) continue;
        const label = extractSidebarLabel(span);
        const low = label.toLowerCase();
        if (!label || low === 'all' || seen.has(low)) continue;
        seen.add(low);
        out.push(label);
      }
      return out;
    };

    const getActiveSidebarSection = (): string | null => {
      const listsGroup = document.querySelector('.filters .filter-group');
      const activeSpan = listsGroup?.querySelector<HTMLElement>('span.active');
      if (!activeSpan) return null;
      const raw = extractSidebarLabel(activeSpan);
      if (!raw || /^all$/i.test(raw)) return null;
      return raw;
    };

    const renderMatchesIntoSections = () => {
      captureTemplateMetadata();
      removeInjectedDom();
      if (activeHits.length === 0) return;

      const listsRoot = document.querySelector<HTMLElement>('.lists');
      if (!listsRoot) return;

      const existingWraps = new Map<string, HTMLElement>();
      const existingIdsBySection = new Map<string, Set<number>>();
      const idLinkRe = new RegExp(`/${mediaPathKind}/(\\d+)`, 'i');
      for (const wrap of listsRoot.querySelectorAll<HTMLElement>('.list-wrap')) {
        if (wrap.hasAttribute(FUZZY_MARKER_ATTR)) continue;
        const name = (wrap.querySelector('.section-name')?.textContent || '').trim().toLowerCase();
        if (!name) continue;
        existingWraps.set(name, wrap);
        const idsInWrap = new Set<number>();
        for (const a of wrap.querySelectorAll<HTMLAnchorElement>(`a[href*="/${mediaPathKind}/"]`)) {
          const m = (a.getAttribute('href') || '').match(idLinkRe);
          if (m) idsInWrap.add(Number(m[1]));
        }
        existingIdsBySection.set(name, idsInWrap);
      }

      const activeSidebarSection = getActiveSidebarSection();
      const grouped = new Map<string, { isCustomList: boolean; hits: MediaListEntryItem[] }>();
      for (const hit of activeHits) {
        const sections = entrySectionsMap.get(hit.mediaId) ?? [
          { sectionName: formatEntryStatus(hit.status) || 'Other', isCustomList: false }
        ];
        for (const info of sections) {
          if (activeSidebarSection && info.sectionName.toLowerCase() !== activeSidebarSection.toLowerCase()) {
            continue;
          }
          const secKey = info.sectionName.toLowerCase();
          if (existingIdsBySection.get(secKey)?.has(hit.mediaId)) {
            continue;
          }
          let bucket = grouped.get(info.sectionName);
          if (!bucket) {
            bucket = { isCustomList: info.isCustomList, hits: [] };
            grouped.set(info.sectionName, bucket);
          }
          if (!bucket.hits.some((x) => x.mediaId === hit.mediaId)) {
            bucket.hits.push(hit);
          }
        }
      }

      if (grouped.size === 0) {
        opts.debugLog?.('userList nothing to inject (all visible or filtered by section):', activeSidebarSection);
        return;
      }
      opts.debugLog?.('userList rendering sections:', [...grouped.keys()]);

      const isCardsView = Boolean(document.querySelector('.medialist.cards'));
      const orderIndex = new Map<string, number>();
      const pushOrderKey = (name: string) => {
        const key = name.trim().toLowerCase();
        if (key && !orderIndex.has(key)) {
          orderIndex.set(key, orderIndex.size);
        }
      };
      for (const name of getSidebarSectionOrder()) pushOrderKey(name);
      for (const name of sectionOrder) pushOrderKey(name);
      for (const name of grouped.keys()) pushOrderKey(name);

      const orderedNames = [...grouped.keys()].sort(
        (a, b) =>
          (orderIndex.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER) -
          (orderIndex.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER)
      );

      mutatingOwnDom = true;
      try {
        for (const sectionName of orderedNames) {
          const group = grouped.get(sectionName)!;
          const nativeWrap = existingWraps.get(sectionName.toLowerCase());
          const existingEntriesContainer = nativeWrap?.querySelector<HTMLElement>('.list-entries');

          if (existingEntriesContainer) {
            for (const entry of group.hits) {
              existingEntriesContainer.appendChild(buildEntryElement(entry, isCardsView));
            }
            continue;
          }

          const wrap = document.createElement('div');
          wrap.className = 'list-wrap';
          wrap.setAttribute(FUZZY_MARKER_ATTR, '1');
          applyScopeAttrs(wrap, domTemplate.wrapAttrs);

          const heading = createChildEl('h3', 'section-name', domTemplate.sectionNameAttrs, domTemplate.wrapAttrs);
          heading.textContent = sectionName;
          wrap.appendChild(heading);

          const sectionClass = group.isCustomList ? 'list-section custom-list' : 'list-section';
          const section = createChildEl('div', sectionClass, domTemplate.sectionAttrs, domTemplate.wrapAttrs);

          if (!isCardsView) {
            if (domTemplate.headClone) {
              section.appendChild(domTemplate.headClone.cloneNode(true));
            } else {
              const head = createChildEl('div', 'list-head row', domTemplate.sectionAttrs, []);
              const coverHead = document.createElement('div');
              coverHead.className = 'cover';
              head.appendChild(coverHead);

              const cols: Array<[string, string]> = [
                ['title', 'Title'],
                ['score', 'Score'],
                ['progress', type === 'MANGA' ? 'Chapters' : 'Progress']
              ];
              if (type === 'MANGA') {
                cols.push(['progress', 'Volumes']);
              }
              cols.push(['status', 'Status'], ['format', 'Type']);
              for (const [cls, label] of cols) {
                const col = document.createElement('div');
                col.className = cls;
                col.textContent = label;
                head.appendChild(col);
              }
              section.appendChild(head);
            }
          }

          const entriesWrap = createChildEl('div', 'list-entries', domTemplate.entriesAttrs, domTemplate.sectionAttrs);
          for (const entry of group.hits) {
            entriesWrap.appendChild(buildEntryElement(entry, isCardsView));
          }
          section.appendChild(entriesWrap);
          wrap.appendChild(section);

          const targetIdx = orderIndex.get(sectionName.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
          let anchorWrap: HTMLElement | null = null;
          for (const childWrap of listsRoot.querySelectorAll<HTMLElement>('.list-wrap')) {
            const childName = (childWrap.querySelector('.section-name')?.textContent || '').trim().toLowerCase();
            const childIdx = orderIndex.get(childName) ?? Number.MAX_SAFE_INTEGER;
            if (childIdx > targetIdx) {
              anchorWrap = childWrap;
              break;
            }
          }
          if (anchorWrap) {
            listsRoot.insertBefore(wrap, anchorWrap);
          } else {
            listsRoot.appendChild(wrap);
          }
        }
      } finally {
        mutatingOwnDom = false;
      }
    };

    const countVisibleNativeWithStrongMatch = (query: string): boolean => {
      const listsRoot = document.querySelector('.lists');
      if (!listsRoot) return false;
      const items = Array.from(
        listsRoot.querySelectorAll<HTMLElement>('.list-entries .entry, .list-entries .entry-card')
      ).filter((el) => !el.hasAttribute(FUZZY_MARKER_ATTR) && el.style.display !== 'none');
      if (items.length === 0) return false;

      const queryNorm = normalizeSearchText(query);
      const queryTokens = queryNorm ? queryNorm.split(' ').filter(Boolean) : [];
      const isTwoCharLatin = queryNorm.length === 2 && !CJK_CHAR_RE.test(queryNorm);
      const idLinkRe = new RegExp(`/${mediaPathKind}/(\\d+)`, 'i');

      for (const item of items) {
        let record: SearchCandidateRecord<MediaListEntryItem> | undefined;
        if (loadedCandidatesById && queryTokens.length > 0) {
          const href =
            item.querySelector<HTMLAnchorElement>(`a[href*="/${mediaPathKind}/"]`)?.getAttribute('href') || '';
          const m = href.match(idLinkRe);
          if (m) record = loadedCandidatesById.get(Number(m[1]));
        }

        const fallbackTitle = item.querySelector('.title a, .title, a')?.textContent || '';
        if (
          isStrongTitleMatch(queryNorm, queryTokens, isTwoCharLatin, query, record?.strings, fallbackTitle)
        ) {
          return true;
        }
      }
      return false;
    };

    const clearMatches = () => {
      const hadMatches =
        activeHits.length > 0 ||
        resolvedQuery !== '' ||
        Boolean(document.querySelector(`[${FUZZY_MARKER_ATTR}]`));
      currentQuery = '';
      resolvedQuery = '';
      activeHits = [];
      activeHitIds.clear();
      removeInjectedDom();
      if (vueHookInstalled) {
        bumpVueRevision();
      }
      if (hadMatches) {
        opts.debugLog?.('userList cleared fuzzy matches');
      }
    };

    const evaluateQuery = async (rawQuery: string) => {
      if (rc.signal.aborted || !opts.isEnabled()) return;
      currentQuery = rawQuery;
      const norm = normalizeSearchText(rawQuery);
      if (!isQueryableNorm(norm)) {
        clearMatches();
        return;
      }

      const vueReady = bindVueMedialist();
      const hasStrongNative =
        vueReady && activeCtorEntry
          ? hasStrongNativeMatchInVue(activeRootVm, rawQuery, activeCtorEntry.origFn)
          : countVisibleNativeWithStrongMatch(rawQuery);
      if (hasStrongNative) {
        opts.debugLog?.('userList skipping (native list already has strong match for):', rawQuery);
        clearMatches();
        return;
      }

      const candidates = await loadCandidates();
      if (rc.signal.aborted || currentQuery !== rawQuery) return;
      const isTwoCharLatin = norm.length === 2 && !CJK_CHAR_RE.test(norm);
      const ranked = rankCandidates(rawQuery, candidates, {
        limit: 150,
        minScore: isTwoCharLatin ? 0.89 : 0.68,
        maxDrop: 0.1,
        maxDropMinStrong: 4,
        filter: isTwoCharLatin
          ? (raw) => {
              const rec = loadedCandidatesById?.get(raw.mediaId);
              return Boolean(rec && hasExactAcronymMatch(norm, rec.strings));
            }
          : undefined
      });
      resolvedQuery = rawQuery;
      activeHits = ranked.map((r) => r.raw);
      activeHitIds.clear();
      for (const hit of activeHits) {
        activeHitIds.add(hit.mediaId);
      }
      if (opts.debugLog) {
        const preview = ranked
          .slice(0, 5)
          .map((r) => `${formatEntryTitle(r.raw)} (text=${r.textScore.toFixed(3)}, score=${r.score.toFixed(3)})`);
        opts.debugLog('userList fuzzy matches for', rawQuery, '->', activeHits.length, preview);
      }
      if (bindVueMedialist()) {
        bumpVueRevision();
      } else {
        renderMatchesIntoSections();
      }
    };

    const debouncedEvaluate = rc.debounce((val: string) => {
      void evaluateQuery(val);
    }, 90);

    const handleFilterValueChange = (val: string) => {
      if (!isQueryableNorm(normalizeSearchText(val))) {
        clearMatches();
        return;
      }
      debouncedEvaluate(val);
    };

    const syncFromActiveInputs = () => {
      const inputs = getSearchInputs();
      const nonEmpty = inputs.find((inp) => isQueryableNorm(normalizeSearchText(inp.value)));
      if (!nonEmpty) {
        if (activeHits.length > 0 || currentQuery) {
          clearMatches();
        }
        return;
      }
      if (nonEmpty.value !== currentQuery) {
        debouncedEvaluate(nonEmpty.value);
      }
    };

    const debouncedClearSync = rc.debounce(syncFromActiveInputs, 15);
    const boundInputs = new WeakSet<HTMLInputElement>();

    const bindInputs = () => {
      if (mutatingOwnDom || rc.signal.aborted || !opts.isEnabled()) return;
      const vueReady = bindVueMedialist();
      if (!vueReady) {
        captureTemplateMetadata();
      }
      const inputs = getSearchInputs();
      for (const input of inputs) {
        if (boundInputs.has(input)) continue;
        boundInputs.add(input);
        opts.debugLog?.('userList bound filter input');
        rc.listen(input, 'focus', () => {
          void loadCandidates();
        });
        rc.listen(input, 'input', () => handleFilterValueChange(input.value));
        rc.listen(input, 'change', () => handleFilterValueChange(input.value));
        rc.listen(input, 'keyup', () => handleFilterValueChange(input.value));
        rc.listen(input, 'search', () => handleFilterValueChange(input.value));
        if (isQueryableNorm(normalizeSearchText(input.value))) {
          debouncedEvaluate(input.value);
        }
      }
      if (!vueReady && activeHits.length > 0 && !document.querySelector(`[${FUZZY_MARKER_ATTR}]`)) {
        renderMatchesIntoSections();
      }
      if (activeHits.length > 0 || currentQuery) {
        syncFromActiveInputs();
      }
    };

    // DOM fallback handler for AniList's Random List Entry button when Vue hooks are unavailable.
    const mediaHrefRe = new RegExp(`^/(?:anime|manga)/\\d+(?:/|$)`, 'i');
    rc.listen(
      document,
      'click',
      (ev: Event) => {
        if (vueHookInstalled || rc.signal.aborted || !opts.isEnabled() || activeHits.length === 0) return;
        const target = ev.target as Element | null;
        if (!target?.closest('.filters .random-btn')) return;

        const nonEmpty = getSearchInputs().find((inp) => isQueryableNorm(normalizeSearchText(inp.value)));
        if (!nonEmpty || resolvedQuery !== nonEmpty.value || countVisibleNativeWithStrongMatch(nonEmpty.value)) {
          return;
        }

        const seenHrefs = new Set<string>();
        const hrefs: string[] = [];
        for (const a of document.querySelectorAll<HTMLAnchorElement>(
          `.lists .list-entries .entry .title a[href], .lists .list-entries .entry-card .title a[href]`
        )) {
          const entryEl = a.closest<HTMLElement>('.entry, .entry-card');
          if (entryEl && entryEl.style.display === 'none') continue;
          const href = a.getAttribute('href') || '';
          if (!mediaHrefRe.test(href) || seenHrefs.has(href)) continue;
          seenHrefs.add(href);
          hrefs.push(href);
        }
        if (hrefs.length === 0) return;

        const picked = hrefs[Math.floor(Math.random() * hrefs.length)];
        ev.preventDefault();
        ev.stopPropagation();
        window.open(`https://anilist.co${picked}`, '_blank', 'noopener,noreferrer');
      },
      true
    );

    rc.listen(document, 'click', (ev: Event) => {
      const target = ev.target as Element | null;
      if (!target) return;
      if (
        target.closest('.el-input__clear, .el-icon-circle-close, .el-input__suffix, .filters button, .filters .clear')
      ) {
        queueMicrotask(syncFromActiveInputs);
        debouncedClearSync();
      }
    });

    rc.listen(rc.signal, 'abort', () => {
      clearMatches();
      if (activeCtorEntry) {
        activeCtorEntry.activeHook = null;
      }
      if (activeRandomEntry) {
        activeRandomEntry.activeHook = null;
      }
      activeCtorEntry = null;
      activeRandomEntry = null;
      activeRootVm = null;
      patchedSections.clear();
      vueHookInstalled = false;
    });
    rc.ready(bindInputs);
    rc.onBodyMutation(bindInputs);
  });
}
