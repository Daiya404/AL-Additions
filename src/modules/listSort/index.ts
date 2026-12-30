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

/** Depth-first walk over a Vue 2 component tree, yielding each VM once. */
function* walkVms(rootVm: any): Generator<any> {
  const seen = new Set<any>();
  const stack: any[] = [rootVm];
  while (stack.length > 0) {
    const vm = stack.pop();
    if (!vm || seen.has(vm)) continue;
    seen.add(vm);
    yield vm;
    const children = vm.$children;
    if (children && typeof children.length === 'number') {
      for (let i = 0; i < children.length; i++) stack.push(children[i]);
    }
  }
}

function findVm(rootVm: any, matches: (vm: any) => boolean): any {
  for (const vm of walkVms(rootVm)) {
    if (matches(vm)) return vm;
  }
  return null;
}

const hasTag = (tag: string) => (vm: any): boolean => vm.$options?._componentTag === tag;

const findSortSelectEl = (filtersVm: any): HTMLElement | null =>
  filtersVm?.$el?.querySelector?.('input[placeholder="Sort"]')?.closest?.('.el-select') ?? null;

function findSortSelectVm(filtersVm: any): any {
  return (
    getVueInstance(findSortSelectEl(filtersVm)) ??
    findVm(filtersVm, (vm) => vm.$attrs?.placeholder === 'Sort' || vm.$props?.placeholder === 'Sort')
  );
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

const DIRECTION_BUTTON_CLASS = 'list-sort-direction';

/** The dropdown's own value is what the user sees; the root VM is only a fallback. */
function readCurrentSort(filtersVm: any, rootVm: any): string {
  const selected = findSortSelectVm(filtersVm)?.value;
  if (typeof selected === 'string' && selected) return selected;
  return typeof rootVm?.sort === 'string' ? rootVm.sort : '';
}

/** Three bars: growing downwards for ascending, shrinking for descending. */
function createBarsIcon(descending: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const widths = descending ? [14, 10, 6] : [6, 10, 14];
  widths.forEach((width, i) => {
    const bar = document.createElementNS(ns, 'rect');
    bar.setAttribute('x', '1');
    bar.setAttribute('y', String(2 + i * 5));
    bar.setAttribute('width', String(width));
    bar.setAttribute('height', '2');
    bar.setAttribute('rx', '1');
    svg.appendChild(bar);
  });
  return svg;
}

/** Shrinks the Sort select to 80% and keeps a direction toggle in the remaining 20%. */
function syncDirectionButton(
  filtersVm: any,
  registry: SortOptionRegistry,
  currentKey: string,
  onToggle: () => void
): HTMLButtonElement | null {
  const selectEl = findSortSelectEl(filtersVm);
  if (!selectEl) return null;

  let button = selectEl.parentElement?.querySelector<HTMLButtonElement>(`.${DIRECTION_BUTTON_CLASS}`);
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = DIRECTION_BUTTON_CLASS;
    button.style.cssText =
      'width:20%;height:32px;margin-left:6px;padding:0;border:0;border-radius:4px;cursor:pointer;' +
      'vertical-align:top;background:rgb(var(--color-foreground));color:rgb(var(--color-text));';
    button.addEventListener('click', onToggle);
    selectEl.style.width = 'calc(80% - 6px)';
    selectEl.insertAdjacentElement('afterend', button);
  }

  // Only write on change, so this doesn't retrigger the body mutation observer forever.
  const descending = registry.get(currentKey)?.direction === 'desc';
  const direction = descending ? 'desc' : 'asc';
  const title = descending ? 'Descending. Click to sort ascending.' : 'Ascending. Click to sort descending.';
  if (button.dataset.direction !== direction) {
    button.dataset.direction = direction;
    button.textContent = '';
    button.appendChild(createBarsIcon(descending));
  }
  if (button.title !== title) {
    button.title = title;
    button.setAttribute('aria-label', title);
  }
  const disabled = !registry.getToggleKey(currentKey);
  if (button.disabled !== disabled) button.disabled = disabled;
  return button;
}

function removeDirectionButton(button: HTMLButtonElement): void {
  const selectEl = button.previousElementSibling as HTMLElement | null;
  if (selectEl) selectEl.style.width = '';
  button.remove();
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

    // Stop AniList's `transition: .15s` shorthand (`all`) from animating `padding-bottom`
    // and bottom corner radii when sorting swaps rows into or out of `:last-child`.
    // Use (0,4,0) specificity to beat AniList's `.medialist.list .entry` / `.medialist.compact .entry`
    // (0,3,0) regardless of stylesheet insertion order.
    rc.addStyle?.(
      '.medialist.list .entry.row,.medialist.compact .entry.row{transition-property:background-color,color,box-shadow,opacity}'
    );

    const pageWin = getPageWin();
    const pageArrayCtor = pageWin?.Array && pageWin.Array !== Array ? pageWin.Array : Array;
    const requestedExtras = new Set<string>();
    const patchedEntries = new Set<PatchedListSectionSortEntry>();
    let patchedFiltersVm: any = null;
    let activeRootVm: any = null;
    let directionButton: HTMLButtonElement | null = null;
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

    const toggleDirection = (): void => {
      const filtersVm = patchedFiltersVm;
      const next = registry.getToggleKey(readCurrentSort(filtersVm, activeRootVm));
      if (!next) return;

      // Sections created since the last sync need the hook before the sort changes.
      syncVueBindings();

      // Emit what picking a dropdown option emits, so AniList runs its own update path.
      const selectVm = findSortSelectVm(filtersVm);
      if (selectVm && typeof selectVm.$emit === 'function') {
        selectVm.$emit('input', next);
        selectVm.$emit('change', next);
      } else {
        activeRootVm.sort = next;
      }
      if (typeof filtersVm?.$nextTick === 'function') {
        filtersVm.$nextTick(wrapForPage(syncVueBindings, getPageWin()));
      }
    };

    const syncVueBindings = (): void => {
      if (cleanedUp || rc.signal.aborted || !isEnabled()) return;

      const rootVm = getVueInstance(document.querySelector('.medialist'));
      if (!rootVm) return;
      activeRootVm = rootVm;

      const filtersVm = findVm(rootVm, hasTag('list-filters'));
      if (filtersVm && filtersVm.sortOptions && typeof filtersVm.sortOptions === 'object') {
        if (!originalSortOptionsByFilters.has(filtersVm)) {
          originalSortOptionsByFilters.set(filtersVm, filtersVm.sortOptions);
          debugLog('Captured native sortOptions on list-filters');
        }
        const currentSort = readCurrentSort(filtersVm, rootVm);
        const desired = registry.buildDropdownMap(currentSort);
        if (patchedFiltersVm !== filtersVm || !sortMapsEqual(filtersVm.sortOptions, desired)) {
          filtersVm.sortOptions = buildPageObject(desired, pageWin);
          patchedFiltersVm = filtersVm;
          refreshSortSelectLabel(filtersVm);
          debugLog('Applied extended sort options:', Object.keys(desired).length);
        }
        directionButton = syncDirectionButton(filtersVm, registry, currentSort, toggleDirection);
      }

      const isSection = hasTag('list-section');
      for (const sec of walkVms(rootVm)) {
        if (!isSection(sec)) continue;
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

      if (directionButton) {
        removeDirectionButton(directionButton);
        directionButton = null;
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
  help: 'Add an ascending/descending button beside the list sort dropdown for every built-in AniList sort option.',
  debug: {
    label: 'List Sort',
    title: 'List Sort Debug',
    help: 'Log sort dropdown patching, custom sort fallback resets, and lazy extra loads.'
  },
  setup(ctx) {
    setupListSort(ctx, { debugLog: (...args) => ctx.log.debug(...args) });
  }
});