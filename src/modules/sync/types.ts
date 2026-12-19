import { MEDIA_TYPES, type SyncMediaType, type ManualOverride, type ManualOverrideStore } from '../../types';

/** Supported sync media categories. */
export const TYPES = MEDIA_TYPES;
export type { SyncMediaType, ManualOverride, ManualOverrideStore };

/**
 * Formats a media type code as a title-cased display label for sync logs and UI.
 * @param t Media type code (`'ANIME'` or `'MANGA'`).
 * @returns `'Anime'` for `'ANIME'`, otherwise `'Manga'`.
 */
export const typeLabel = (t: string): string => (t === 'ANIME' ? 'Anime' : 'Manga');

/** Live progress snapshot exposed to the sync panel UI. */
export interface SyncProgress {
  phase: 'idle' | 'fetching' | 'pushing';
  /** Entries checked or resolved so far (including skipped/unchanged). */
  done: number;
  total: number;
  /** Entries with a non-empty diff queued for MAL updates. */
  changed: number;
}

/** Per-type outcome tallies accumulated across a single `syncType` pass. */
export interface SyncCounters {
  pushed: number;
  deleted: number;
  unchanged: number;
  /** Skipped via suppression cache after identical payload/rejection for the same `updatedAt`. */
  settled: number;
  skipped: number;
  unmatched: number;
  conflicts: number;
  /** Retryable errors (429, 5xx, network, HTML 403); prevents advancing watermarks. */
  transient: number;
  /** Non-retryable rejections (400, 404, API 403) suppressed until the AniList entry changes. */
  permanent: number;
}

/** Queued Exact Match deletion captured on AniList and awaiting confirmation + MAL removal. */
export interface PendingDelete {
  mediaId: number;
  malId?: number;
  type: SyncMediaType;
  title: string;
  /** Epoch milliseconds when the AniList deletion was confirmed. */
  deletedAt: number;
}

/** Normalized AniList list entry prepared for matching and MAL diffing. */
export interface AniListSyncEntry {
  status: string;
  /** AniList `POINT_100` score (0-100). */
  score: number;
  progress: number;
  progressVolumes?: number;
  repeat: number;
  notes?: string;
  /** AniList entry update timestamp in epoch seconds. */
  updatedAt: number;
  startedAt?: { year?: number; month?: number; day?: number };
  completedAt?: { year?: number; month?: number; day?: number };
  mediaId: number;
  idMal: number;
  title: string;
  /** Raw unnormalized titles preserved for MAL search API queries. */
  queryTitles: string[];
  /** `strictTitle`-normalized variants used for local MAL list matching. */
  titles: string[];
  startYear: number;
}

/** AniList entry paired with its resolved MyAnimeList ID. */
export interface SyncTarget {
  entry: AniListSyncEntry;
  malId: number;
  /** True when backed by a manual override or AniList's `media.idMal` (wins dedupe ties). */
  explicit: boolean;
}

/** Resolved target carrying a minimal non-empty MAL update payload. */
export interface SyncJob extends SyncTarget {
  patch: Record<string, any>;
}

/** Error annotated with control-flow metadata for sync cancellation and auth/HTTP handling. */
export interface FlaggedError extends Error {
  cancelled?: boolean;
  abort?: boolean;
  auth?: string;
  status?: number;
  /** True when an HTTP 403 body is an HTML challenge/block page (treated as transient). */
  html?: boolean;
}
