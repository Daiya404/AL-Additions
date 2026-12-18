import { searchMalId, log, strictTitle, type MalCallOptions } from '../../api/mal';
import { isAbortError } from '../../utils/helpers';
import { stores, markDone, checkCancel, ID_MISS_TTL_MS } from './state';
import { STATUS_MAP } from './reconcile';
import { SyncMediaType, AniListSyncEntry, SyncTarget, SyncCounters, typeLabel } from './types';
import { getOverride } from '../../api/malOverrides';

/**
 * Indexes normalized MAL titles to their MAL IDs. Duplicate normalized titles
 * map to `-1` so `localMatch` treats ambiguous titles as unresolved rather than guessing.
 * @param mal Current MAL list map keyed by MAL ID.
 * @returns Map from `strictTitle`-normalized title to MAL ID, or `-1` on collision.
 */
export function buildTitleIndex(mal: Record<number, any>): Map<string, number> {
  const idx = new Map<string, number>();
  for (const [id, st] of Object.entries(mal)) {
    const t = strictTitle(st?.__malTitle);
    if (!t) continue;
    idx.set(t, idx.has(t) && idx.get(t) !== Number(id) ? -1 : Number(id));
  }
  return idx;
}

/**
 * Matches an AniList entry against the user's fetched MAL list by normalized title.
 * @param entry AniList entry whose normalized `titles` are checked.
 * @param idx Title index produced by `buildTitleIndex`.
 * @returns Matched MAL ID, or `null` when unmatched or ambiguous across candidates.
 */
export function localMatch(entry: AniListSyncEntry, idx: Map<string, number>): number | null {
  let match: number | null = null;
  for (const t of entry.titles) {
    const id = idx.get(t);
    if (id == null) continue;
    if (id === -1 || (match && match !== id)) return null;
    match = id;
  }
  return match;
}

/**
 * Resolves a cached or explicit MAL ID using precedence:
 * manual override > AniList `idMal` (unless marked 404-bad within `ID_MISS_TTL_MS`)
 * > cached positive match > fresh negative miss (`0`).
 * @param type Media list type (`ANIME` or `MANGA`).
 * @param entry AniList entry to resolve.
 * @returns Resolved MAL ID, `0` for a fresh miss or AniList-Only override, or `undefined` when lookup is needed.
 */
export function cachedId(type: SyncMediaType, entry: AniListSyncEntry): number | undefined {
  const override = getOverride(entry.mediaId);
  if (override) return override.malId;
  const c = stores[type].ids.data[entry.mediaId];
  const fresh = !!c && Date.now() - c.t < ID_MISS_TTL_MS;
  if (entry.idMal) return fresh && c.bad === entry.idMal ? 0 : entry.idMal;
  if (c && c.m > 0) return c.m;
  return fresh ? 0 : undefined;
}

/**
 * Persists a MAL ID lookup result in the `idmap` cache.
 * @param type Media list type (`ANIME` or `MANGA`).
 * @param mediaId AniList media ID key (no-op when falsy).
 * @param malId Resolved MAL ID, or `0` to record a lookup miss.
 * @param bad Optional broken `idMal` value to suppress until `ID_MISS_TTL_MS` expires.
 */
export function rememberId(type: SyncMediaType, mediaId: number, malId: number, bad?: number): void {
  if (!mediaId) return;
  const rec: any = { m: malId || 0, t: Date.now() };
  if (bad) rec.bad = bad;
  stores[type].ids.data[mediaId] = rec;
  stores[type].ids.save();
}

function checkTargetCancel(opts?: MalCallOptions): void {
  if (opts?.checkCancel) opts.checkCancel();
  else checkCancel();
  if (opts?.signal?.aborted) {
    const e: Error & { cancelled?: boolean } = new Error('Sync stopped.');
    e.cancelled = true;
    throw e;
  }
}

/**
 * Runs `worker` across `items` with bounded concurrency. Stops pulling new items
 * once any lane throws or cancellation/abort triggers, then rethrows the first failure.
 * @param items Items to process.
 * @param worker Async callback invoked with each item and its index.
 * @param concurrency Maximum number of concurrent worker lanes.
 * @param opts Optional call options or abort signal checked before each item.
 */
export async function runPool<T>(
  items: T[],
  worker: (item: T, idx: number) => Promise<void>,
  concurrency: number,
  opts?: MalCallOptions | AbortSignal
): Promise<void> {
  const poolOpts: MalCallOptions | undefined =
    opts && typeof (opts as AbortSignal).aborted === 'boolean'
      ? { signal: opts as AbortSignal }
      : (opts as MalCallOptions | undefined);
  let i = 0;
  let failure: any = null;
  const lane = async (): Promise<void> => {
    while (!failure && i < items.length) {
      if (poolOpts?.checkCancel || poolOpts?.signal) {
        try {
          checkTargetCancel(poolOpts);
        } catch (e) {
          failure = failure || e;
          break;
        }
      }
      const n = i++;
      if (n >= items.length) break;
      try {
        await worker(items[n], n);
      } catch (e) {
        failure = failure || e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) || 1 }, lane));
  if (failure) throw failure;
}

/**
 * Resolves AniList entries into MAL sync targets via manual overrides, `idmap` cache,
 * local MAL list title matching, and finally bounded-concurrency MAL search queries.
 * @param type Media list type (`ANIME` or `MANGA`).
 * @param entries AniList entries to resolve.
 * @param mal Current MAL list map used for local title indexing.
 * @param c Counters updated with skipped, unmatched, and transient lookup tallies.
 * @param opts Optional call options or abort signal for cancellation.
 * @returns Resolved AniList-to-MAL sync targets.
 */
export async function resolveTargets(
  type: SyncMediaType,
  entries: AniListSyncEntry[],
  mal: Record<number, any>,
  c: SyncCounters,
  opts?: MalCallOptions | AbortSignal
): Promise<SyncTarget[]> {
  const rawOpts: MalCallOptions | undefined =
    opts && typeof (opts as AbortSignal).aborted === 'boolean'
      ? { signal: opts as AbortSignal }
      : (opts as MalCallOptions | undefined);
  const malOpts: MalCallOptions = {
    checkCancel: () => checkTargetCancel(rawOpts),
    signal: rawOpts?.signal
  };
  const idx = buildTitleIndex(mal);
  const targets: SyncTarget[] = [];
  const pending: AniListSyncEntry[] = [];
  const unmatched: string[] = [];

  for (const entry of entries) {
    if (!entry.mediaId || !STATUS_MAP[type][entry.status]) {
      c.skipped++;
      markDone();
      continue;
    }
    // Manual overrides take precedence over AniList idMal and idmap caches (0 = AniList-Only).
    const override = getOverride(entry.mediaId);
    if (override) {
      if (override.malId === 0) {
        c.skipped++;
        markDone();
        continue;
      }
      if (override.malId > 0) {
        targets.push({ entry, malId: override.malId, explicit: true });
        continue;
      }
    }
    const id = cachedId(type, entry);
    if (id !== undefined && id > 0) {
      targets.push({ entry, malId: id, explicit: id === entry.idMal });
      continue;
    }
    if (id === 0) {
      c.unmatched++;
      markDone();
      continue;
    }
    const local = localMatch(entry, idx);
    if (local && local > 0) {
      rememberId(type, entry.mediaId, local);
      targets.push({ entry, malId: local, explicit: false });
      continue;
    }
    pending.push(entry);
  }

  // Cap MAL search concurrency to 3 to stay gentle on MAL search rate limits.
  await runPool(
    pending,
    async (entry) => {
      let id = 0;
      try {
        id = await searchMalId(type, entry, malOpts);
      } catch (e: any) {
        if (e?.auth || e?.cancelled || e?.abort || isAbortError(e)) throw e;
        // Recording c.transient here also signals Exact Match to skip orphan deletion.
        c.transient++;
        markDone();
        log(
          `${typeLabel(type)}: could not look up "${entry.title.slice(0, 45)}" on MAL: ${e.message}. Will retry on a later sync.`,
          'warn'
        );
        return;
      }
      rememberId(type, entry.mediaId, id);
      if (id > 0) targets.push({ entry, malId: id, explicit: false });
      else {
        c.unmatched++;
        unmatched.push(entry.title);
        markDone();
      }
    },
    3,
    malOpts
  );

  if (unmatched.length)
    log(
      `${typeLabel(type)}: no confident MAL match for ${unmatched.length} title(s). Skipped: ${unmatched
        .slice(0, 5)
        .map((t) => `"${t.slice(0, 30)}"`)
        .join(', ')}${unmatched.length > 5 ? `, plus ${unmatched.length - 5} more` : ''}. Use Full Resync after adding/fixing MAL entries.`,
      'warn'
    );

  return targets;
}

/**
 * Deduplicates multiple AniList entries claiming the same `malId`, preferring
 * explicit (`idMal`/override) matches and then most recently updated entries.
 * @param type Media list type (`ANIME` or `MANGA`).
 * @param targets Resolved targets that may contain duplicate MAL IDs.
 * @param c Counters incremented for each conflicting duplicate dropped.
 * @returns Deduplicated targets sorted by `updatedAt` descending.
 */
export function dedupeTargets(type: SyncMediaType, targets: SyncTarget[], c: SyncCounters): SyncTarget[] {
  const best = new Map<number, SyncTarget>();
  for (const t of targets) {
    const cur = best.get(t.malId);
    if (!cur) {
      best.set(t.malId, t);
      continue;
    }
    const better = Number(t.explicit) - Number(cur.explicit) || t.entry.updatedAt - cur.entry.updatedAt;
    const loser = better > 0 ? cur : t;
    if (better > 0) best.set(t.malId, t);
    c.conflicts++;
    markDone();
    log(
      `${typeLabel(type)}: "${loser.entry.title.slice(0, 40)}" and another AniList entry resolve to MAL ID ${
        loser.malId
      }; only one can be synced, so the preferred entry wins.`,
      'warn'
    );
  }
  return [...best.values()].sort((a, b) => b.entry.updatedAt - a.entry.updatedAt);
}