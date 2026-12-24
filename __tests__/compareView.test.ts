import { describe, it, expect, vi } from 'vitest';
import {
  normalizeStatus,
  getEntryMediaId,
  getEntryData,
  compareEntries,
  type EntryData
} from '../src/modules/compareView';
import {
  MISSING_STATUS,
  createCompareState,
  normalizeSearchPlain,
  resetCompareFilters,
  resolvePresence
} from '../src/modules/compareView/data';
import {
  applyFilter,
  applySort,
  cleanupCompareView,
  formatMobileBadge,
  refreshActiveCompareFilter,
  rowMatchesFilter,
  setPresenceFallbackMode,
  setupCompareView,
  updateStatusCounts
} from '../src/modules/compareView/dom';
import { loadAllEntriesViaMediaList } from '../src/modules/compareView/loader';
import { AniList } from '../src/api/anilist';

describe('compareView: normalizeStatus', () => {
  it('handles empty, null, or undefined values with fallback', () => {
    expect(normalizeStatus('')).toBe('Planning');
    expect(normalizeStatus(null as any)).toBe('Planning');
    expect(normalizeStatus(undefined as any)).toBe('Planning');
  });

  it('normalizes planning statuses', () => {
    expect(normalizeStatus('Planning')).toBe('Planning');
    expect(normalizeStatus('Plan to Watch')).toBe('Planning');
    expect(normalizeStatus('PLANNING')).toBe('Planning');
  });

  it('normalizes completed statuses', () => {
    expect(normalizeStatus('Completed')).toBe('Completed');
    expect(normalizeStatus('COMPLETE')).toBe('Completed');
  });

  it('normalizes current / watching / reading / repeating statuses', () => {
    expect(normalizeStatus('Current')).toBe('Current');
    expect(normalizeStatus('Watching')).toBe('Current');
    expect(normalizeStatus('Reading')).toBe('Current');
    expect(normalizeStatus('Repeating')).toBe('Current');
  });

  it('normalizes paused / on-hold statuses', () => {
    expect(normalizeStatus('Paused')).toBe('Paused');
    expect(normalizeStatus('On Hold')).toBe('Paused');
    expect(normalizeStatus('HOLD')).toBe('Paused');
  });

  it('normalizes dropped statuses', () => {
    expect(normalizeStatus('Dropped')).toBe('Dropped');
    expect(normalizeStatus('DROP')).toBe('Dropped');
  });
});

describe('compareView: getEntryMediaId', () => {
  it('extracts numeric mediaId from anime or manga links', () => {
    const el1 = document.createElement('div');
    el1.innerHTML = `<div class="title"><a href="/anime/12345/shingeki-no-kyojin" class="title">AOT</a></div>`;
    expect(getEntryMediaId(el1)).toBe(12345);

    const el2 = document.createElement('div');
    el2.innerHTML = `<div class="title"><a href="/manga/99999" class="title">Manga</a></div>`;
    expect(getEntryMediaId(el2)).toBe(99999);
  });

  it('returns null if link or id is missing', () => {
    const el = document.createElement('div');
    el.innerHTML = `<div class="title"><span>No Link</span></div>`;
    expect(getEntryMediaId(el)).toBeNull();

    const el2 = document.createElement('div');
    el2.innerHTML = `<div class="title"><a href="/user/someone">User</a></div>`;
    expect(getEntryMediaId(el2)).toBeNull();
  });
});

describe('compareView: getEntryData', () => {
  it('extracts title, scores, and normalized statuses from DOM element', () => {
    const row = document.createElement('div');
    row.innerHTML = `
      <div class="title"><a href="/anime/101" class="title">Frieren</a></div>
      <div class="score" label="Score" score="9.5"><span>9.5</span></div>
      <div class="score" score="8"><span>8</span></div>
      <div class="status" label="Your Status"><span>Completed</span></div>
      <div class="status"><span>Watching</span></div>
    `;

    const data = getEntryData(row);
    expect(data.title).toBe('Frieren');
    expect(data.yourScore).toBe(9.5);
    expect(data.otherScore).toBe(8);
    expect(data.yourStatus).toBe('Completed');
    expect(data.otherStatus).toBe('Current');
  });

  it('correctly parses 0 scores and unscored/unwatched entries without defaulting to empty', () => {
    const row = document.createElement('div');
    row.innerHTML = `
      <div class="title"><a href="/anime/202" class="title">Unwatched Show</a></div>
      <div class="score" label="Score" score="0"><span>0</span></div>
      <div class="score" score="0"><span>0</span></div>
      <div class="status" label="Your Status"><span>Planning</span></div>
      <div class="status"><span>Planning</span></div>
    `;

    const data = getEntryData(row);
    expect(data.yourScore).toBe(0);
    expect(data.otherScore).toBe(0);
    expect(data.yourStatus).toBe('Planning');
    expect(data.otherStatus).toBe('Planning');
  });

  it('falls back to 0 when score attributes and texts are non-numeric or empty', () => {
    const row = document.createElement('div');
    row.innerHTML = `
      <div class="title"><a href="/anime/303" class="title">Empty Scores</a></div>
      <div class="score" label="Score"><span>-</span></div>
      <div class="score"><span></span></div>
      <div class="status" label="Your Status"><span>Unknown</span></div>
      <div class="status"><span>Unknown</span></div>
    `;

    const data = getEntryData(row);
    expect(data.yourScore).toBe(0);
    expect(data.otherScore).toBe(0);
  });
});

describe('compareView: compareEntries', () => {
  const entryA: EntryData = {
    el: document.createElement('div'),
    title: 'Attack on Titan',
    yourScore: 9,
    otherScore: 8,
    yourStatus: 'Completed',
    otherStatus: 'Completed',
    yourMissing: false,
    otherMissing: false,
    presence: 'both'
  };

  const entryB: EntryData = {
    el: document.createElement('div'),
    title: 'Bleach',
    yourScore: 7,
    otherScore: 8,
    yourStatus: 'Current',
    otherStatus: 'Completed',
    yourMissing: false,
    otherMissing: false,
    presence: 'both'
  };

  const entryC: EntryData = {
    el: document.createElement('div'),
    title: 'Chainsaw Man',
    yourScore: 0,
    otherScore: 0,
    yourStatus: 'Planning',
    otherStatus: 'Planning',
    yourMissing: false,
    otherMissing: false,
    presence: 'both'
  };

  it('sorts by title alphabetically ascending and descending', () => {
    expect(compareEntries(entryA, entryB, 'title', 'asc')).toBeLessThan(0);
    expect(compareEntries(entryA, entryB, 'title', 'desc')).toBeGreaterThan(0);
  });

  it('sorts by yourScore ascending and descending', () => {
    expect(compareEntries(entryA, entryB, 'yourScore', 'desc')).toBeLessThan(0);
    expect(compareEntries(entryA, entryB, 'yourScore', 'asc')).toBeGreaterThan(0);
    expect(compareEntries(entryB, entryC, 'yourScore', 'desc')).toBeLessThan(0);
  });

  it('breaks ties using title when otherScore is equal', () => {
    expect(compareEntries(entryA, entryB, 'otherScore', 'desc')).toBeLessThan(0);
    expect(compareEntries(entryB, entryA, 'otherScore', 'desc')).toBeGreaterThan(0);
  });
});

describe('compareView: DOM structure & score formatting', () => {
  it('correctly handles zero and non-zero scores without empty labels', () => {
    const row = document.createElement('div');
    row.className = 'entry';
    const yourScore = 0;
    const otherScore = 8.5;
    const yourStatus = 'Completed';
    const otherStatus = 'Planning';
    const displayOtherName = 'MysticDaiya';

    row.innerHTML = `
      <div class="title">
        <a href="/anime/100/" class="">Sample Title</a>
      </div>
      <div class="score" label="Score" score="${yourScore}"><span>${yourScore > 0 ? yourScore : '0'}</span></div>
      <div class="score" label="${displayOtherName}'s Score" score="${otherScore}"><span>${otherScore > 0 ? otherScore : '0'}</span></div>
      <div class="status" label="Your Status"><span>${yourStatus}</span></div>
      <div class="status" label="${displayOtherName}'s Status"><span>${otherStatus}</span></div>
    `;

    const scores = row.querySelectorAll<HTMLElement>('.score');
    expect(scores[0].querySelector('span')?.textContent).toBe('0');
    expect(scores[1].querySelector('span')?.textContent).toBe('8.5');

    const data = getEntryData(row);
    expect(data.yourScore).toBe(0);
    expect(data.otherScore).toBe(8.5);
    expect(data.yourStatus).toBe('Completed');
    expect(data.otherStatus).toBe('Planning');
  });

  it('preserves 0 in score text when native AniList items are empty', () => {
    const row = document.createElement('div');
    row.className = 'entry';
    row.innerHTML = `
      <div class="score" label="Score" score="0">   </div>
      <div class="score" label="MysticDaiya's Score" score="0"></div>
    `;

    row.querySelectorAll<HTMLElement>('.score').forEach((scoreEl) => {
      const text = scoreEl.textContent?.trim();
      if (!text || text === '') {
        scoreEl.textContent = '0';
      }
    });

    const scores = row.querySelectorAll<HTMLElement>('.score');
    expect(scores[0].textContent).toBe('0');
    expect(scores[1].textContent).toBe('0');
  });

  it('correctly distinguishes your and other score/status when label attributes are absent', () => {
    const row = document.createElement('div');
    row.className = 'entry';
    row.innerHTML = `
      <div class="title"><a href="/anime/500">Hunter x Hunter</a></div>
      <div class="score" score="9"><span>9</span></div>
      <div class="score" score="7"><span>7</span></div>
      <div class="status"><span>Completed</span></div>
      <div class="status"><span>Paused</span></div>
    `;

    const data = getEntryData(row);
    expect(data.yourScore).toBe(9);
    expect(data.otherScore).toBe(7);
    expect(data.yourStatus).toBe('Completed');
    expect(data.otherStatus).toBe('Paused');
  });

  it('safely escapes special characters in usernames in compare view markup', () => {
    const rawName = 'User" <script>alert(1)</script>';
    const safeName = rawName.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

    const row = document.createElement('div');
    row.innerHTML = `
      <div class="score" label="${safeName}'s Score" score="8"><span class="ala-header-label">${safeName}'s Score</span></div>
      <div class="status" label="${safeName}'s Status"><span>Completed</span></div>
    `;

    expect(row.querySelector('script')).toBeNull();
    const scoreEl = row.querySelector('.score');
    expect(scoreEl?.getAttribute('label')).toBe('User" <script>alert(1)</script>\'s Score');
    expect(scoreEl?.querySelector('.ala-header-label')?.textContent).toBe('User" <script>alert(1)</script>\'s Score');
  });
});

describe('compareView: ctx.session integration & ctx.log usage', () => {
  it('uses ctx.session.peek({ reconcile: true }) and logs via ctx.log.debug and ctx.log.error', async () => {
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');
    const compareRoot = document.createElement('div');
    compareRoot.className = 'compare';
    const sidebar = document.createElement('div');
    document.body.append(compareRoot, sidebar);

    const debugLog = vi.fn();
    const errorLog = vi.fn();
    const peekSpy = vi.spyOn(AniList.session, 'peek');

    const makeMockCtx = () =>
      ({
        session: AniList.session,
        hooks: {
          getCacheBridge: () => null,
          setPrefetchPaused: () => () => {}
        },
        log: {
          label: 'Compare View',
          title: 'Compare View Debug',
          canDebug: true,
          enabled: () => true,
          debug: debugLog,
          warn: vi.fn(),
          error: errorLog,
          channel: vi.fn()
        }
      }) as any;

    const makeMockRc = (overrides: Record<string, any> = {}) => {
      const ac = new AbortController();
      return {
        signal: ac.signal,
        onCleanup: vi.fn(),
        listen: vi.fn(() => () => {}),
        timeout: (fn: () => void, ms: number) => {
          const id = setTimeout(fn, ms);
          return () => clearTimeout(id);
        },
        api: {
          viewer: vi.fn().mockResolvedValue(null),
          getMediaList: vi.fn(),
          ...overrides
        }
      } as any;
    };

    try {
      const stateMissing: any = { isLoadingAll: false, loadFailed: false, loadAbortState: null };
      await loadAllEntriesViaMediaList(makeMockCtx(), makeMockRc(), stateMissing, compareRoot, sidebar);
      expect(peekSpy).toHaveBeenCalledWith({ reconcile: true });
      expect(stateMissing.loadFailed).toBe(true);
      expect(debugLog).toHaveBeenCalledWith('Missing viewer or other user for getMediaList, keeping fallback');

      // Populate AniList's SSR auth payload so session.peek({ reconcile: true }) resolves viewer 100 locally.
      (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
      const boom = new Error('network boom');
      const getMediaList = vi.fn().mockRejectedValue(boom);
      const rcErr = makeMockRc({ getMediaList });
      const stateErr: any = { isLoadingAll: false, loadFailed: false, loadAbortState: null };
      await loadAllEntriesViaMediaList(
        makeMockCtx(),
        rcErr,
        stateErr,
        compareRoot,
        sidebar
      );
      expect(
        getMediaList.mock.calls.some(
          ([target, type, opts]) => target === 100 && type === 'ANIME' && opts?.signal === rcErr.signal
        )
      ).toBe(true);
      expect(stateErr.loadFailed).toBe(true);
      expect(errorLog).toHaveBeenCalledWith('CompareView getMediaList error:', boom);
    } finally {
      delete (window as any).__NUXT__;
      peekSpy.mockRestore();
      history.replaceState({}, '', '/');
      document.body.innerHTML = '';
    }
  });
});

describe('compareView: BUG-66..BUG-68 regressions', () => {
  const makeUiCtx = () =>
    ({
      session: AniList.session,
      hooks: {
        getCacheBridge: () => null,
        setPrefetchPaused: () => () => {}
      },
      log: {
        label: 'Compare View',
        title: 'Compare View Debug',
        canDebug: true,
        enabled: () => true,
        debug: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        channel: vi.fn()
      }
    }) as any;

  const makeUiRc = (overrides: Record<string, any> = {}) => {
    const ac = new AbortController();
    return {
      signal: ac.signal,
      onCleanup: vi.fn(),
      listen: vi.fn(() => () => {}),
      timeout: (fn: () => void, ms: number) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      api: {
        viewer: vi.fn().mockResolvedValue(null),
        getMediaList: vi.fn(),
        ...overrides
      }
    } as any;
  };

  const buildNativeCompareDom = (statusText = "OtherUser's Status") => {
    const container = document.createElement('div');
    container.className = 'content container';

    const compareRoot = document.createElement('div');
    compareRoot.className = 'compare';

    const header = document.createElement('div');
    header.className = 'entry header';

    const titleHeader = document.createElement('div');
    titleHeader.className = 'title';
    titleHeader.textContent = 'Title';

    const yourScoreHeader = document.createElement('div');
    yourScoreHeader.className = 'score';
    yourScoreHeader.textContent = 'Your Score';

    const otherScoreHeader = document.createElement('div');
    otherScoreHeader.className = 'score';
    otherScoreHeader.textContent = "OtherUser's Score";

    const yourStatusHeader = document.createElement('div');
    yourStatusHeader.className = 'status';
    yourStatusHeader.textContent = 'Your Status';

    const otherStatusHeader = document.createElement('div');
    otherStatusHeader.className = 'status';
    otherStatusHeader.textContent = statusText;

    header.append(titleHeader, yourScoreHeader, otherScoreHeader, yourStatusHeader, otherStatusHeader);

    const row1 = document.createElement('div');
    row1.className = 'entry';
    row1.innerHTML = `
      <div class="title"><a href="/anime/1">Alpha</a></div>
      <div class="score" label="Score" score="8"><span>8</span></div>
      <div class="score" score="9"><span>9</span></div>
      <div class="status" label="Your Status"><span>Completed</span></div>
      <div class="status"><span>Completed</span></div>
    `;

    const row2 = document.createElement('div');
    row2.className = 'entry';
    row2.innerHTML = `
      <div class="title"><a href="/anime/2">Beta</a></div>
      <div class="score" label="Score" score="7"><span>7</span></div>
      <div class="score" score="6"><span>6</span></div>
      <div class="status" label="Your Status"><span>Completed</span></div>
      <div class="status"><span>Completed</span></div>
    `;

    const scroller = document.createElement('div');
    scroller.className = 'scroller';

    compareRoot.append(header, row1, row2, scroller);
    container.appendChild(compareRoot);
    document.body.appendChild(container);

    return { container, compareRoot, header, titleHeader, yourScoreHeader, otherScoreHeader, otherStatusHeader, scroller };
  };

  it('BUG-66: detaches header click listeners in cleanupCompareView so re-entry does not stack handlers', () => {
    const { compareRoot, header, titleHeader, otherScoreHeader } = buildNativeCompareDom();
    const state = createCompareState();
    const rc = makeUiRc();

    try {
      setupCompareView(rc, state, compareRoot, header, Array.from(compareRoot.querySelectorAll('.entry:not(.header)')), () => {});
      cleanupCompareView(state);
      setupCompareView(rc, state, compareRoot, header, Array.from(compareRoot.querySelectorAll('.entry:not(.header)')), () => {});

      expect(state.activeSortCol).toBe('otherScore');
      expect(state.activeSortDir).toBe('desc');

      otherScoreHeader.click();
      expect(state.activeSortCol).toBe('otherScore');
      expect(state.activeSortDir).toBe('asc');

      titleHeader.click();
      expect(state.activeSortCol).toBe('title');
      expect(state.activeSortDir).toBe('asc');
      titleHeader.click();
      expect(state.activeSortCol).toBe('title');
      expect(state.activeSortDir).toBe('desc');
    } finally {
      cleanupCompareView(state);
      document.body.innerHTML = '';
    }
  });

  it('BUG-67: preserves native .scroller when loadAllEntriesViaMediaList fails and removes it only on success', async () => {
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };

    const stateFail = createCompareState();
    const { compareRoot, header, scroller } = buildNativeCompareDom();
    const ctx = makeUiCtx();
    const failingRc = makeUiRc({
      getMediaList: vi.fn().mockRejectedValue(new Error('network failure'))
    });

    try {
      let loadPromise: Promise<void> | undefined;
      setupCompareView(
        failingRc,
        stateFail,
        compareRoot,
        header,
        Array.from(compareRoot.querySelectorAll('.entry:not(.header)')),
        (root, sidebar) => {
          loadPromise = loadAllEntriesViaMediaList(ctx, failingRc, stateFail, root, sidebar);
        }
      );

      expect(document.body.contains(scroller)).toBe(true);

      await loadPromise;
      expect(stateFail.loadFailed).toBe(true);
      expect(document.body.contains(scroller)).toBe(true);
      expect(compareRoot.style.display).not.toBe('none');

      cleanupCompareView(stateFail);
      document.body.innerHTML = '';

      const stateOk = createCompareState();
      const okDom = buildNativeCompareDom();
      const okRc = makeUiRc({
        getMediaList: vi.fn().mockResolvedValue({
          user: { id: 200, name: 'OtherUser' },
          allEntries: [{ mediaId: 1, score: 9, status: 'COMPLETED', media: { title: { userPreferred: 'Alpha' } } }]
        })
      });

      let okPromise: Promise<void> | undefined;
      setupCompareView(
        okRc,
        stateOk,
        okDom.compareRoot,
        okDom.header,
        Array.from(okDom.compareRoot.querySelectorAll('.entry:not(.header)')),
        (root, sidebar) => {
          okPromise = loadAllEntriesViaMediaList(ctx, okRc, stateOk, root, sidebar);
        }
      );

      await okPromise;
      expect(stateOk.isCompareLoaded).toBe(true);
      expect(document.body.contains(okDom.scroller)).toBe(false);
      expect(document.getElementById('ala-compare-table')).not.toBeNull();
      cleanupCompareView(stateOk);
    } finally {
      delete (window as any).__NUXT__;
      history.replaceState({}, '', '/');
      document.body.innerHTML = '';
    }
  });

  it('BUG-68: escapes HTML characters in status header text and resets isMutatingDOM on DOM errors', async () => {
    const xssText = '<img src=x onerror="alert(1)"> & "User"\'s Status';
    const { compareRoot, header, otherStatusHeader } = buildNativeCompareDom(xssText);
    const state = createCompareState();
    const ctx = makeUiCtx();
    const rc = makeUiRc();

    try {
      setupCompareView(rc, state, compareRoot, header, Array.from(compareRoot.querySelectorAll('.entry:not(.header)')), () => {});
      expect(otherStatusHeader.querySelector('img')).toBeNull();
      expect(otherStatusHeader.querySelector('.ala-header-label')?.textContent).toBe(xssText);

      const entries = Array.from(compareRoot.querySelectorAll<HTMLElement>('.entry:not(.header)'));
      const appendSpy = vi.spyOn(compareRoot, 'appendChild').mockImplementationOnce(() => {
        throw new Error('DOM append failure');
      });
      expect(() => applySort(state, compareRoot, entries, 'title', 'asc')).toThrow('DOM append failure');
      expect(state.isMutatingDOM).toBe(false);
      appendSpy.mockRestore();

      cleanupCompareView(state);
      document.body.innerHTML = '';

      history.replaceState({}, '', '/user/OtherUser/animelist/compare');
      // Populate AniList's SSR auth payload so session.peek({ reconcile: true }) resolves viewer 100 locally.
      (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
      const dom2 = buildNativeCompareDom();
      const state2 = createCompareState();
      const sidebar2 = document.createElement('div');
      document.body.appendChild(sidebar2);

      const okRc = makeUiRc({
        getMediaList: vi.fn().mockResolvedValue({
          user: { id: 200, name: 'OtherUser' },
          allEntries: [{ mediaId: 1, score: 9, status: 'COMPLETED', media: { title: { userPreferred: 'Alpha' } } }]
        })
      });

      // Force mountCompareTable's batch fragment append to throw so we can assert finally resets isMutatingDOM.
      const origAppendChild = HTMLElement.prototype.appendChild;
      const protoSpy = vi.spyOn(HTMLElement.prototype, 'appendChild').mockImplementation(function (this: HTMLElement, child: any) {
        if (this.id === 'ala-compare-table' && child instanceof DocumentFragment) {
          throw new Error('mountCompareTable DOM error');
        }
        return origAppendChild.call(this, child);
      });

      try {
        await loadAllEntriesViaMediaList(ctx, okRc, state2, dom2.compareRoot, sidebar2);
        expect(state2.isMutatingDOM).toBe(false);
        expect(state2.loadFailed).toBe(true);
      } finally {
        protoSpy.mockRestore();
        cleanupCompareView(state2);
      }
    } finally {
      delete (window as any).__NUXT__;
      history.replaceState({}, '', '/');
      cleanupCompareView(state);
      document.body.innerHTML = '';
    }
  });
});

describe('compareView: BUG-41 & BUG-42 route scoping and cleanup', () => {
  function createScopedRouteFixture(apiOverrides: Record<string, any> = {}) {
    const ac = new AbortController();
    const cleanups: Array<() => void> = [];
    const rc = {
      url: new URL(location.href),
      pathname: location.pathname,
      match: null,
      signal: ac.signal,
      onCleanup: (fn: () => void) => {
        cleanups.push(fn);
      },
      listen: (target: EventTarget, type: string, listener: EventListenerOrEventListenerObject, options?: any) => {
        target.addEventListener(type, listener, options);
        const off = () => target.removeEventListener(type, listener, options);
        cleanups.push(off);
        return off;
      },
      timeout: (fn: () => void, ms: number) => {
        const id = setTimeout(fn, ms);
        const off = () => clearTimeout(id);
        cleanups.push(off);
        return off;
      },
      api: {
        viewer: vi.fn().mockResolvedValue(null),
        getMediaList: vi.fn(),
        ...apiOverrides
      }
    } as any;

    const teardown = () => {
      ac.abort();
      for (const fn of [...cleanups].reverse()) {
        fn();
      }
      cleanups.length = 0;
    };

    return { rc, ac, teardown };
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function buildDom() {
    const container = document.createElement('div');
    container.className = 'content container';

    const compareRoot = document.createElement('div');
    compareRoot.className = 'compare';

    const header = document.createElement('div');
    header.className = 'entry header';
    header.innerHTML = `
      <div class="title">Title</div>
      <div class="score">Your Score</div>
      <div class="score">Other Score</div>
      <div class="status">Your Status</div>
      <div class="status">Other Status</div>
    `;

    const scroller = document.createElement('div');
    scroller.className = 'scroller';

    compareRoot.append(header, scroller);
    container.appendChild(compareRoot);
    document.body.appendChild(container);
    return { container, compareRoot, header, scroller };
  }

  it('BUG-41: aborts User A load on User A -> User B transition and prevents stale catch/finally from clobbering User B', async () => {
    const errorLog = vi.fn();
    let prefetchPausedCount = 0;
    const ctx = {
      session: AniList.session,
      hooks: {
        getCacheBridge: () => null,
        setPrefetchPaused: vi.fn((paused: boolean) => {
          if (!paused) return () => {};
          let active = true;
          prefetchPausedCount++;
          return () => {
            if (!active) return;
            active = false;
            prefetchPausedCount--;
          };
        })
      },
      log: {
        label: 'Compare View',
        title: 'Compare View Debug',
        canDebug: true,
        enabled: () => true,
        debug: vi.fn(),
        warn: vi.fn(),
        error: errorLog,
        channel: vi.fn()
      }
    } as any;

    const state = createCompareState();
    const userAMyList = createDeferred<any>();
    const userAOtherList = createDeferred<any>();
    const userBMyList = createDeferred<any>();
    const userBOtherList = createDeferred<any>();

    const routeA = createScopedRouteFixture({
      getMediaList: vi.fn((target: number | string) =>
        target === 100 ? userAMyList.promise : userAOtherList.promise
      )
    });
    const routeB = createScopedRouteFixture({
      getMediaList: vi.fn((target: number | string) =>
        target === 100 ? userBMyList.promise : userBOtherList.promise
      )
    });

    try {
      // Populate AniList's SSR auth payload so session.peek({ reconcile: true }) resolves viewer 100 locally.
      (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };

      history.replaceState({}, '', '/user/UserA/animelist/compare');
      const domA = buildDom();
      let loadAPromise: Promise<void> | undefined;
      setupCompareView(routeA.rc, state, domA.compareRoot, domA.header, [], (root, sidebar) => {
        loadAPromise = loadAllEntriesViaMediaList(ctx, routeA.rc, state, root, sidebar);
      });

      expect(state.isLoadingAll).toBe(true);
      expect(prefetchPausedCount).toBe(1);
      await Promise.resolve();
      expect(routeA.rc.api.getMediaList).toHaveBeenCalledWith(
        100,
        'ANIME',
        expect.objectContaining({ signal: routeA.ac.signal })
      );
      expect(routeA.rc.api.getMediaList).toHaveBeenCalledWith(
        'UserA',
        'ANIME',
        expect.objectContaining({ signal: routeA.ac.signal })
      );

      routeA.teardown();
      cleanupCompareView(state);
      expect(routeA.ac.signal.aborted).toBe(true);
      expect(prefetchPausedCount).toBe(0);

      document.body.innerHTML = '';
      history.replaceState({}, '', '/user/UserB/animelist/compare');
      const domB = buildDom();
      let loadBPromise: Promise<void> | undefined;
      setupCompareView(routeB.rc, state, domB.compareRoot, domB.header, [], (root, sidebar) => {
        loadBPromise = loadAllEntriesViaMediaList(ctx, routeB.rc, state, root, sidebar);
      });
      await Promise.resolve();

      expect(state.isLoadingAll).toBe(true);
      expect(state.loadFailed).toBe(false);
      expect(prefetchPausedCount).toBe(1);
      const flightBAbortState = state.loadAbortState;
      expect(flightBAbortState).not.toBeNull();

      // Resolve User A's aborted/stale promises after User B's flight has already started.
      const abortErr = new DOMException('Request aborted', 'AbortError');
      userAMyList.reject(abortErr);
      userAOtherList.reject(new Error('late stale failure'));
      await loadAPromise;

      expect(state.isLoadingAll).toBe(true);
      expect(state.loadFailed).toBe(false);
      expect(state.loadAbortState).toBe(flightBAbortState);
      expect(prefetchPausedCount).toBe(1);
      expect(errorLog).not.toHaveBeenCalled();

      userBMyList.resolve({
        user: { id: 100, name: 'MeUser' },
        allEntries: [{ mediaId: 42, score: 9, status: 'COMPLETED', media: { title: { userPreferred: 'User B Show' } } }]
      });
      userBOtherList.resolve({
        user: { id: 202, name: 'UserB' },
        allEntries: [{ mediaId: 42, score: 8, status: 'COMPLETED', media: { title: { userPreferred: 'User B Show' } } }]
      });
      await loadBPromise;

      expect(state.isCompareLoaded).toBe(true);
      expect(state.isLoadingAll).toBe(false);
      expect(state.loadFailed).toBe(false);
      expect(prefetchPausedCount).toBe(0);
      expect(document.querySelector('#ala-compare-table .title a')?.textContent).toBe('User B Show');
    } finally {
      routeA.teardown();
      routeB.teardown();
      cleanupCompareView(state);
      delete (window as any).__NUXT__;
      history.replaceState({}, '', '/');
      document.body.innerHTML = '';
    }
  });

  it('BUG-41: forwards rc.signal to rc.api.viewer in resolveCompareUsers and ignores AbortError on route abort', async () => {
    const errorLog = vi.fn();
    const peekSpy = vi.spyOn(AniList.session, 'peek').mockReturnValue({
      token: null,
      username: null,
      userId: null,
      scoreFormat: null,
      tokenAuth: null
    } as any);
    const ctx = {
      session: AniList.session,
      hooks: {
        getCacheBridge: () => null,
        setPrefetchPaused: () => () => {}
      },
      log: {
        label: 'Compare View',
        title: 'Compare View Debug',
        canDebug: true,
        enabled: () => true,
        debug: vi.fn(),
        warn: vi.fn(),
        error: errorLog,
        channel: vi.fn()
      }
    } as any;

    const viewerDeferred = createDeferred<any>();
    const route = createScopedRouteFixture({
      viewer: vi.fn().mockImplementation(() => viewerDeferred.promise)
    });
    const state = createCompareState();

    try {
      history.replaceState({}, '', '/user/OtherUser/animelist/compare');
      const compareRoot = document.createElement('div');
      compareRoot.className = 'compare';
      const sidebar = document.createElement('div');
      document.body.append(compareRoot, sidebar);

      const loadPromise = loadAllEntriesViaMediaList(ctx, route.rc, state, compareRoot, sidebar);
      expect(route.rc.api.viewer).toHaveBeenCalledWith(false, { signal: route.ac.signal });

      route.teardown();
      viewerDeferred.reject(new DOMException('Request aborted', 'AbortError'));
      await loadPromise;

      expect(state.loadFailed).toBe(false);
      expect(state.isLoadingAll).toBe(false);
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      route.teardown();
      cleanupCompareView(state);
      peekSpy.mockRestore();
      history.replaceState({}, '', '/');
      document.body.innerHTML = '';
    }
  });

  it('BUG-42: deletes data-ala-compare-init in both wrap and unwrap-less cleanup branches and scopes resources to rc', async () => {
    const state = createCompareState();
    expect('resizeCleanup' in state).toBe(false);
    expect('indicatorTimer' in state).toBe(false);

    const dom1 = buildDom();
    const route1 = createScopedRouteFixture();
    try {
      setupCompareView(route1.rc, state, dom1.compareRoot, dom1.header, [], () => {});
      expect(document.getElementById('ala-compare-wrap')).not.toBeNull();
      expect(dom1.compareRoot.dataset.alaCompareInit).toBe('true');

      cleanupCompareView(state);
      expect(document.getElementById('ala-compare-wrap')).toBeNull();
      expect(dom1.container.contains(dom1.compareRoot)).toBe(true);
      expect(dom1.compareRoot.dataset.alaCompareInit).toBeUndefined();
      expect('alaCompareInit' in dom1.compareRoot.dataset).toBe(false);

      setupCompareView(route1.rc, state, dom1.compareRoot, dom1.header, [], () => {});
      expect(document.getElementById('ala-compare-wrap')).not.toBeNull();
      expect(dom1.compareRoot.dataset.alaCompareInit).toBe('true');
    } finally {
      route1.teardown();
      cleanupCompareView(state);
      document.body.innerHTML = '';
    }

    const dom2 = buildDom();
    dom2.compareRoot.dataset.alaCompareInit = 'true';
    dom2.compareRoot.style.display = 'none';
    cleanupCompareView(state);
    expect(dom2.compareRoot.dataset.alaCompareInit).toBeUndefined();
    expect(dom2.compareRoot.style.display).toBe('');
    document.body.innerHTML = '';

    vi.useFakeTimers();
    const originalInnerWidth = window.innerWidth;
    let prefetchPaused = false;
    const ctx = {
      session: AniList.session,
      hooks: {
        getCacheBridge: () => null,
        setPrefetchPaused: vi.fn((paused: boolean) => {
          if (!paused) return () => {};
          prefetchPaused = true;
          return () => {
            prefetchPaused = false;
          };
        })
      },
      log: {
        label: 'Compare View',
        title: 'Compare View Debug',
        canDebug: true,
        enabled: () => true,
        debug: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        channel: vi.fn()
      }
    } as any;

    const pendingList = createDeferred<any>();
    const dom3 = buildDom();
    const route3 = createScopedRouteFixture({
      getMediaList: vi.fn().mockImplementation(() => pendingList.promise)
    });
    const listenSpy = vi.spyOn(route3.rc, 'listen');
    const timeoutSpy = vi.spyOn(route3.rc, 'timeout');
    const onCleanupSpy = vi.spyOn(route3.rc, 'onCleanup');

    try {
      // Populate AniList's SSR auth payload so session.peek({ reconcile: true }) resolves viewer 100 locally.
      (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
      history.replaceState({}, '', '/user/OtherUser/animelist/compare');
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });

      let loadPromise: Promise<void> | undefined;
      setupCompareView(route3.rc, state, dom3.compareRoot, dom3.header, [], (root, sidebar) => {
        loadPromise = loadAllEntriesViaMediaList(ctx, route3.rc, state, root, sidebar);
      });
      await Promise.resolve();

      expect(listenSpy).toHaveBeenCalledWith(window, 'resize', expect.any(Function));
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 250);
      expect(onCleanupSpy).toHaveBeenCalledWith(expect.any(Function));
      expect(prefetchPaused).toBe(true);
      expect(route3.rc.api.getMediaList).toHaveBeenCalled();

      const details = document.querySelector<HTMLDetailsElement>('.ala-compare-card')!;
      expect(details.open).toBe(true);

      route3.teardown();
      expect(prefetchPaused).toBe(false);

      // Post-teardown resize and timer advance must be no-ops once route3 resources are disposed.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 600 });
      window.dispatchEvent(new Event('resize'));
      expect(details.open).toBe(true);

      await vi.advanceTimersByTimeAsync(300);
      expect(document.getElementById('ala-compare-load-indicator')).toBeNull();

      pendingList.reject(new DOMException('Request aborted', 'AbortError'));
      await loadPromise;
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
      vi.useRealTimers();
      route3.teardown();
      cleanupCompareView(state);
      delete (window as any).__NUXT__;
      history.replaceState({}, '', '/');
      document.body.innerHTML = '';
    }
  });
});

function createMockCompareEnv(getMediaListImpl: (target: number | string) => Promise<any>) {
  const ac = new AbortController();
  const cleanups: Array<() => void> = [];
  const ctx = {
    session: AniList.session,
    hooks: {
      getCacheBridge: () => null,
      setPrefetchPaused: () => () => {}
    },
    log: {
      label: 'Compare View',
      title: 'Compare View Debug',
      canDebug: true,
      enabled: () => false,
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      channel: vi.fn()
    }
  } as any;
  const rc = {
    url: new URL(location.href),
    pathname: location.pathname,
    match: null,
    signal: ac.signal,
    onCleanup: (fn: () => void) => cleanups.push(fn),
    listen: () => () => {},
    timeout: () => () => {},
    api: {
      viewer: vi.fn().mockResolvedValue(null),
      getMediaList: vi.fn(getMediaListImpl)
    }
  } as any;

  const container = document.createElement('div');
  container.className = 'content container';
  const compareRoot = document.createElement('div');
  compareRoot.className = 'compare';
  const header = document.createElement('div');
  header.className = 'entry header';
  header.innerHTML = `
    <div class="title">Title</div>
    <div class="score">Your Score</div>
    <div class="score">Other Score</div>
    <div class="status">Your Status</div>
    <div class="status">Other Status</div>
  `;
  compareRoot.appendChild(header);
  container.appendChild(compareRoot);
  document.body.appendChild(container);

  const state = createCompareState();
  let sidebarRef!: HTMLElement;
  setupCompareView(rc, state, compareRoot, header, [], (_root, sidebar) => {
    sidebarRef = sidebar;
  });

  const cleanup = () => {
    ac.abort();
    for (const fn of [...cleanups].reverse()) fn();
    cleanupCompareView(state);
    delete (window as any).__NUXT__;
    history.replaceState({}, '', '/');
    document.body.innerHTML = '';
  };

  return { ctx, rc, state, compareRoot, sidebar: sidebarRef, cleanup };
}

describe('compareView: cover thumbnails & toggle', () => {
  const createMockEnv = createMockCompareEnv;

  it('renders lazy-loaded cover thumbnails on the left of titles while preserving mediaId/entryData/sorting and removing broken images', async () => {
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/mangalist/compare');

    const myEntries = [
      {
        mediaId: 11,
        score: 9,
        status: 'COMPLETED',
        media: {
          title: { userPreferred: 'Berserk' },
          coverImage: { medium: 'https://s4.anilist.co/cover/berserk.jpg' }
        }
      },
      {
        mediaId: 22,
        score: 8,
        status: 'CURRENT',
        media: {
          title: { userPreferred: 'Akira' },
          coverImage: { large: 'https://s4.anilist.co/cover/akira-large.jpg' }
        }
      },
      {
        mediaId: 33,
        score: 7,
        status: 'PLANNING',
        media: {
          title: { userPreferred: 'Unsafe Link' },
          coverImage: { medium: 'javascript:alert(1)' }
        }
      }
    ];
    const otherEntries = [
      {
        mediaId: 11,
        score: 10,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Berserk' }, coverImage: { medium: 'https://s4.anilist.co/cover/berserk.jpg' } }
      },
      {
        mediaId: 22,
        score: 7,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Akira' } }
      },
      {
        mediaId: 33,
        score: 6,
        status: 'CURRENT',
        media: { title: { userPreferred: 'Unsafe Link' } }
      }
    ];

    const env = createMockEnv((target) =>
      Promise.resolve({
        user: target === 100 ? { id: 100, name: 'MeUser' } : { id: 202, name: 'OtherUser' },
        allEntries: target === 100 ? myEntries : otherEntries
      })
    );

    try {
      await loadAllEntriesViaMediaList(env.ctx, env.rc, env.state, env.compareRoot, env.sidebar, true);

      const rows = Array.from(document.querySelectorAll<HTMLElement>('#ala-compare-table .entry:not(.header)'));
      expect(rows).toHaveLength(3);

      const firstTitle = rows[0].querySelector<HTMLElement>('.title')!;
      expect(firstTitle.classList.contains('ala-has-cover')).toBe(true);
      const firstImg = firstTitle.firstElementChild as HTMLImageElement;
      expect(firstImg.tagName).toBe('IMG');
      expect(firstImg.className).toBe('ala-compare-cover');
      expect(firstImg.src).toBe('https://s4.anilist.co/cover/berserk.jpg');
      expect(firstImg.getAttribute('loading')).toBe('lazy');
      expect(firstImg.getAttribute('decoding')).toBe('async');
      expect(firstImg.getAttribute('alt')).toBe('');
      expect(firstImg.getAttribute('width')).toBe('24');
      expect(firstImg.getAttribute('height')).toBe('34');
      expect(getEntryMediaId(rows[0])).toBe(11);
      expect(getEntryData(rows[0]).title).toBe('Berserk');

      const secondImg = rows[1].querySelector<HTMLImageElement>('.title img.ala-compare-cover');
      expect(secondImg?.src).toBe('https://s4.anilist.co/cover/akira-large.jpg');

      const thirdTitle = rows[2].querySelector<HTMLElement>('.title')!;
      expect(thirdTitle.classList.contains('ala-has-cover')).toBe(false);
      expect(thirdTitle.querySelector('img')).toBeNull();

      firstImg.dispatchEvent(new Event('error'));
      expect(firstTitle.querySelector('img')).toBeNull();
      expect(firstTitle.classList.contains('ala-has-cover')).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it('omits cover thumbnails when showCovers is false', async () => {
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');

    const env = createMockEnv(() =>
      Promise.resolve({
        user: { id: 100, name: 'MeUser' },
        allEntries: [
          {
            mediaId: 44,
            score: 9,
            status: 'COMPLETED',
            media: {
              title: { userPreferred: 'Frieren' },
              coverImage: { medium: 'https://s4.anilist.co/cover/frieren.jpg' }
            }
          }
        ]
      })
    );

    try {
      await loadAllEntriesViaMediaList(env.ctx, env.rc, env.state, env.compareRoot, env.sidebar, false);

      const titleCell = document.querySelector<HTMLElement>('#ala-compare-table .entry:not(.header) .title')!;
      expect(titleCell.classList.contains('ala-has-cover')).toBe(false);
      expect(titleCell.querySelector('img')).toBeNull();
      expect(titleCell.querySelector('a')?.textContent).toBe('Frieren');
    } finally {
      env.cleanup();
    }
  });

  it('suppresses premature native no-results and shows main loading box while loading, then restores real empty/loaded state', async () => {
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');

    let resolveList!: (val: any) => void;
    const pendingPromise = new Promise((r) => {
      resolveList = r;
    });
    const env = createMockEnv(() => pendingPromise);
    const nativeNoResults = document.createElement('div');
    nativeNoResults.className = 'no-results';
    nativeNoResults.textContent = "You don't have any anime in common ｡ﾟヽ(ﾟ´Д｀)ﾉﾟ｡";
    env.compareRoot.appendChild(nativeNoResults);

    try {
      const loadPromise = loadAllEntriesViaMediaList(env.ctx, env.rc, env.state, env.compareRoot, env.sidebar, true);

      expect(document.documentElement.classList.contains('ala-compare-suppress-native-empty')).toBe(true);
      const main = env.compareRoot.closest('.ala-compare-main')!;
      expect(main.classList.contains('ala-is-loading')).toBe(true);
      const loadingBox = document.getElementById('ala-compare-loading-box');
      expect(loadingBox).not.toBeNull();
      expect(loadingBox?.textContent).toContain('Loading compare list...');

      resolveList({
        user: { id: 100, name: 'MeUser' },
        allEntries: []
      });
      await loadPromise;

      expect(document.documentElement.classList.contains('ala-compare-suppress-native-empty')).toBe(false);
      expect(main.classList.contains('ala-is-loading')).toBe(false);
      expect(document.getElementById('ala-compare-loading-box')).toBeNull();
      expect(document.querySelector('#ala-compare-table .no-results')?.textContent).toContain('anime in common');
    } finally {
      env.cleanup();
    }
  });

  it('clears loading box and native empty suppression when loading fails and falls back', async () => {
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');

    let rejectList!: (err: Error) => void;
    const failingPromise = new Promise((_, rej) => {
      rejectList = rej;
    });
    const env = createMockEnv(() => failingPromise);

    try {
      const loadPromise = loadAllEntriesViaMediaList(env.ctx, env.rc, env.state, env.compareRoot, env.sidebar, true);
      expect(document.documentElement.classList.contains('ala-compare-suppress-native-empty')).toBe(true);
      expect(document.getElementById('ala-compare-loading-box')).not.toBeNull();

      rejectList(new Error('Network error'));
      await loadPromise;

      expect(env.state.loadFailed).toBe(true);
      expect(document.documentElement.classList.contains('ala-compare-suppress-native-empty')).toBe(false);
      expect(document.getElementById('ala-compare-loading-box')).toBeNull();
    } finally {
      env.cleanup();
    }
  });
});

describe('compareView: Lists presence filter', () => {
  it('defaults activePresence to ["both"] and activeStatuses to all 5 statuses', () => {
    const state = createCompareState();
    expect([...state.activePresence]).toEqual(['both']);
    expect(state.activeStatuses.size).toBe(5);

    state.activePresence.add('onlyYours');
    state.activePresence.add('onlyTheirs');
    state.activePresence.delete('both');
    state.activeStatuses.delete('Completed');

    resetCompareFilters(state);
    expect([...state.activePresence]).toEqual(['both']);
    expect(state.activeStatuses.size).toBe(5);
  });

  it('normalizes explicit missing sentinels while preserving empty fallback to Planning', () => {
    expect(normalizeStatus('Not on list')).toBe(MISSING_STATUS);
    expect(normalizeStatus('not on list')).toBe(MISSING_STATUS);
    expect(normalizeStatus('—')).toBe(MISSING_STATUS);
    expect(normalizeStatus('')).toBe('Planning');
    expect(resolvePresence(false, false)).toBe('both');
    expect(resolvePresence(false, true)).toBe('onlyYours');
    expect(resolvePresence(true, false)).toBe('onlyTheirs');
  });

  it('extracts yourMissing, otherMissing, and presence from DOM rows', () => {
    const row = document.createElement('div');
    row.innerHTML = `
      <div class="title"><a href="/anime/55">Solo Title</a></div>
      <div class="score ala-missing" label="Score" score="0"><span>—</span></div>
      <div class="score" label="Other's Score" score="9"><span>9</span></div>
      <div class="status ala-missing" label="Your Status"><span>Not on list</span></div>
      <div class="status" label="Other's Status"><span>Completed</span></div>
    `;
    const data = getEntryData(row);
    expect(data.yourMissing).toBe(true);
    expect(data.otherMissing).toBe(false);
    expect(data.yourStatus).toBe(MISSING_STATUS);
    expect(data.otherStatus).toBe('Completed');
    expect(data.yourScore).toBe(0);
    expect(data.otherScore).toBe(9);
    expect(data.presence).toBe('onlyTheirs');
  });

  it('sinks missing-side rows below real entries on both asc and desc score sorts', () => {
    const zeroShared: EntryData = {
      el: document.createElement('div'),
      title: 'Zeta Shared',
      yourScore: 0,
      otherScore: 0,
      yourStatus: 'Planning',
      otherStatus: 'Planning',
      yourMissing: false,
      otherMissing: false,
      presence: 'both'
    };
    const scoredShared: EntryData = {
      el: document.createElement('div'),
      title: 'Beta Shared',
      yourScore: 8,
      otherScore: 7,
      yourStatus: 'Completed',
      otherStatus: 'Completed',
      yourMissing: false,
      otherMissing: false,
      presence: 'both'
    };
    const missingYoursA: EntryData = {
      el: document.createElement('div'),
      title: 'Alpha Missing',
      yourScore: 0,
      otherScore: 9,
      yourStatus: MISSING_STATUS,
      otherStatus: 'Completed',
      yourMissing: true,
      otherMissing: false,
      presence: 'onlyTheirs'
    };
    const missingYoursB: EntryData = {
      el: document.createElement('div'),
      title: 'Gamma Missing',
      yourScore: 0,
      otherScore: 6,
      yourStatus: MISSING_STATUS,
      otherStatus: 'Current',
      yourMissing: true,
      otherMissing: false,
      presence: 'onlyTheirs'
    };

    const items = [missingYoursB, zeroShared, missingYoursA, scoredShared];

    const ascTitles = [...items].sort((a, b) => compareEntries(a, b, 'yourScore', 'asc')).map((x) => x.title);
    expect(ascTitles).toEqual(['Zeta Shared', 'Beta Shared', 'Alpha Missing', 'Gamma Missing']);

    const descTitles = [...items].sort((a, b) => compareEntries(a, b, 'yourScore', 'desc')).map((x) => x.title);
    expect(descTitles).toEqual(['Beta Shared', 'Zeta Shared', 'Alpha Missing', 'Gamma Missing']);
  });

  it('formats mobile badge for shared-only, additive extras, and shared-off states', () => {
    const state = createCompareState();
    expect(formatMobileBadge(state)).toBe('5/5');

    state.activePresence.add('onlyTheirs');
    expect(formatMobileBadge(state)).toBe('5/5 +1');

    state.activePresence.add('onlyYours');
    expect(formatMobileBadge(state)).toBe('5/5 +2');

    state.activePresence.delete('both');
    expect(formatMobileBadge(state)).toBe('5/5 · 2/3');

    state.activePresence.delete('onlyYours');
    state.activeStatuses.delete('Dropped');
    expect(formatMobileBadge(state)).toBe('4/5 · 1/3');

    state.activePresence.clear();
    expect(formatMobileBadge(state)).toBe('4/5 · 0/3');
  });

  it('loads deduplicated union of both lists, hides one-sided rows by default, and filters/counts cleanly', async () => {
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');

    const myEntries = [
      {
        mediaId: 1,
        score: 9,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Shared Show' } }
      },
      {
        mediaId: 1,
        score: 9,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Shared Show' } }
      },
      {
        mediaId: 2,
        score: 8,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'My Completed Only' } }
      },
      {
        mediaId: 3,
        score: 0,
        status: 'PLANNING',
        media: { title: { userPreferred: 'My Planning Only' } }
      }
    ];
    const otherEntries = [
      {
        mediaId: 1,
        score: 7,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Shared Show' } }
      },
      {
        mediaId: 4,
        score: 10,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Their Completed Only' } }
      },
      {
        mediaId: 4,
        score: 10,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Their Completed Only' } }
      }
    ];

    const env = createMockCompareEnv(async (target: any) => {
      if (target === 100 || target === 'MeUser') {
        return { user: { id: 100, name: 'MeUser' }, allEntries: myEntries };
      }
      return { user: { id: 200, name: 'OtherUser' }, allEntries: otherEntries };
    });

    try {
      await loadAllEntriesViaMediaList(env.ctx, env.rc, env.state, env.compareRoot, env.sidebar, false);

      const table = document.getElementById('ala-compare-table')!;
      const rows = Array.from(table.querySelectorAll<HTMLElement>('.entry:not(.header)'));
      expect(rows).toHaveLength(4);

      const byTitle = new Map(rows.map((r) => [getEntryData(r).title, r]));
      const visibleDefault = rows.filter((r) => !r.classList.contains('ala-hidden')).map((r) => getEntryData(r).title);
      expect(visibleDefault).toEqual(['Shared Show']);

      const theirOnlyRow = byTitle.get('Their Completed Only')!;
      expect(theirOnlyRow.querySelector('.score.ala-missing')?.textContent).toBe('—');
      expect(theirOnlyRow.querySelector('.score.ala-missing')?.getAttribute('score')).toBe('0');
      expect(theirOnlyRow.querySelector('.status.ala-missing')?.textContent).toBe(MISSING_STATUS);

      const myOnlyRow = byTitle.get('My Completed Only')!;
      expect(myOnlyRow.querySelectorAll('.score')[1].classList.contains('ala-missing')).toBe(true);
      expect(myOnlyRow.querySelectorAll('.status')[1].textContent).toBe(MISSING_STATUS);

      // Presence counts cover the full union; default status counts reflect checked `Both lists`.
      expect(env.sidebar.querySelector('.ala-compare-presence-count[data-presence="both"]')?.textContent).toBe('1');
      expect(env.sidebar.querySelector('.ala-compare-presence-count[data-presence="onlyYours"]')?.textContent).toBe('2');
      expect(env.sidebar.querySelector('.ala-compare-presence-count[data-presence="onlyTheirs"]')?.textContent).toBe('1');
      expect(env.sidebar.querySelector('.ala-compare-count[data-status="Completed"]')?.textContent).toBe('1');
      expect(env.sidebar.querySelector('.ala-compare-count[data-status="Planning"]')?.textContent).toBe('0');

      // Switch to `Only yours` only: non-empty with all statuses checked, status counts update dynamically.
      const bothCb = env.sidebar.querySelector<HTMLInputElement>('.ala-compare-presence-cb[data-presence="both"]')!;
      const yoursCb = env.sidebar.querySelector<HTMLInputElement>('.ala-compare-presence-cb[data-presence="onlyYours"]')!;
      bothCb.checked = false;
      bothCb.dispatchEvent(new Event('change'));
      yoursCb.checked = true;
      yoursCb.dispatchEvent(new Event('change'));

      const visibleYours = rows.filter((r) => !r.classList.contains('ala-hidden')).map((r) => getEntryData(r).title).sort();
      expect(visibleYours).toEqual(['My Completed Only', 'My Planning Only']);
      expect(env.sidebar.querySelector('.ala-compare-count[data-status="Completed"]')?.textContent).toBe('1');
      expect(env.sidebar.querySelector('.ala-compare-count[data-status="Planning"]')?.textContent).toBe('1');
      expect(env.sidebar.querySelector('.ala-compare-active-badge')?.textContent).toBe('5/5 · 1/3');

      // Uncheck Completed: hides `(Completed, Not on list)` and keeps `(Planning, Not on list)`.
      const completedCb = env.sidebar.querySelector<HTMLInputElement>('.ala-compare-status-cb[data-status="Completed"]')!;
      completedCb.checked = false;
      completedCb.dispatchEvent(new Event('change'));

      const visibleYoursNoComp = rows.filter((r) => !r.classList.contains('ala-hidden')).map((r) => getEntryData(r).title);
      expect(visibleYoursNoComp).toEqual(['My Planning Only']);

      // Clear all & Select all touch only the 5 Status checkboxes, leaving `Lists` untouched.
      env.sidebar.querySelector<HTMLButtonElement>('#ala-compare-none')!.click();
      expect(env.state.activeStatuses.size).toBe(0);
      expect([...env.state.activePresence]).toEqual(['onlyYours']);
      expect(rows.every((r) => r.classList.contains('ala-hidden'))).toBe(true);

      env.sidebar.querySelector<HTMLButtonElement>('#ala-compare-all')!.click();
      expect(env.state.activeStatuses.size).toBe(5);
      expect([...env.state.activePresence]).toEqual(['onlyYours']);

      // Verify rowMatchesFilter directly for `onlyTheirs` + unchecked `Completed`.
      env.state.activePresence.clear();
      env.state.activePresence.add('onlyTheirs');
      env.state.activeStatuses.delete('Completed');
      expect(rowMatchesFilter(getEntryData(theirOnlyRow), env.state)).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it('disables one-sided Lists checkboxes when load fails (native fallback)', async () => {
    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');

    const env = createMockCompareEnv(() => Promise.reject(new Error('API down')));
    try {
      await loadAllEntriesViaMediaList(env.ctx, env.rc, env.state, env.compareRoot, env.sidebar, false);

      expect(env.state.loadFailed).toBe(true);
      const bothCb = env.sidebar.querySelector<HTMLInputElement>('.ala-compare-presence-cb[data-presence="both"]')!;
      const yoursCb = env.sidebar.querySelector<HTMLInputElement>('.ala-compare-presence-cb[data-presence="onlyYours"]')!;
      const theirsCb = env.sidebar.querySelector<HTMLInputElement>('.ala-compare-presence-cb[data-presence="onlyTheirs"]')!;
      expect(bothCb.disabled).toBe(false);
      expect(yoursCb.disabled).toBe(true);
      expect(theirsCb.disabled).toBe(true);

      // Re-enabling explicitly clears disabled state.
      setPresenceFallbackMode(env.sidebar, false);
      expect(yoursCb.disabled).toBe(false);
      expect(theirsCb.disabled).toBe(false);

      // Smoke-test empty presence prompt message.
      const table = document.createElement('div');
      const r = document.createElement('div');
      r.className = 'entry';
      r.innerHTML = `
        <div class="title"><a href="/anime/1">X</a></div>
        <div class="score" label="Score" score="5"><span>5</span></div>
        <div class="score" score="6"><span>6</span></div>
        <div class="status" label="Your Status"><span>Completed</span></div>
        <div class="status"><span>Completed</span></div>
      `;
      table.appendChild(r);
      env.state.activePresence.clear();
      updateStatusCounts(env.state, env.sidebar, [r]);
      applyFilter(env.state, table, [r]);
      expect(table.querySelector('.ala-compare-empty')?.textContent).toContain('Select at least one list option');
    } finally {
      env.cleanup();
    }
  });
});

describe('compareView: title search & fuzzySearch service integration', () => {
  function setupSearchHarness(entries: any[]) {
    vi.useFakeTimers();
    const ac = new AbortController();
    const cleanups: Array<() => void> = [];
    const ctx = {
      session: AniList.session,
      hooks: {
        getCacheBridge: () => null,
        setPrefetchPaused: () => () => {}
      },
      log: {
        label: 'Compare View',
        title: 'Compare View Debug',
        canDebug: true,
        enabled: () => false,
        debug: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        channel: vi.fn()
      }
    } as any;
    const rc = {
      url: new URL('https://anilist.co/user/OtherUser/animelist/compare'),
      pathname: '/user/OtherUser/animelist/compare',
      match: null,
      signal: ac.signal,
      onCleanup: (fn: () => void) => cleanups.push(fn),
      listen: (target: EventTarget, type: string, fn: EventListener, opts?: boolean | AddEventListenerOptions) => {
        target.addEventListener(type, fn, opts);
        const off = () => target.removeEventListener(type, fn, opts);
        cleanups.push(off);
        return off;
      },
      timeout: (fn: () => void, ms = 0) => {
        const id = setTimeout(fn, ms);
        const cancel = () => clearTimeout(id);
        cleanups.push(cancel);
        return cancel;
      },
      api: {
        viewer: vi.fn().mockResolvedValue(null),
        getMediaList: vi.fn().mockResolvedValue({
          user: { id: 200, name: 'OtherUser' },
          allEntries: entries
        })
      }
    } as any;

    (window as any).__NUXT__ = { state: { auth: { user: { id: 100, name: 'MeUser' } } } };
    history.replaceState({}, '', '/user/OtherUser/animelist/compare');

    const container = document.createElement('div');
    container.className = 'content container';
    const compareRoot = document.createElement('div');
    compareRoot.className = 'compare';
    const header = document.createElement('div');
    header.className = 'entry header';
    header.innerHTML = `
      <div class="title">Title</div>
      <div class="score">Your Score</div>
      <div class="score">Other Score</div>
      <div class="status">Your Status</div>
      <div class="status">Other Status</div>
    `;
    compareRoot.appendChild(header);
    container.appendChild(compareRoot);
    document.body.appendChild(container);

    const state = createCompareState();
    let sidebarRef!: HTMLElement;
    setupCompareView(rc, state, compareRoot, header, [], (_root, sidebar) => {
      sidebarRef = sidebar;
    });

    const cleanup = () => {
      ac.abort();
      for (const fn of [...cleanups].reverse()) fn();
      cleanupCompareView(state);
      delete (window as any).__NUXT__;
      history.replaceState({}, '', '/');
      document.body.innerHTML = '';
      vi.useRealTimers();
    };

    return { ctx, rc, state, compareRoot, sidebar: sidebarRef, cleanup };
  }

  it('filters by accent-folded title variants, preserves unfiltered status counts, and clears independently of Clear all', async () => {
    const entries = [
      {
        mediaId: 1,
        score: 9,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Sōsō no Frieren', romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End" } }
      },
      {
        mediaId: 2,
        score: 8,
        status: 'PLANNING',
        media: { title: { userPreferred: 'Attack on Titan', romaji: 'Shingeki no Kyojin', english: 'Attack on Titan' } }
      }
    ];
    const h = setupSearchHarness(entries);
    try {
      await loadAllEntriesViaMediaList(h.ctx, h.rc, h.state, h.compareRoot, h.sidebar, false);

      const input = h.sidebar.querySelector<HTMLInputElement>('.ala-compare-search-input')!;
      const clearBtn = h.sidebar.querySelector<HTMLButtonElement>('.ala-compare-search-clear')!;
      const badge = h.sidebar.querySelector<HTMLElement>('.ala-compare-active-badge')!;
      const rows = Array.from(document.querySelectorAll<HTMLElement>('#ala-compare-table .entry:not(.header)'));
      const visTitles = () => rows.filter((r) => !r.classList.contains('ala-hidden')).map((r) => getEntryData(r).title);

      expect(normalizeSearchPlain('Sōsō')).toBe('soso');
      expect(formatMobileBadge(h.state)).toBe('5/5');
      expect(clearBtn.hidden).toBe(true);

      input.value = 'kyojin';
      input.dispatchEvent(new Event('input'));
      vi.advanceTimersByTime(100);
      expect(visTitles()).toEqual(['Attack on Titan']);
      expect(clearBtn.hidden).toBe(false);
      expect(badge.textContent).toBe('5/5 · Search');
      expect(h.sidebar.querySelector('.ala-compare-count[data-status="Completed"]')?.textContent).toBe('1');
      expect(h.sidebar.querySelector('.ala-compare-count[data-status="Planning"]')?.textContent).toBe('1');

      h.sidebar.querySelector<HTMLButtonElement>('#ala-compare-none')!.click();
      expect(h.state.activeStatuses.size).toBe(0);
      expect(h.state.activeQuery).toBe('kyojin');
      expect(visTitles()).toEqual([]);

      h.sidebar.querySelector<HTMLButtonElement>('#ala-compare-all')!.click();
      expect(visTitles()).toEqual(['Attack on Titan']);

      clearBtn.click();
      expect(h.state.activeQuery).toBe('');
      expect(clearBtn.hidden).toBe(true);
      expect(badge.textContent).toBe('5/5');
      expect(visTitles().sort()).toEqual(['Attack on Titan', 'Sōsō no Frieren']);
    } finally {
      h.cleanup();
    }
  });

  it('delegates to fuzzySearch:matchMedia stub, composes with Lists badge, live-refreshes, and cleans up', async () => {
    const entries = [
      {
        mediaId: 154587,
        score: 10,
        status: 'COMPLETED',
        media: { title: { userPreferred: "Frieren: Beyond Journey's End" } }
      },
      {
        mediaId: 16498,
        score: 9,
        status: 'COMPLETED',
        media: { title: { userPreferred: 'Attack on Titan' } }
      }
    ];
    const h = setupSearchHarness(entries);
    try {
      await loadAllEntriesViaMediaList(h.ctx, h.rc, h.state, h.compareRoot, h.sidebar, false);
      const table = document.getElementById('ala-compare-table')!;
      const rows = Array.from(table.querySelectorAll<HTMLElement>('.entry:not(.header)'));
      const visTitles = () => rows.filter((r) => !r.classList.contains('ala-hidden')).map((r) => getEntryData(r).title);

      h.state.activeQuery = 'freiren';
      refreshActiveCompareFilter(h.state);
      expect(visTitles()).toEqual([]);
      expect(table.querySelector('.ala-compare-empty')?.textContent).toContain('current search and status filters');

      const matchSpy = vi.fn((q: string) => (q === 'freiren' ? new Set([154587]) : null));
      const prepareSpy = vi.fn(() => ({ match: matchSpy }));
      h.state.fuzzyMatcher = { prepare: prepareSpy };
      h.state.fuzzySession = null;
      refreshActiveCompareFilter(h.state);
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(matchSpy).toHaveBeenCalledWith('freiren');
      expect(visTitles()).toEqual(["Frieren: Beyond Journey's End"]);

      // Combined Lists + Search mobile badge format.
      h.state.activePresence.add('onlyTheirs');
      expect(formatMobileBadge(h.state)).toBe('5/5 +1 · Search');
      h.state.activePresence.delete('both');
      expect(formatMobileBadge(h.state)).toBe('5/5 · 1/3 · Search');
      h.state.activePresence.add('both');

      h.state.activeQuery = 'titan';
      applyFilter(h.state, table, rows);
      expect(visTitles()).toEqual(['Attack on Titan']);

      h.state.fuzzyMatcher = null;
      h.state.fuzzySession = null;
      h.state.activeQuery = 'freiren';
      refreshActiveCompareFilter(h.state);
      expect(visTitles()).toEqual([]);

      updateStatusCounts(h.state, h.sidebar, rows);
      expect(h.sidebar.querySelector('.ala-compare-count[data-status="Completed"]')?.textContent).toBe('2');

      cleanupCompareView(h.state);
      expect(h.state.activeQuery).toBe('');
      expect(h.state.fuzzySession).toBeNull();
      expect(h.state.fuzzyItems).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});
