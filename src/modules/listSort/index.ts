import { unsafeWindow } from 'vite-plugin-monkey/dist/client';
import { defineModule } from '../../core/registry';
import type { RouteContext } from '../../types';
import {
  BUILT_IN_SORT_OPTIONS,
  createSortRegistry,
  sortEntryIds,
  type SortOptionDef,
  type SortOptionRegistry
} from './sortOptions';

export {
  BUILT_IN_SORT_OPTIONS,
  createSortRegistry,
  fuzzyDateToNumber,
  getNestedValue,
  sortEntryIds,
  type FuzzyDateLike,
  type SortDirection,
  type SortEntryRecord,
  type SortOptionDef,
  type SortOptionRegistry
} from './sortOptions';

// Exclude `/compare` subroutes while matching `/animelist/*` and `/mangalist/*` category URLs.
const USER_LIST_RE = /^\/(?:user\/([^/]+)\/)?(animelist|mangalist)(?:\/(?!compare(?:\/|$)).*)?$/i;

const defaultRegistry: SortOptionRegistry = createSortRegistry(BUILT_IN_SORT_OPTIONS);

/**
 * Registers a custom sort option definition in the default `listSort` registry.
 * @param def Sort option descriptor to add or replace.
 */
export function registerSortOption(def: SortOptionDef): void {
  defaultRegistry.register(def);
}

type ListSectionEntriesGetter = (this: any) => any[];
type ListSectionEntriesHook = (sectionVm: any, origFn: ListSectionEntriesGetter) => any[];

interface PatchedListSectionSortEntry {
  origFn: ListSectionEntriesGetter;
  wrappedFn: ListSectionEntriesGetter;
  activeHook: ListSectionEntriesHook | null;
}

const patchedListSectionCtors = new WeakMap<object, PatchedListSectionSortEntry>();
const originalSortOptionsByFilters = new WeakMap<object, Record<string, string>>();

const getPageWin = (): any => (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window);

// Under Firefox Xray vision, Vue attaches `__vue__` on the unwrapped page DOM element.
const getVueInstance = (el: Element | null | undefined): any =>
  (el as any)?.wrappedJSObject?.__vue__ ?? (el as any)?.__vue__ ?? null;

// Export hook wrappers into the page compartment so page-realm Vue computed watchers
// can invoke them without Firefox Xray permission errors.
const wrapForPage = <T extends (...args: any[]) => any>(fn: T, pageWin: any): T => {
  const exp = (globalThis as any).exportFunction;
  if (typeof exp === 'function') {
    try {
      return exp(fn, pageWin);
    } catch {}
  }
  return fn;
};

function findListFiltersVm(rootVm: any): any {
  const seen = new Set<any>();
  const stack: any[] = rootVm ? [rootVm] : [];
  while (stack.length > 0) {
    const vm = stack.pop();
    if (!vm || seen.has(vm)) continue;
    seen.add(vm);
    if (vm.$options?._componentTag === 'list-filters') return vm;
    const children = vm.$children;
    if (Array.isArray(children) || (children && typeof children.length === 'number')) {
      for (let i = 0; i < children.length; i++) stack.push(children[i]);
    }
  }
  return null;
}

function findListSectionVms(rootVm: any): any[] {
  const found: any[] = [];
  const seen = new Set<any>();
  const stack: any[] = rootVm ? [rootVm] : [];
  while (stack.length > 0) {
    const vm = stack.pop();
    if (!vm || seen.has(vm)) continue;
    seen.add(vm);
    if (vm.$options?._componentTag === 'list-section') found.push(vm);
    const children = vm.$children;
    if (Array.isArray(children) || (children && typeof children.length === 'number')) {
      for (let i = 0; i < children.length; i++) stack.push(children[i]);
    }
  }
  return found;
}

function findSortSelectVm(filtersVm: any): any {
  const el = filtersVm?.$el;
  if (el && typeof el.querySelector === 'function') {
    const input = el.querySelector('input[placeholder="Sort"]');
    const selectEl = input?.closest?.('.el-select');
    const vm = getVueInstance(selectEl);
    if (vm) return vm;
  }
  const seen = new Set<any>();
  const stack: any[] = filtersVm ? [filtersVm] : [];
  while (stack.length > 0) {
    const vm = stack.pop();
    if (!vm || seen.has(vm)) continue;
    seen.add(vm);
    if (vm.$attrs?.placeholder === 'Sort' || vm.$props?.placeholder === 'Sort') return vm;
    const children = vm.$children;
    if (Array.isArray(children) || (children && typeof children.length === 'number')) {
      for (let i = 0; i < children.length; i++) stack.push(children[i]);
    }
  }
  return null;
}

function sortMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i];
    if (key !== bKeys[i] || a[key] !== b[key]) return false;
  }
  return true;
}

function buildPageObject(entries: Record<string, string>, pageWin: any): Record<string, string> {
  const PageObject = pageWin?.Object && pageWin.Object !== Object ? pageWin.Object : Object;
  const out = new PageObject();
  for (const label of Object.keys(entries)) {
    out[label] = entries[label];
  }
  return out;
}

function refreshSortSelectLabel(filtersVm: any): void {
  const sync = () => {
    const selectVm = findSortSelectVm(filtersVm);
    if (selectVm && typeof selectVm.setSelected === 'function') {
      try {
        selectVm.setSelected();
      } catch {}
    }
  };
  if (typeof filtersVm?.$nextTick === 'function') {
    try {
      filtersVm.$nextTick(wrapForPage(sync, getPageWin()));
      return;
    } catch {}
  }
  sync();
}

function patchListSectionCtor(sectionVm: any, hook: ListSectionEntriesHook, pageWin: any): PatchedListSectionSortEntry | null {
  const ctor = sectionVm?.constructor;
  const computed = ctor?.options?.computed;
  if (!ctor || !computed || typeof computed.listEntries !== 'function') return null;

  let entry = patchedListSectionCtors.get(ctor);
  if (!entry) {
    const origFn: ListSectionEntriesGetter = computed.listEntries;
    const newEntry: PatchedListSectionSortEntry = {
      origFn,
      wrappedFn: origFn,
      activeHook: hook
    };
    const wrappedFn: ListSectionEntriesGetter = wrapForPage(function (this: any) {
      return newEntry.activeHook ? newEntry.activeHook(this, newEntry.origFn) : newEntry.origFn.call(this);
    }, pageWin);
    newEntry.wrappedFn = wrappedFn;
    computed.listEntries = wrappedFn;
    patchedListSectionCtors.set(ctor, newEntry);
    entry = newEntry;
  } else {
    entry.activeHook = hook;
  }

  // Replace the already-created watcher getter on existing instances so current sections pick up the hook.
  const watcher = sectionVm?._computedWatchers?.listEntries;
  if (watcher && watcher.getter !== entry.wrappedFn) {
    watcher.getter = entry.wrappedFn;
  }

  return entry;
}

function ensureExtrasLoaded(rootVm: any, requestedForList: Set<string>): void {
  const store = rootVm?.$store;
  const listKey = store?.state?.medialist?.currentList;
  const loaded = listKey ? store?.state?.medialist?.lazyLoaded?.extras?.[listKey] : false;
  const loading = listKey ? store?.state?.medialist?.lazyLoading?.extras?.[listKey] : false;
  const dedupeKey = typeof listKey === 'string' && listKey ? listKey : '__current__';
  if (loaded || loading || requestedForList.has(dedupeKey)) return;
  if (typeof rootVm?.fetchListExtras === 'function') {
    requestedForList.add(dedupeKey);
    try {
      rootVm.fetchListExtras();
    } catch {}
  }
}

/**
 * Installs extended sort dropdown options and `listEntries` sorting on AniList user lists.
 * Designed to compose alongside `fuzzySearch` (which patches `filteredEntries` separately).
 * @param ctx Feature context slice providing `onRoute`, `signal`, and optional `log`.
 * @param opts Optional custom registry and enablement predicate for testing or extension.
 */
export function setupListSort(
  ctx: {
    onRoute: (pattern: RegExp, handler: (rc: RouteContext) => void) => unknown;
    signal: AbortSignal;
  },
  opts?: {
    registry?: SortOptionRegistry;
    isEnabled?: () => boolean;
    debugLog?: (...args: any[]) => void;
  }
): void {
  const registry = opts?.registry ?? defaultRegistry;
  const isEnabled = opts?.isEnabled ?? (() => true);
  const debugLog = (...args: any[]) => opts?.debugLog?.(...args);

  ctx.onRoute(USER_LIST_RE, (rc: RouteContext) => {
    if (!isEnabled()) return;

    const pageWin = getPageWin();
    const pageArrayCtor = pageWin?.Array && pageWin.Array !== Array ? pageWin.Array : Array;
    const requestedExtras = new Set<string>();
    const patchedEntries = new Set<PatchedListSectionSortEntry>();
    let patchedFiltersVm: any = null;
    let activeRootVm: any = null;
    let cleanedUp = false;

    const sortHook: ListSectionEntriesHook = (sectionVm, origFn) => {
      const sortKey = typeof sectionVm?.sort === 'string' ? sectionVm.sort : '';
      const def = registry.get(sortKey);
      if (!def || def.native) {
        return origFn.call(sectionVm);
      }
      if (def.needsExtras && activeRootVm) {
        ensureExtrasLoaded(activeRootVm, requestedExtras);
      }
      const filtered = sectionVm?.filteredEntries;
      const source = Array.isArray(filtered) || (filtered && typeof filtered.length === 'number') ? filtered : [];
      return sortEntryIds(source, def, sectionVm?.$store ?? activeRootVm?.$store, pageArrayCtor);
    };

    const syncVueBindings = (): void => {
      if (cleanedUp || rc.signal.aborted || !isEnabled()) return;

      const rootVm = getVueInstance(document.querySelector('.medialist'));
      if (!rootVm) return;
      activeRootVm = rootVm;

      const filtersVm = findListFiltersVm(rootVm);
      if (filtersVm && filtersVm.sortOptions && typeof filtersVm.sortOptions === 'object') {
        if (!originalSortOptionsByFilters.has(filtersVm)) {
          originalSortOptionsByFilters.set(filtersVm, filtersVm.sortOptions);
          debugLog('Captured native sortOptions on list-filters');
        }
        const desired = registry.buildDropdownMap();
        if (patchedFiltersVm !== filtersVm || !sortMapsEqual(filtersVm.sortOptions, desired)) {
          filtersVm.sortOptions = buildPageObject(desired, pageWin);
          patchedFiltersVm = filtersVm;
          refreshSortSelectLabel(filtersVm);
          debugLog('Applied extended sort options:', Object.keys(desired).length);
        }
      }

      const sections = findListSectionVms(rootVm);
      for (const sec of sections) {
        const entry = patchListSectionCtor(sec, sortHook, pageWin);
        if (entry) patchedEntries.add(entry);
      }
    };

    const resetSortIfCustom = (rootVm: any): void => {
      if (!rootVm) return;
      const current = typeof rootVm.sort === 'string' ? rootVm.sort : '';
      if (!current) return;
      const def = registry.get(current);
      if (def && !def.native) {
        const fallback = registry.getFallbackKey(current);
        try {
          rootVm.sort = fallback;
          debugLog(`Reset custom sort "${current}" back to "${fallback}"`);
        } catch {}
      }
    };

    const teardown = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;

      // Only reset an active custom sort when the feature itself is disposed, not on category subroute switches.
      if (ctx.signal.aborted) {
        resetSortIfCustom(activeRootVm);
      }

      if (patchedFiltersVm) {
        const orig = originalSortOptionsByFilters.get(patchedFiltersVm);
        if (orig) {
          try {
            patchedFiltersVm.sortOptions = orig;
            refreshSortSelectLabel(patchedFiltersVm);
          } catch {}
        }
        patchedFiltersVm = null;
      }

      for (const entry of patchedEntries) {
        if (entry.activeHook === sortHook) {
          entry.activeHook = null;
        }
      }
      patchedEntries.clear();
    };

    rc.ready(syncVueBindings);
    rc.onBodyMutation(syncVueBindings);
    rc.onCleanup(teardown);
  });
}

defineModule({
  id: 'listSort',
  key: 'listSortEnabled',
  section: 'AniList Enhancements',
  layer: 'feature',
  requiresReload: false,
  title: 'Extended List Sort Options',
  help: 'Show sort direction indicators in the list sort dropdown and add reverse sorting for every built-in AniList sort option.',
  debug: {
    label: 'List Sort',
    title: 'List Sort Debug',
    help: 'Log sort dropdown patching, custom sort fallback resets, and lazy extra loads.'
  },
  setup(ctx) {
    setupListSort(ctx, { debugLog: (...args) => ctx.log.debug(...args) });
  }
});
