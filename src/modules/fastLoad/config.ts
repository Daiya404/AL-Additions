/** Runtime tuning knobs for FastLoad DOM optimizers, caches (ms / bytes), and prefetching. */
export const CFG = {
  lazyMedia: false,
  rowSkipping: false,
  coalesceObservers: false,
  observerBatchMs: 80,

  gqlTtl: 15_000,
  gqlStaleTtl: 5 * 60_000,
  gqlMaxBytes: 64 * 1024 * 1024,
  gqlMaxEntryBytes: 24 * 1024 * 1024,

  prefetch: true,
  earlyStart: false,
  prefetchMaxPerMin: 12,
  prefetchDwellMs: 200,
  learnWindowMs: 8_000,
  learnMaxReqs: 6
};

/** AniList GraphQL API origin used for preconnect hints and URL matching. */
export const GQL_ORIGIN = 'https://graphql.anilist.co';
/** AniList static media CDN origin used for preconnect hints. */
export const MEDIA_ORIGIN = 'https://s4.anilist.co';

/** Live diagnostic counters exposed on `window.__ALFL_STATS__`. */
export const stats = {
  graphqlRequests: 0,
  cacheHits: 0,
  deduped: 0,
  staleServed: 0,
  prefetched: 0,
  earlyStarts: 0,
  observerBatches: 0,
  observerRecordsMerged: 0
};

/**
 * Runs a callback and swallows any thrown error.
 * @param fn Callback to execute.
 * @returns The return value of `fn`, or `undefined` if it throws.
 */
export const attempt = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
  }
};

/**
 * Schedules low-priority work via `requestIdleCallback`, falling back to `setTimeout(..., 0)`
 * in browsers (such as Safari) that do not implement `requestIdleCallback`.
 * @param win Window hosting the scheduler API.
 * @param fn Callback to invoke when idle.
 * @param timeout Maximum wait in ms passed to `requestIdleCallback` (default `1500`).
 * @returns Handle returned by `requestIdleCallback` or `setTimeout`.
 */
export const idle = (win: any, fn: () => void, timeout = 1500) =>
  'requestIdleCallback' in win ? win.requestIdleCallback(fn, { timeout }) : setTimeout(fn, 0);
