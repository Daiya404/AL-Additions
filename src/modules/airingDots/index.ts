import { defineModule } from '../../core/registry';
import { clean, isAbortError } from '../../utils/helpers';
import type { CleanupFn } from '../../types';

/** Cached airing schedule state for a single anime media ID. */
interface AiringCacheEntry {
  status: string | null;
  /** Epoch milliseconds when this cache entry was last refreshed. */
  updated: number;
  /** Number of episodes already aired (`nextEpisode - 1`), or null if unscheduled. */
  aired: number | null;
  nextEpisode: number | null;
  /** Epoch milliseconds after which this entry should be re-fetched. */
  nextCheck: number;
}

defineModule({
  id: 'behindDots',
  key: 'behindDotsEnabled',
  section: 'AniList Enhancements',
  layer: 'feature',
  requiresReload: false,
  legacy: ['behindDotsEnabled', 'airingProgressIndicatorEnabled'],
  title: 'Airing Progress Indicator',
  help: 'Show an orange indicator when your watched episode count is behind the number of aired episodes.',
  debug: {
    debug: false,
    label: 'Airing Dots'
  },
  migrate(m) {
    // @migration(from: "v0.9.1", kind: "cleanup", sunset: "2-3 releases")
    // Drop pre-registry global cache key now stored under module-scoped ctx.persistent.
    m.legacy.del('daiya-anilist-airing-cache-v5');
  },
  setup(ctx) {
    const CLASS = 'daiya-behind-dot';
    const ORANGE = 'rgb(255, 152, 0)';
    const NO_AIRING_TTL = 6 * 3600e3;
    // Wait 30s past airingAt so AniList's nextAiringEpisode has rolled over before re-querying.
    const AIRING_GRACE = 30e3;
    const ERROR_RETRY = 5 * 60e3;
    const PRUNE_AGE = 30 * 86400e3;
    // Matches AniList GraphQL Page(perPage: 25) batch size.
    const BATCH = 25;
    const CONCURRENCY = 4;
    // Briefly suppress the behind-dot after a +1 click until AniList commits the new progress.
    const OPTIMISTIC_TTL = 2500;
    const QUERY =
      'query ($ids: [Int]) { Page(page: 1, perPage: 25) { media(id_in: $ids, type: ANIME) { id status nextAiringEpisode { episode airingAt timeUntilAiring } } } }';

    ctx.addStyle(`
      .${CLASS}{background:${ORANGE}!important;background-color:${ORANGE}!important;box-shadow:0 0 5px rgba(255,152,0,.85)!important;opacity:1!important}
      .${CLASS}::before,.${CLASS}::after{background:${ORANGE}!important;background-color:${ORANGE}!important}`
    );

    const cacheStore = ctx.persistent<Record<string, AiringCacheEntry>>('daiya-anilist-airing-cache-v5', (d) => {
      for (const id of Object.keys(d)) {
        if (!(Date.now() - Number(d[id]?.updated) < PRUNE_AGE)) delete d[id];
      }
    });
    const cache = cacheStore.data;

    const optimistic = new Map<string, { target: number; expiresAt: number }>();
    let disposed = false;

    // Exclude /animelist/compare, which renders side-by-side comparison columns rather than user list sections.
    const ANIMELIST_RE = /^\/(?:user\/[^/]+\/)?animelist(?:\/(?!compare(?:\/|$)).*)?$/i;
    const onListPage = (): boolean => ANIMELIST_RE.test(location.pathname);
    const idOf = (entry: Element): string | null =>
      entry.querySelector('a[href*="/anime/"]')?.getAttribute('href')?.match(/\/anime\/(\d+)(?:[/?#]|$)/i)?.[1] ||
      null;
    const needsFetch = (id: string): boolean => {
      const d = cache[id];
      return !d || !Number.isFinite(d.nextCheck) || Date.now() >= d.nextCheck;
    };
    const sectionIsWatching = (wrap: Element | null): boolean =>
      clean(wrap?.querySelector('.section-name')?.textContent) === 'Watching';

    /**
     * Collects entry row elements belonging to "Watching" list sections.
     * @returns Matching `.entry` elements across all "Watching" sections.
     */
    function watchingEntries(): Element[] {
      const out: Element[] = [];
      for (const wrap of document.querySelectorAll('.list-wrap')) {
        if (sectionIsWatching(wrap)) out.push(...Array.from(wrap.querySelectorAll('.list-entries .entry')));
      }
      return out;
    }

    /**
     * Parses the user's watched episode count from a list entry row.
     * @param entry List entry row element.
     * @returns Parsed episode count, or `null` when unavailable.
     */
    function progressOf(entry: Element): number | null {
      const m =
        entry.querySelector('.progress')?.textContent?.match(/^\s*(\d+)/) ||
        // Fallback for compact/custom list themes where .progress is absent or restructured.
        entry.textContent?.match(/(?:^|\s)(\d+)\s*\/\s*(?:\d+|\?)(?:\s|$)/);
      return m ? Number(m[1]) : null;
    }

    /**
     * Finds the releasing status indicator element on an entry row, tolerating theme/aria variations.
     * @param entry List entry row element.
     * @returns Status dot element, or `null` when not releasing or missing.
     */
    function releasingDot(entry: Element): HTMLElement | null {
      const fast = entry.querySelector<HTMLElement>('.release-status.RELEASING');
      if (fast) return fast;
      for (const el of entry.querySelectorAll<HTMLElement>(".release-status, [class*='release-status']")) {
        if (/\bRELEASING\b/i.test(typeof el.className === 'string' ? el.className : '')) return el;
        if (/^releasing$/i.test((el.getAttribute('aria-label') || el.getAttribute('title') || '').trim())) return el;
      }
      return null;
    }

    /**
     * Syncs the behind-dot class for a single list entry.
     * @param entry List entry row element.
     * @returns Media ID string if the entry is inspectable, otherwise `null`.
     */
    function updateEntry(entry: Element): string | null {
      if (!entry || !entry.isConnected) return null;
      const dot = releasingDot(entry);
      if (!dot || !sectionIsWatching(entry.closest('.list-wrap'))) return null;
      const id = idOf(entry);
      if (!id) return null;
      const watched = progressOf(entry);
      if (!Number.isFinite(watched)) {
        dot.classList.remove(CLASS);
        return id;
      }

      // Suppress dot temporarily after +1 click so intermediate Vue mutations don't flash it back.
      const opt = optimistic.get(id);
      if (opt) {
        if (Date.now() >= opt.expiresAt || (watched !== null && watched >= opt.target)) optimistic.delete(id);
        else {
          dot.classList.remove(CLASS);
          return id;
        }
      }
      const data = cache[id];
      const behind = !!data && Number.isFinite(data.aired) && watched !== null && watched < (data.aired as number);
      if (dot.classList.contains(CLASS) !== behind) dot.classList.toggle(CLASS, behind);
      return id;
    }

    /**
     * Normalizes a GraphQL Media payload into a cache entry with the next refresh timestamp.
     * @param media GraphQL Media object containing `status` and optional `nextAiringEpisode`.
     * @returns Normalized airing cache entry.
     */
    function makeEntry(media: any): AiringCacheEntry {
      const next = media.nextAiringEpisode;
      const now = Date.now();
      const base = { status: media.status || null, updated: now };
      if (!next || !Number.isFinite(Number(next.episode)))
        return { ...base, aired: null, nextEpisode: null, nextCheck: now + NO_AIRING_TTL };
      const timeUntil = Number(next.timeUntilAiring);
      const airingAt = Number(next.airingAt);
      // Prefer relative timeUntilAiring over absolute airingAt to avoid client clock skew.
      const nextCheck = Number.isFinite(timeUntil)
        ? now + Math.max(0, timeUntil) * 1000 + AIRING_GRACE
        : Number.isFinite(airingAt)
        ? airingAt * 1000 + AIRING_GRACE
        : now + NO_AIRING_TTL;
      return {
        ...base,
        // nextAiringEpisode.episode is 1-based for the upcoming episode, so episode - 1 have aired.
        aired: Math.max(0, Math.floor(Number(next.episode)) - 1),
        nextEpisode: Number(next.episode),
        nextCheck
      };
    }

    // Walk up a few ancestors because clicks often target an inner icon/span inside the + button.
    const isIncrease = (el: Element | null): boolean => {
      for (let n: Element | null = el, i = 0; i < 4 && n; i++, n = n.parentElement) {
        const label = `${n.getAttribute?.('aria-label') || ''} ${n.getAttribute?.('title') || ''}`
          .trim()
          .toLowerCase();
        if (/increase|increment|add episode|add chapter|next episode|next chapter/.test(label)) return true;
        const text = (n.textContent || '').trim();
        if (text === '+' || text === '+1') return true;
      }
      return false;
    };

    ctx.onRoute(ANIMELIST_RE, (rc) => {
      if (disposed) return;
      let routeActive = true;
      const isRouteAlive = (): boolean => !disposed && routeActive && !rc.signal.aborted;
      const pending = new Set<string>();
      const active = new Set<string>();
      const timers = new Map<string, CleanupFn>();
      let running = 0;
      const dirty = new Set<Element>();
      let fullScan = false;
      let raf = 0;

      function scanAll(): void {
        if (!isRouteAlive() || !onListPage()) return;
        const stale = new Set<string>();
        for (const entry of watchingEntries()) {
          const id = updateEntry(entry);
          if (id && needsFetch(id)) stale.add(id);
        }
        queueIDs(stale);
      }

      function repaint(ids: Set<string>): void {
        if (!isRouteAlive() || !onListPage()) return;
        for (const entry of watchingEntries()) {
          const id = idOf(entry);
          if (id && ids.has(id)) updateEntry(entry);
        }
      }

      function scheduleRefresh(id: string, at: number): void {
        const existing = timers.get(id);
        if (existing) existing();
        timers.delete(id);
        if (!isRouteAlive() || !Number.isFinite(at)) return;
        const cancel = rc.timeout(() => {
          timers.delete(id);
          if (!isRouteAlive()) return;
          queueIDs([id]);
          repaint(new Set([id]));
        // Clamp to 32-bit signed max so distant airing timestamps don't overflow setTimeout into 0ms.
        }, Math.min(Math.max(0, at - Date.now()), 2147483647));
        timers.set(id, cancel);
      }

      /**
       * Queries a batch of media IDs and updates cache, refresh timers, and visible dots.
       * @param ids Media ID strings to query (up to `BATCH`).
       */
      async function updateBatch(ids: string[]): Promise<void> {
        if (!isRouteAlive()) return;
        const returned = new Set<string>();
        try {
          const data = await rc.api.query(QUERY, { ids: ids.map(Number) });
          if (!isRouteAlive()) return;
          for (const m of data?.Page?.media || []) {
            const id = String(m.id);
            returned.add(id);
            cache[id] = makeEntry(m);
            scheduleRefresh(id, cache[id].nextCheck);
          }
        } catch (err) {
          if (!isRouteAlive() || isAbortError(err)) return;
        }

        if (!isRouteAlive()) return;

        // Back off missing/errored IDs while keeping any previously known aired count intact.
        const retryAt = Date.now() + ERROR_RETRY;
        for (const id of ids) {
          if (returned.has(id)) continue;
          const ex = cache[id];
          if (ex && Number.isFinite(ex.aired)) ex.nextCheck = retryAt;
          else cache[id] = { aired: null, nextEpisode: null, status: null, nextCheck: retryAt, updated: Date.now() };
          scheduleRefresh(id, retryAt);
        }
        cacheStore.save();
        if (returned.size) repaint(returned);
      }

      /**
       * Enqueues stale media IDs and drains up to `CONCURRENCY` batches in parallel.
       * @param ids Media IDs to schedule for fetching.
       */
      function queueIDs(ids: Iterable<string>): void {
        if (!isRouteAlive()) return;
        for (const raw of ids) {
          const id = String(raw);
          if (!active.has(id)) pending.add(id);
        }
        while (running < CONCURRENCY && pending.size) {
          if (!isRouteAlive()) break;
          const batch: string[] = [];
          for (const id of pending) {
            pending.delete(id);
            active.add(id);
            batch.push(id);
            if (batch.length >= BATCH) break;
          }
          running++;
          updateBatch(batch)
            .catch((e) => {
              if (isRouteAlive() && !isAbortError(e)) ctx.log.error('airing batch', e);
            })
            .finally(() => {
              batch.forEach((id) => active.delete(id));
              running--;
              if (isRouteAlive()) queueIDs([]);
            });
        }
      }

      function flush(): void {
        raf = 0;
        if (!isRouteAlive() || !onListPage()) {
          dirty.clear();
          fullScan = false;
          return;
        }
        if (fullScan) {
          fullScan = false;
          dirty.clear();
          scanAll();
          return;
        }
        const stale = new Set<string>();
        for (const entry of dirty) {
          const id = updateEntry(entry);
          if (id && needsFetch(id)) stale.add(id);
        }
        dirty.clear();
        queueIDs(stale);
      }

      const mark = (): void => {
        if (!isRouteAlive()) return;
        if (!raf) raf = requestAnimationFrame(flush);
      };

      const refresh = rc.debounce(scanAll, 100);

      rc.onBodyMutation((muts) => {
        if (!isRouteAlive()) return;
        for (const m of muts) {
          const t = (m.target.nodeType === 1 ? m.target : m.target.parentElement) as Element | null;
          const own = t?.closest?.('.entry');
          if (own) {
            dirty.add(own);
            mark();
          }
          for (const n of Array.from(m.addedNodes)) {
            if (n.nodeType !== 1) continue;
            const el = n as Element;
            if (el.matches('.entry')) dirty.add(el);
            else {
              el.querySelectorAll('.entry').forEach((e) => dirty.add(e));
              if (el.matches('.list-wrap, .section-name') || el.querySelector('.section-name')) fullScan = true;
            }
            mark();
          }
        }
      });

      // Capture-phase listener catches +1 clicks before AniList mutates DOM or stops propagation.
      rc.listen(
        document,
        'pointerdown',
        (e) => {
          if (!(e.target instanceof Element) || !isIncrease(e.target)) return;
          const entry = e.target.closest('.entry');
          const dot = entry && releasingDot(entry);
          if (!dot || !dot.classList.contains(CLASS)) return;
          const id = idOf(entry);
          const data = id && cache[id];
          const watched = progressOf(entry);
          if (
            data &&
            Number.isFinite(data.aired) &&
            Number.isFinite(watched) &&
            watched !== null &&
            watched + 1 >= (data.aired as number)
          ) {
            optimistic.set(id, { target: watched + 1, expiresAt: Date.now() + OPTIMISTIC_TTL });
            dot.classList.remove(CLASS);
          }
        },
        true
      );

      for (const type of ['click', 'input', 'change']) {
        rc.listen(
          document,
          type,
          (e) => {
            if (e.target instanceof Element && e.target.closest('.entry')) refresh();
          },
          true
        );
      }
      rc.listen(window, 'focus', refresh);
      rc.listen(document, 'visibilitychange', () => {
        if (!document.hidden) refresh();
      });

      rc.interval(scanAll, 60000);
      const startList = () => {
        if (!isRouteAlive()) return;
        scanAll();
        // Only schedule timers for entries currently in the DOM (avoid waking up for stale cache keys).
        const visibleIds = new Set<string>();
        for (const el of watchingEntries()) {
          const id = idOf(el);
          if (id) visibleIds.add(id);
        }
        for (const id of visibleIds) {
          const entry = cache[id];
          if (entry && Number.isFinite(entry.nextCheck) && Date.now() < entry.nextCheck) {
            scheduleRefresh(id, entry.nextCheck);
          }
        }
        // Staggered re-scans catch list rows hydrated asynchronously by Vue after initial route mount.
        rc.timeout(scanAll, 500);
        rc.timeout(scanAll, 1500);
      };
      rc.ready(startList);

      rc.onCleanup(() => {
        routeActive = false;
        refresh.cancel();
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        for (const cancel of timers.values()) cancel();
        timers.clear();
        pending.clear();
        dirty.clear();
        fullScan = false;
      });
    });

    ctx.onCleanup(() => {
      disposed = true;
      optimistic.clear();
      document.querySelectorAll(`.${CLASS}`).forEach((el) => el.classList.remove(CLASS));
    });
  }
});