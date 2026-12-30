import type { CleanupFn, FeatureContext, RouteContext } from '../../types';
import type { MediaListEntryItem } from '../../api/anilist';
import { esc, isAbortError } from '../../utils/helpers';
import {
  MISSING_STATUS,
  compareEntries,
  getEntryData,
  isComparePage,
  normalizeSearchPlain,
  normalizeStatus,
  resolvePresence,
  type CompareFuzzyItem,
  type CompareState,
  type EntryData
} from './data';
import {
  applyFilter,
  disableNativeScrollers,
  setLoadIndicator,
  setMainLoadingState,
  setNativeEmptySuppressed,
  setPresenceFallbackMode,
  triggerSort,
  updateSortArrows,
  updateStatusCounts
} from './dom';

/**
 * Finds the Vue component instance owning AniList's compare view.
 * @returns Vue instance if mounted, otherwise `null`.
 */
function getCompareVue(): any {
  const scrollerEl = document.querySelector('.scroller');
  if (scrollerEl && (scrollerEl as any).__vue__?.$parent) {
    return (scrollerEl as any).__vue__.$parent;
  }
  const compareEl = document.querySelector('.compare');
  if (compareEl && (compareEl as any).__vue__) {
    return (compareEl as any).__vue__;
  }
  return null;
}

/**
 * Creates the RPC blocker predicate for `compareWithAuthList` queries on compare routes.
 * Stops blocking once `state.loadFailed` is set so AniList's native scroller can take over as fallback.
 * @param state Mutable compare view state checked for `loadFailed`.
 * @returns Predicate returning `true` when an outgoing GraphQL query should be blocked.
 */
export function createCompareRpcBlocker(state: CompareState) {
  return (q?: string, vars?: any): boolean =>
    !state.loadFailed &&
    isComparePage() &&
    (/\bcompareWithAuthList\b/i.test(q || '') || Boolean(vars?.compareWithAuthList));
}

/**
 * Extracts target username and list media type from `/user/<name>/(animelist|mangalist)/compare`.
 * @param pathname URL pathname to parse. Defaults to `location.pathname`.
 * @returns Decoded target username and media type, or `null` when unmatched.
 */
function parseCompareRoute(pathname = location.pathname): { userName: string; type: 'ANIME' | 'MANGA' } | null {
  const m = pathname.match(/^\/user\/([^/]+)\/(animelist|mangalist)\/compare(?:\/|$)/i);
  if (!m) return null;
  let userName = m[1];
  try {
    userName = decodeURIComponent(userName);
  } catch {}
  const isManga = m[2].toLowerCase().startsWith('manga');
  return {
    userName,
    type: isManga ? 'MANGA' : 'ANIME'
  };
}

/**
 * Resolves the authenticated viewer and target comparison user (IDs and names) using
 * route params, query string, Vue component state, cache bridge maps, and `rc.api.viewer`.
 * @param ctx Feature context providing session and cache bridge hooks.
 * @param rc Route context providing API access and abort signal.
 * @returns Resolved viewer/target identifiers and media type.
 */
async function resolveCompareUsers(
  ctx: FeatureContext<true>,
  rc: RouteContext
): Promise<{
  viewerId?: number;
  viewerName?: string;
  otherId?: number;
  otherName?: string;
  type: 'ANIME' | 'MANGA';
}> {
  const route = parseCompareRoute();
  const type: 'ANIME' | 'MANGA' =
    route?.type || (location.pathname.toLowerCase().includes('mangalist') ? 'MANGA' : 'ANIME');
  const bridge = ctx.hooks.getCacheBridge();
  const userMap = bridge?.getUserMap();
  const idMap = bridge?.getIdMap();

  let otherName: string | undefined = route?.userName;
  let otherId: number | undefined;

  if (!otherName) {
    const queryUser = new URLSearchParams(location.search).get('user');
    if (queryUser) otherName = queryUser;
  }

  const vue = getCompareVue();
  if (vue) {
    if (!otherName) otherName = vue.user?.name || vue.userName || undefined;
    if (!otherId) otherId = Number(vue.user?.id || vue.userId) || undefined;
  }

  if (otherName && !otherId && userMap) {
    otherId = userMap.get(otherName.toLowerCase());
  }

  if (otherName && otherId) {
    userMap?.set(otherName.toLowerCase(), otherId);
    idMap?.set(otherId, otherName);
  }

  const snap = ctx.session.peek({ reconcile: true });
  let viewerId = snap.userId || undefined;
  let viewerName = snap.username || undefined;

  if (!viewerId || !viewerName) {
    const viewer = await rc.api.viewer(false, { signal: rc.signal });
    if (viewer) {
      viewerId = viewer.id;
      viewerName = viewer.name;
    }
  }

  if (!viewerId && viewerName && userMap) {
    viewerId = userMap.get(viewerName.toLowerCase());
  }

  return { viewerId, viewerName, otherId, otherName, type };
}

/**
 * Rejects non-HTTP(S) cover URLs before assigning `img.src`.
 * @param url Candidate cover image URL.
 * @returns Trimmed HTTP(S) URL, or an empty string if invalid.
 */
function safeCoverUrl(url: string | undefined): string {
  const trimmed = String(url || '').trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

function resolveCompareCoverUrl(otherEntry: MediaListEntryItem | null, myEntry: MediaListEntryItem | null): string {
  return (
    safeCoverUrl(otherEntry?.media?.coverImage?.medium) ||
    safeCoverUrl(otherEntry?.media?.coverImage?.large) ||
    safeCoverUrl(otherEntry?.media?.coverImage?.extraLarge) ||
    safeCoverUrl(myEntry?.media?.coverImage?.medium) ||
    safeCoverUrl(myEntry?.media?.coverImage?.large) ||
    safeCoverUrl(myEntry?.media?.coverImage?.extraLarge)
  );
}

/**
 * Builds a single `.entry` row mirroring AniList's Vue scoped attributes (`data-v-*`) so
 * native compare styling and tier-label selectors apply seamlessly.
 * Either `otherEntry` or `myEntry` may be `null` for one-sided rows.
 * @param otherEntry Target user's media list entry, or `null` when absent.
 * @param myEntry Viewer's media list entry, or `null` when absent.
 * @param type Media list type (`ANIME` or `MANGA`).
 * @param safeOtherName HTML-escaped display name of the other user.
 * @param scopeAttr Optional Vue scoped CSS attribute (`data-v-*`) to mirror.
 * @param showCovers Whether to render cover thumbnails. Defaults to `true`.
 * @returns Constructed row element with pre-seeded `_alaCompareData`.
 */
function buildCompareRow(
  otherEntry: MediaListEntryItem | null,
  myEntry: MediaListEntryItem | null,
  type: 'ANIME' | 'MANGA',
  safeOtherName: string,
  scopeAttr: string | undefined,
  showCovers = true
): { row: HTMLElement; fuzzyItem: CompareFuzzyItem } {
  const ref = otherEntry ?? myEntry!;
  const mediaId = ref.mediaId;
  const title =
    otherEntry?.media?.title?.userPreferred ||
    otherEntry?.media?.title?.romaji ||
    otherEntry?.media?.title?.english ||
    myEntry?.media?.title?.userPreferred ||
    myEntry?.media?.title?.romaji ||
    myEntry?.media?.title?.english ||
    'Unknown';

  const yourMissing = !myEntry;
  const otherMissing = !otherEntry;
  const yourScore = yourMissing ? 0 : myEntry.score || 0;
  const otherScore = otherMissing ? 0 : otherEntry.score || 0;
  const yourStatus = yourMissing ? MISSING_STATUS : normalizeStatus(myEntry.status);
  const otherStatus = otherMissing ? MISSING_STATUS : normalizeStatus(otherEntry.status);
  const presence = resolvePresence(yourMissing, otherMissing);

  const yourScoreText = yourMissing ? '—' : String(yourScore > 0 ? yourScore : 0);
  const otherScoreText = otherMissing ? '—' : String(otherScore > 0 ? otherScore : 0);
  const yourMissingCls = yourMissing ? ' ala-missing' : '';
  const otherMissingCls = otherMissing ? ' ala-missing' : '';

  const row = document.createElement('div');
  row.className = 'entry';
  if (scopeAttr) row.setAttribute(scopeAttr, '');
  const attrStr = scopeAttr ? ` ${scopeAttr}=""` : '';
  row.innerHTML = `
    <div class="title"${attrStr}>
      <a href="/${type.toLowerCase()}/${mediaId}/" class=""${attrStr}></a>
    </div>
    <div class="score${yourMissingCls}" label="Score" score="${yourScore}"${attrStr}><span>${yourScoreText}</span></div>
    <div class="score${otherMissingCls}" label="${safeOtherName}'s Score" score="${otherScore}"${attrStr}><span>${otherScoreText}</span></div>
    <div class="status${yourMissingCls}" label="Your Status"${attrStr}><span>${yourStatus}</span></div>
    <div class="status${otherMissingCls}" label="${safeOtherName}'s Status"${attrStr}><span>${otherStatus}</span></div>
  `;

  const titleCell = row.querySelector<HTMLElement>('.title');
  const link = titleCell?.querySelector<HTMLAnchorElement>('a') ?? null;
  if (link) link.textContent = title;

  const coverUrl = showCovers ? resolveCompareCoverUrl(otherEntry, myEntry) : '';
  if (titleCell && link && coverUrl) {
    titleCell.classList.add('ala-has-cover');
    const img = document.createElement('img');
    img.className = 'ala-compare-cover';
    img.src = coverUrl;
    img.alt = '';
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    img.width = 24;
    img.height = 34;
    img.addEventListener(
      'error',
      () => {
        img.remove();
        titleCell.classList.remove('ala-has-cover');
      },
      { once: true }
    );
    titleCell.insertBefore(img, link);
  }

  const mergedTitle = {
    userPreferred: otherEntry?.media?.title?.userPreferred ?? myEntry?.media?.title?.userPreferred ?? null,
    romaji: otherEntry?.media?.title?.romaji ?? myEntry?.media?.title?.romaji ?? null,
    english: otherEntry?.media?.title?.english ?? myEntry?.media?.title?.english ?? null,
    native: otherEntry?.media?.title?.native ?? myEntry?.media?.title?.native ?? null
  };
  const searchTitles = Array.from(
    new Set(
      [
        otherEntry?.media?.title?.userPreferred,
        otherEntry?.media?.title?.romaji,
        otherEntry?.media?.title?.english,
        otherEntry?.media?.title?.native,
        myEntry?.media?.title?.userPreferred,
        myEntry?.media?.title?.romaji,
        myEntry?.media?.title?.english,
        myEntry?.media?.title?.native
      ]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map(normalizeSearchPlain)
        .filter(Boolean)
    )
  );

  // Pre-seed cached EntryData so subsequent filter/sort passes skip DOM parsing.
  const data: EntryData = {
    el: row,
    mediaId,
    title,
    searchTitles,
    yourScore,
    otherScore,
    yourStatus,
    otherStatus,
    yourMissing,
    otherMissing,
    presence
  };
  (row as any)._alaCompareData = data;
  return { row, fuzzyItem: { id: mediaId, title: mergedTitle } };
}

/**
 * Creates or updates `#ala-compare-table` with sorted matched rows and empty-state handling.
 * @param state Mutable compare view state.
 * @param compareRoot Native `.compare` root used to locate `.ala-compare-main`.
 * @param type Media list type (`ANIME` or `MANGA`).
 * @param safeOtherName HTML-escaped display name of the other user.
 * @param scopeAttr Optional Vue scoped CSS attribute (`data-v-*`) to mirror.
 * @param matchedNodes Row elements present in both users' lists.
 * @returns Mounted `#ala-compare-table` element, or `null` if no parent container exists.
 */
function mountCompareTable(
  state: CompareState,
  compareRoot: HTMLElement,
  type: 'ANIME' | 'MANGA',
  safeOtherName: string,
  scopeAttr: string | undefined,
  matchedNodes: HTMLElement[]
): HTMLElement | null {
  const main = compareRoot.parentElement || document.querySelector('.ala-compare-main');
  if (!main) return null;

  let customTable = main.querySelector<HTMLElement>('#ala-compare-table');
  if (!customTable) {
    customTable = document.createElement('div');
    customTable.id = 'ala-compare-table';
    customTable.className = 'compare';
    if (scopeAttr) customTable.setAttribute(scopeAttr, '');
    main.appendChild(customTable);
  }

  let customHeader = customTable.querySelector<HTMLElement>('.entry.header');
  if (!customHeader) {
    customHeader = document.createElement('div');
    customHeader.className = 'entry header';
    if (scopeAttr) customHeader.setAttribute(scopeAttr, '');
    const attrStr = scopeAttr ? ` ${scopeAttr}=""` : '';
    customHeader.innerHTML = `
      <div class="title ala-sortable-header"${attrStr}>
        <div class="ala-header-wrap"><span class="ala-header-label">Title</span></div>
      </div>
      <div class="score ala-sortable-header"${attrStr}>
        <div class="ala-header-wrap"><span class="ala-header-label">Your Score</span></div>
      </div>
      <div class="score ala-sortable-header"${attrStr}>
        <div class="ala-header-wrap"><span class="ala-header-label">${safeOtherName}'s Score</span></div>
      </div>
      <div class="status"${attrStr}>
        <span class="ala-header-label">Your Status</span>
      </div>
      <div class="status"${attrStr}>
        <span class="ala-header-label">${safeOtherName}'s Status</span>
      </div>
    `;
    customTable.appendChild(customHeader);

    const titleH = customHeader.querySelector<HTMLElement>('.title');
    const scores = customHeader.querySelectorAll<HTMLElement>('.score');
    titleH?.addEventListener('click', () => triggerSort(state, 'title', compareRoot));
    scores[0]?.addEventListener('click', () => triggerSort(state, 'yourScore', compareRoot));
    scores[1]?.addEventListener('click', () => triggerSort(state, 'otherScore', compareRoot));
  }

  const titleH = customHeader.querySelector<HTMLElement>('.title');
  const scores = customHeader.querySelectorAll<HTMLElement>('.score');
  updateSortArrows(titleH, scores[0] || null, scores[1] || null, state.activeSortCol, state.activeSortDir);

  matchedNodes.sort((a, b) => compareEntries(getEntryData(a), getEntryData(b), state.activeSortCol, state.activeSortDir));

  state.isMutatingDOM = true;
  try {
    customTable.querySelectorAll('.entry:not(.header)').forEach((el) => el.remove());

    const frag = document.createDocumentFragment();
    for (const el of matchedNodes) frag.appendChild(el);
    customTable.appendChild(frag);

    if (matchedNodes.length === 0) {
      let empty = customTable.querySelector<HTMLElement>('.no-results');
      if (!empty) {
        empty = document.createElement('div');
        empty.className = 'no-results';
        empty.textContent = `You don't have any ${type.toLowerCase()} in common ｡ﾟヽ(ﾟ´Д｀)ﾉﾟ｡`;
        customTable.appendChild(empty);
      }
      customHeader.style.display = 'none';
    } else {
      customTable.querySelector('.no-results')?.remove();
      customHeader.style.display = '';
    }

    const emptyEl = customTable.querySelector('.ala-compare-empty');
    if (emptyEl) customTable.appendChild(emptyEl);
  } finally {
    state.isMutatingDOM = false;
  }

  return customTable;
}

/**
 * Fetches both users' full `MediaListCollection` in parallel, intersects shared media IDs,
 * mounts `#ala-compare-table`, and disables AniList's native paginated scroller on success.
 * @param ctx Feature context providing logging and prefetch-pause hooks.
 * @param rc Route context providing API access, timers, cleanup, and abort signal.
 * @param state Mutable compare view state.
 * @param compareRoot Native `.compare` table element to hide on success.
 * @param sidebar Sidebar element hosting the status filter and loading indicator.
 * @param showCovers Whether to render cover thumbnails on matched rows. Defaults to `true`.
 */
export async function loadAllEntriesViaMediaList(
  ctx: FeatureContext<true>,
  rc: RouteContext,
  state: CompareState,
  compareRoot: HTMLElement,
  sidebar: HTMLElement,
  showCovers = true
): Promise<void> {
  if (state.isLoadingAll || state.isCompareLoaded || state.loadFailed || rc.signal.aborted) return;
  state.isLoadingAll = true;
  const abortState = { abort: false };
  state.loadAbortState = abortState;
  setNativeEmptySuppressed(true);
  setMainLoadingState(compareRoot, true);
  // Pause background list prefetches while we saturate the API for both full lists.
  state.prefetchRelease?.();
  const releasePrefetch = ctx.hooks.setPrefetchPaused(true);
  state.prefetchRelease = releasePrefetch;
  rc.onCleanup(releasePrefetch);

  // Delay the sidebar text indicator slightly to avoid flashing on fast cache hits.
  let cancelIndicatorTimer: CleanupFn | null = rc.timeout(() => {
    cancelIndicatorTimer = null;
    if (!abortState.abort && !rc.signal.aborted && isComparePage()) {
      setLoadIndicator(sidebar, 'Loading full compare list...');
    }
  }, 250);

  try {
    const { viewerId, viewerName, otherId, otherName, type } = await resolveCompareUsers(ctx, rc);
    if (abortState.abort || rc.signal.aborted || !isComparePage()) return;

    const viewerTarget = viewerId || viewerName;
    const otherTarget = otherId || otherName;

    if (!viewerTarget || !otherTarget) {
      ctx.log.debug('Missing viewer or other user for getMediaList, keeping fallback');
      if (state.loadAbortState === abortState && !abortState.abort && !rc.signal.aborted) {
        state.loadFailed = true;
        setPresenceFallbackMode(sidebar, true);
      }
      return;
    }

    const [myListRes, otherListRes] = await Promise.all([
      rc.api.getMediaList(viewerTarget, type, {
        userId: viewerId,
        userName: viewerId ? undefined : viewerName,
        signal: rc.signal
      }),
      rc.api.getMediaList(otherTarget, type, {
        userId: otherId,
        userName: otherId ? undefined : otherName,
        signal: rc.signal
      })
    ]);

    if (abortState.abort || rc.signal.aborted || !isComparePage()) return;

    const myMap = new Map<number, MediaListEntryItem>();
    for (const entry of myListRes.allEntries) {
      myMap.set(entry.mediaId, entry);
    }

    const displayOtherName = otherListRes.user?.name || otherName || 'User';
    const safeOtherName = esc(displayOtherName);
    const scopeAttr = Array.from(compareRoot.attributes)
      .map((a) => a.name)
      .find((n) => /^data-v-[a-f0-9]+$/i.test(n));

    // AniList custom lists can repeat the same mediaId; deduplicate across the full union so each title appears once.
    const seenMediaIds = new Set<number>();
    const unionNodes: HTMLElement[] = [];
    const fuzzyItems: CompareFuzzyItem[] = [];
    for (const otherEntry of otherListRes.allEntries) {
      const mediaId = otherEntry.mediaId;
      if (seenMediaIds.has(mediaId)) continue;
      seenMediaIds.add(mediaId);
      const myEntry = myMap.get(mediaId) ?? null;
      const { row, fuzzyItem } = buildCompareRow(otherEntry, myEntry, type, safeOtherName, scopeAttr, showCovers);
      unionNodes.push(row);
      fuzzyItems.push(fuzzyItem);
    }
    for (const myEntry of myListRes.allEntries) {
      const mediaId = myEntry.mediaId;
      if (seenMediaIds.has(mediaId)) continue;
      seenMediaIds.add(mediaId);
      const { row, fuzzyItem } = buildCompareRow(null, myEntry, type, safeOtherName, scopeAttr, showCovers);
      unionNodes.push(row);
      fuzzyItems.push(fuzzyItem);
    }

    ctx.log.debug('Loaded union entries via MediaListCollection:', unionNodes.length);

    const customTable = mountCompareTable(state, compareRoot, type, safeOtherName, scopeAttr, unionNodes);
    if (!customTable) return;

    setMainLoadingState(compareRoot, false);
    setNativeEmptySuppressed(false);
    // Keep the native .compare node hidden rather than removed so Vue teardown stays clean.
    compareRoot.style.display = 'none';
    disableNativeScrollers(compareRoot);

    state.mediaType = type;
    state.fuzzyItems = fuzzyItems;
    state.fuzzySession = null;
    state.lastProcessedCount = unionNodes.length;
    state.isCompareLoaded = true;

    setPresenceFallbackMode(sidebar, false);
    updateStatusCounts(state, sidebar, unionNodes);
    applyFilter(state, customTable, unionNodes);
  } catch (err) {
    // Guard against stale flights from an aborted route overwriting the active route's state.
    if (state.loadAbortState === abortState && !abortState.abort && !rc.signal.aborted && !isAbortError(err)) {
      state.loadFailed = true;
      setNativeEmptySuppressed(false);
      setPresenceFallbackMode(sidebar, true);
      ctx.log.error('CompareView getMediaList error:', err);
    }
  } finally {
    if (cancelIndicatorTimer) {
      cancelIndicatorTimer();
      cancelIndicatorTimer = null;
    }
    if (state.loadAbortState === abortState && !abortState.abort) {
      state.isLoadingAll = false;
      state.loadAbortState = null;
      setMainLoadingState(compareRoot, false);
      if (!state.isCompareLoaded) {
        setNativeEmptySuppressed(false);
      }
      if (state.prefetchRelease) {
        state.prefetchRelease();
        state.prefetchRelease = null;
      }
      setLoadIndicator(sidebar, null);
    }
  }
}
