import type { MediaListResult } from "../../api/anilist";
import { defineModule } from "../../core/registry";
import {
  composeAbortSignals,
  createAbortError,
  esc,
  isAbortError,
  sleep,
} from "../../utils/helpers";

// Keep mediaId_in filter batches small so mixed-frequency activity histories paginate cleanly.
const TARGETED_BATCH_SIZE = 10;

export type ScanMode = "TARGETED" | "FEED";
export type ScanOrder = "ASC" | "DESC";
export type ScanState = "idle" | "scanning" | "paused" | "done";

/** AniList partial-precision date where any component may be null. */
export interface FuzzyDate {
  year: number | null;
  month: number | null;
  day: number | null;
}

/** List entry queued for start/finish date backfill. */
export interface ListEntryCandidate {
  entryId: number;
  mediaId: number;
  mediaType: "ANIME" | "MANGA";
  title: string;
  status: string;
  repeat: number;
  startedAt: FuzzyDate;
  completedAt: FuzzyDate;
}

/** Normalized AniList ListActivity item used for date inference. */
export interface ActivityRecord {
  id: number;
  status: string;
  progress: string | null;
  /** Unix timestamp in seconds. */
  createdAt: number;
  mediaId: number;
}

/** Proposed date mutation derived from activity logs or finish-date fallback. */
export interface ProposedDateUpdate {
  entry: ListEntryCandidate;
  newStartedAt: FuzzyDate | null;
  newCompletedAt: FuzzyDate | null;
  /** Human-readable provenance of `newStartedAt` (e.g. `"watched episode 1"` or `"assumed ..."`). */
  startSource: string | null;
  selected: boolean;
}

/** Candidate entry without a date proposal yet, along with any terminal scan exclusion reason. */
export interface UnresolvedCandidate {
  entry: ListEntryCandidate;
  missingLabel: string;
  ruledOutReason: string | null;
}

const ACTIVITY_PAGE_QUERY = `
query (
  $userId: Int!,
  $page: Int!,
  $types: [ActivityType!],
  $mediaIds: [Int],
  $sort: [ActivitySort!]
) {
  Page(page: $page, perPage: 50) {
    pageInfo {
      hasNextPage
      currentPage
      lastPage
    }
    activities(
      userId: $userId,
      type_in: $types,
      mediaId_in: $mediaIds,
      sort: $sort
    ) {
      ... on ListActivity {
        id
        status
        progress
        createdAt
        media { id }
      }
    }
  }
}
`;

const SAVE_ENTRY_MUTATION = `
mutation ($id: Int!, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput) {
  SaveMediaListEntry(id: $id, startedAt: $startedAt, completedAt: $completedAt) {
    id
    startedAt { year month day }
    completedAt { year month day }
  }
}
`;

/**
 * Coerces optional AniList date components into a normalized `FuzzyDate`.
 * @param d Partial date object from AniList.
 * @returns `FuzzyDate` with missing parts set to `null`.
 */
export function normalizeFuzzyDate(
  d?: { year?: number | null; month?: number | null; day?: number | null } | null,
): FuzzyDate {
  return {
    year: d?.year ?? null,
    month: d?.month ?? null,
    day: d?.day ?? null,
  };
}

/**
 * Checks whether all three date components are absent or zero.
 * @param d Date to inspect.
 * @returns `true` when year, month, and day are all empty/falsy.
 */
export function isDateEmpty(d: FuzzyDate | null | undefined): boolean {
  return !d || (!d.year && !d.month && !d.day);
}

/**
 * Checks whether year, month, and day are all present.
 * @param d Date to inspect.
 * @returns `true` only when all three components are truthy.
 */
export function isDateComplete(d: FuzzyDate | null | undefined): boolean {
  return Boolean(d && d.year && d.month && d.day);
}

/**
 * Formats a `FuzzyDate` as `YYYY-MM-DD` using `?` placeholders for missing parts.
 * @param d Date to format.
 * @returns Formatted date string, or an em dash placeholder when blank.
 */
export function formatFuzzyDate(d: FuzzyDate | null | undefined): string {
  if (!d || (!d.year && !d.month && !d.day)) return "—";
  const y = d.year ? String(d.year).padStart(4, "0") : "????";
  const m = d.month ? String(d.month).padStart(2, "0") : "??";
  const day = d.day ? String(d.day).padStart(2, "0") : "??";
  return `${y}-${m}-${day}`;
}

/**
 * Converts Unix epoch seconds into a local-calendar `FuzzyDate`.
 * @param unixSeconds Timestamp in seconds since the Unix epoch.
 * @returns Local-timezone `FuzzyDate`.
 */
export function fuzzyDateFromTimestamp(unixSeconds: number): FuzzyDate {
  const dt = new Date(unixSeconds * 1000);
  return {
    year: dt.getFullYear(),
    month: dt.getMonth() + 1,
    day: dt.getDate(),
  };
}

/**
 * Total ordering for `FuzzyDate` values, treating missing components as `0`.
 * @param a First date.
 * @param b Second date.
 * @returns Negative, zero, or positive ordering difference.
 */
export function compareFuzzyDates(a: FuzzyDate, b: FuzzyDate): number {
  const ay = a.year ?? 0;
  const by = b.year ?? 0;
  if (ay !== by) return ay - by;
  const am = a.month ?? 0;
  const bm = b.month ?? 0;
  if (am !== bm) return am - bm;
  return (a.day ?? 0) - (b.day ?? 0);
}

/**
 * Compares two `FuzzyDate` values at their coarsest shared precision so partial dates
 * (e.g. `2022-??-??`) remain compatible with full dates in the same year/month.
 * @param a First date.
 * @param b Second date.
 * @returns Negative, zero, or positive difference, or `0` once either side lacks a component.
 */
export function compareFuzzyDatesCompatible(a: FuzzyDate, b: FuzzyDate): number {
  if (a.year == null || b.year == null) return 0;
  if (a.year !== b.year) return a.year - b.year;
  if (a.month == null || b.month == null) return 0;
  if (a.month !== b.month) return a.month - b.month;
  if (a.day == null || b.day == null) return 0;
  return a.day - b.day;
}

/**
 * Matches progress strings starting at episode/chapter 1 (e.g. `"1"` or `"1 - 3"`, excluding `"10"`).
 * @param progress Activity progress string.
 * @returns `true` when progress begins at `1`.
 */
export function isFirstProgress(progress: string | null): boolean {
  if (!progress) return false;
  return /^1(?:\s*-|$)/.test(progress.trim());
}

/**
 * Checks whether an entry's start date should be backfilled under the given partial-date policy.
 * @param entry Candidate list entry.
 * @param fillPartialDates Whether incomplete dates (missing year/month/day) also qualify.
 * @returns `true` if `startedAt` needs backfilling.
 */
export function entryNeedsStart(
  entry: ListEntryCandidate,
  fillPartialDates: boolean,
): boolean {
  return fillPartialDates
    ? !isDateComplete(entry.startedAt)
    : isDateEmpty(entry.startedAt);
}

/**
 * Checks whether a `COMPLETED` entry's finish date should be backfilled.
 * @param entry Candidate list entry.
 * @param fillPartialDates Whether incomplete dates (missing year/month/day) also qualify.
 * @returns `true` if `completedAt` needs backfilling.
 */
export function entryNeedsFinish(
  entry: ListEntryCandidate,
  fillPartialDates: boolean,
): boolean {
  return (
    entry.status === "COMPLETED" &&
    (fillPartialDates
      ? !isDateComplete(entry.completedAt)
      : isDateEmpty(entry.completedAt))
  );
}

/**
 * Produces a short label summarizing which date fields are missing on an unresolved entry.
 * @param entry Candidate list entry.
 * @param fillPartialDates Whether incomplete dates count as missing.
 * @returns `'Start & Finish'`, `'Start date'`, `'Finish date'`, or `'None'`.
 */
export function describeMissingDates(
  entry: ListEntryCandidate,
  fillPartialDates: boolean,
): string {
  const needS = entryNeedsStart(entry, fillPartialDates);
  const needF = entryNeedsFinish(entry, fillPartialDates);
  if (needS && needF) return "Start & Finish";
  if (needS) return "Start date";
  if (needF) return "Finish date";
  return "None";
}

/**
 * Splits an ID array into fixed-size chunks for batched GraphQL queries.
 * @param ids Array of numeric media IDs.
 * @param size Maximum chunk length.
 * @returns Array of ID subarrays.
 */
export function chunkIds(ids: number[], size: number): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

/**
 * Infers missing start and/or finish dates from fetched list activities.
 * Enforces chronological consistency (`startedAt <= completedAt`) using precision-aware bounds
 * and suppresses finish inference when rewatch/reread logs precede the earliest completion.
 * @param entry Candidate list entry.
 * @param activities Activity records collected for this media entry.
 * @param fillPartialDates Whether incomplete dates should be replaced.
 * @returns Proposed update, or `null` if no compatible date could be inferred.
 */
export function inferDatesFromActivities(
  entry: ListEntryCandidate,
  activities: ActivityRecord[],
  fillPartialDates: boolean,
): ProposedDateUpdate | null {
  const needsStart = entryNeedsStart(entry, fillPartialDates);
  const needsFinish = entryNeedsFinish(entry, fillPartialDates);

  if (!needsStart && !needsFinish) return null;

  // Sort chronologically regardless of whether activities arrived from ASC or DESC scans.
  const sorted = [...activities].sort((a, b) => a.createdAt - b.createdAt);

  let earliestProgress: ActivityRecord | null = null;
  let earliestCompleted: ActivityRecord | null = null;
  let earliestRewatch: ActivityRecord | null = null;

  for (const act of sorted) {
    const st = act.status.trim().toLowerCase();
    if (
      (st === "watched episode" || st === "read chapter") &&
      !earliestProgress
    ) {
      earliestProgress = act;
    } else if (
      (st === "rewatched episode" || st === "reread chapter") &&
      !earliestRewatch
    ) {
      earliestRewatch = act;
    } else if (st === "completed" && !earliestCompleted) {
      earliestCompleted = act;
    }
  }

  // If a rewatch log precedes the earliest "completed" log on a repeated entry, that completion
  // likely belongs to a rewatch rather than the original watch, so do not trust it.
  if (
    earliestCompleted &&
    entry.repeat > 0 &&
    earliestRewatch &&
    earliestRewatch.createdAt <= earliestCompleted.createdAt
  ) {
    earliestCompleted = null;
  }

  let newCompletedAt: FuzzyDate | null = null;
  if (needsFinish && earliestCompleted) {
    const candidateFinish = fuzzyDateFromTimestamp(earliestCompleted.createdAt);
    if (
      isDateEmpty(entry.startedAt) ||
      compareFuzzyDatesCompatible(entry.startedAt, candidateFinish) <= 0
    ) {
      newCompletedAt = candidateFinish;
    }
  }

  let newStartedAt: FuzzyDate | null = null;
  let startSource: string | null = null;

  if (needsStart) {
    const startAct = earliestProgress ?? earliestCompleted;
    if (startAct) {
      const candidateStart = fuzzyDateFromTimestamp(startAct.createdAt);
      const effectiveFinish = newCompletedAt ?? entry.completedAt;
      if (
        isDateEmpty(effectiveFinish) ||
        compareFuzzyDatesCompatible(candidateStart, effectiveFinish) <= 0
      ) {
        newStartedAt = candidateStart;
        startSource =
          startAct.status.trim().toLowerCase() === "completed"
            ? "completed (no ep/ch log)"
            : startAct.progress
              ? `${startAct.status} ${startAct.progress}`
              : startAct.status;
      }
    }
  }

  if (!newStartedAt && !newCompletedAt) return null;

  return {
    entry,
    newStartedAt,
    newCompletedAt,
    startSource,
    selected: true,
  };
}

/**
 * Fallback proposal setting `startedAt = completedAt` (unselected by default) when no earlier
 * activity logs exist. Skips entries already confirmed as single-day on complete dates.
 * @param entry Candidate list entry.
 * @param fillPartialDates Whether incomplete dates qualify for backfilling.
 * @returns Assumed start-date proposal, or `null` when ineligible.
 */
export function assumeStartFromFinish(
  entry: ListEntryCandidate,
  fillPartialDates: boolean,
): ProposedDateUpdate | null {
  if (!entryNeedsStart(entry, fillPartialDates)) return null;

  const hasUsableFinish = fillPartialDates
    ? isDateComplete(entry.completedAt)
    : !isDateEmpty(entry.completedAt);

  if (!hasUsableFinish) return null;
  const isSingleDay =
    isDateComplete(entry.startedAt) &&
    isDateComplete(entry.completedAt) &&
    compareFuzzyDates(entry.startedAt, entry.completedAt) === 0;
  if (isSingleDay) return null;

  return {
    entry,
    newStartedAt: { ...entry.completedAt },
    newCompletedAt: null,
    startSource: "assumed from finish date (no earlier log)",
    selected: false,
  };
}

/**
 * Recomputes proposed updates and unresolved entries from accumulated scan state,
 * preserving user checkbox selections across live incremental re-renders.
 * @param candidates Remaining candidate entries keyed by media ID.
 * @param activitiesByMedia Collected activity records keyed by media ID.
 * @param ruledOutReasons Terminal exclusion notes keyed by media ID.
 * @param noEarlierLogsIds Media IDs proven to have no earlier activity logs.
 * @param scanDone Whether the full scan has finished.
 * @param fillPartialDates Whether incomplete dates should be backfilled.
 * @param selectionState Persisted user checkbox states keyed by media ID.
 * @returns Updated `proposals` and `unresolved` arrays for rendering.
 */
export function buildScanSnapshot(
  candidates: Map<number, ListEntryCandidate>,
  activitiesByMedia: Map<number, ActivityRecord[]>,
  ruledOutReasons: Map<number, string>,
  noEarlierLogsIds: Set<number>,
  scanDone: boolean,
  fillPartialDates: boolean,
  selectionState: Map<number, boolean>,
): { proposals: ProposedDateUpdate[]; unresolved: UnresolvedCandidate[] } {
  const proposals: ProposedDateUpdate[] = [];
  const unresolved: UnresolvedCandidate[] = [];

  for (const [mid, entry] of candidates) {
    const acts = activitiesByMedia.get(mid);
    let proposal =
      acts && acts.length > 0
        ? inferDatesFromActivities(entry, acts, fillPartialDates)
        : null;

    // Defer start-from-finish assumptions until the scan finishes or proves no earlier logs exist.
    if (!proposal && (scanDone || noEarlierLogsIds.has(mid))) {
      proposal = assumeStartFromFinish(entry, fillPartialDates);
    }

    if (proposal) {
      const prevSelected = selectionState.get(mid);
      if (prevSelected !== undefined) {
        proposal.selected = prevSelected;
      }
      proposals.push(proposal);
    } else {
      unresolved.push({
        entry,
        missingLabel: describeMissingDates(entry, fillPartialDates),
        ruledOutReason: ruledOutReasons.get(mid) ?? null,
      });
    }
  }

  return { proposals, unresolved };
}

function isAssumedProposal(p: ProposedDateUpdate): boolean {
  return Boolean(p.startSource?.startsWith("assumed"));
}

const buildDateBackfillModalCss = (sel: string): string =>
  `@keyframes alaDbfModalIn {from{opacity:0;transform:translateY(8px) scale(0.985);}to{opacity:1;transform:translateY(0) scale(1);}}
      @keyframes alaDbfIndeterminate {0%{transform:translateX(-100%);}100%{transform:translateX(350%);}}
      @keyframes alaDbfPulse {0%,100%{opacity:1;transform:scale(1);}50%{opacity:0.4;transform:scale(0.85);}}
      ${sel} .ala-core-sheet {max-height:88vh;border:1px solid rgba(var(--color-text),0.1);font-size:1.3rem;animation:alaDbfModalIn 0.16s ease-out;}
      ${sel} .ala-core-head {padding:16px 22px;background:rgb(var(--color-background));border-bottom:1px solid rgba(var(--color-text),0.08);align-items:flex-start;}
      ${sel} .ala-dbf-progress-track {height:3px;width:100%;background:rgba(var(--color-text),0.07);overflow:hidden;position:relative;flex-shrink:0;}
      ${sel} .ala-dbf-progress-fill {height:100%;width:0%;background:rgb(var(--color-blue));transition:width 0.25s ease;}
      ${sel} .ala-dbf-progress-fill.indeterminate {width:30%;animation:alaDbfIndeterminate 1.35s infinite ease-in-out;}
      ${sel} .ala-dbf-progress-fill.applying {background:rgb(var(--color-green));}
      ${sel} .ala-core-body {padding:18px 22px;}
      ${sel} .ala-core-body::-webkit-scrollbar {width:8px;}
      ${sel} .ala-core-body::-webkit-scrollbar-thumb {background:rgba(var(--color-text),0.18);border-radius:4px;}
      ${sel} .ala-core-body::-webkit-scrollbar-thumb:hover {background:rgba(var(--color-text),0.3);}
      ${sel} .ala-dbf-config-bar {display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;}
      ${sel} .ala-dbf-config-chip {display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;font-size:1.15rem;background:rgba(var(--color-text),0.07);color:rgb(var(--color-text-lighter));}
      ${sel} .ala-dbf-config-chip strong {color:rgb(var(--color-text));font-weight:600;}
      ${sel} .ala-dbf-mode-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;}
      ${sel} .ala-dbf-mode-card {display:flex;flex-direction:column;align-items:flex-start;text-align:left;gap:8px;width:100%;padding:16px 18px;border-radius:8px;background:rgb(var(--color-background));border:1px solid rgba(var(--color-text),0.1);color:rgb(var(--color-text));cursor:pointer;transition:border-color 0.15s,transform 0.12s,background 0.15s;}
      ${sel} .ala-dbf-mode-card:hover {border-color:rgb(var(--color-blue));background:rgba(var(--color-blue),0.06);transform:translateY(-1px);}
      ${sel} .ala-dbf-mode-card-head {display:flex;align-items:center;justify-content:space-between;width:100%;gap:8px;flex-wrap:wrap;}
      ${sel} .ala-dbf-mode-card-title {font-size:1.4rem;font-weight:700;color:rgb(var(--color-text));}
      ${sel} .ala-dbf-mode-badge {padding:2px 8px;border-radius:999px;font-size:1.05rem;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;background:rgba(var(--color-blue),0.16);color:rgb(var(--color-blue));}
      ${sel} .ala-dbf-mode-desc {font-size:1.2rem;line-height:1.45;color:rgb(var(--color-text-lighter));font-weight:400;}
      ${sel} .ala-dbf-stats {display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:14px;}
      ${sel} .ala-dbf-stat-card {padding:10px 14px;border-radius:7px;background:rgb(var(--color-background));border:1px solid rgba(var(--color-text),0.07);display:flex;flex-direction:column;gap:3px;min-width:0;}
      ${sel} .ala-dbf-stat-label {font-size:1.1rem;text-transform:uppercase;letter-spacing:0.04em;color:rgb(var(--color-text-lighter));font-weight:600;}
      ${sel} .ala-dbf-stat-val {font-size:1.65rem;font-weight:700;font-variant-numeric:tabular-nums;}
      ${sel} .ala-dbf-stat-val.green {color:rgb(var(--color-green));}
      ${sel} .ala-dbf-stat-val.blue {color:rgb(var(--color-blue));}
      ${sel} .ala-dbf-toolbar {display:flex;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap;}
      ${sel} .ala-dbf-search {flex:1;min-width:180px;width:100%;padding:8px 12px;border-radius:6px;border:1px solid rgba(var(--color-text),0.14);background:rgb(var(--color-background));color:rgb(var(--color-text));font-size:1.25rem;outline:none;transition:border-color 0.15s;}
      ${sel} .ala-dbf-search:focus {border-color:rgb(var(--color-blue));}
      ${sel} .ala-dbf-section {margin-bottom:16px;border:1px solid rgba(var(--color-text),0.08);border-radius:8px;background:rgb(var(--color-background));overflow-x:hidden;}
      ${sel} .ala-dbf-section:last-child {margin-bottom:0;}
      ${sel} .ala-dbf-section-head {padding:10px 14px;background:rgba(var(--color-foreground),0.55);border-bottom:1px solid rgba(var(--color-text),0.08);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-weight:700;font-size:1.3rem;}
      ${sel} .ala-dbf-section-head.collapsible {cursor:pointer;user-select:none;}
      ${sel} .ala-dbf-section-head.collapsible:hover {background:rgba(var(--color-text),0.05);}
      ${sel} .ala-dbf-table-wrap {width:100%;overflow-x:hidden;}
      ${sel} table {width:100%;table-layout:fixed;border-collapse:collapse;font-size:1.25rem;}
      ${sel} thead th {background:rgb(var(--color-background));color:rgb(var(--color-text-lighter));font-size:1.1rem;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;padding:9px 12px;border-bottom:1px solid rgba(var(--color-text),0.12);text-align:left;}
      ${sel} tbody td {padding:10px 12px;border-bottom:1px solid rgba(var(--color-text),0.06);vertical-align:middle;overflow-wrap:anywhere;word-break:break-word;}
      ${sel} tbody tr:last-child td {border-bottom:none;}
      ${sel} tbody tr {transition:background 0.12s,opacity 0.12s;}
      ${sel} tbody tr:hover {background:rgba(var(--color-text),0.035);}
      ${sel} tbody tr.is-selected {background:rgba(var(--color-blue),0.055);}
      ${sel} tbody tr.is-unselected {opacity:0.72;}
      ${sel} input[type="checkbox"] {width:16px;height:16px;accent-color:rgb(var(--color-blue));cursor:pointer;vertical-align:middle;}
      ${sel} .ala-dbf-media-link {color:rgb(var(--color-text));text-decoration:none;font-weight:600;transition:color 0.12s;}
      ${sel} .ala-dbf-media-link:hover {color:rgb(var(--color-blue));text-decoration:underline;}
      ${sel} .ala-dbf-type-badge {display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;font-size:1rem;font-weight:700;letter-spacing:0.03em;background:rgba(var(--color-blue),0.15);color:rgb(var(--color-blue));vertical-align:middle;}
      ${sel} .ala-dbf-type-badge.manga {background:rgba(var(--color-green),0.15);color:rgb(var(--color-green));}
      ${sel} .ala-dbf-date-diff {display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;font-variant-numeric:tabular-nums;}
      ${sel} .ala-dbf-old-date {color:rgb(var(--color-text-lighter));}
      ${sel} .ala-dbf-arrow {color:rgb(var(--color-text-lighter));font-size:1.1rem;}
      ${sel} .ala-dbf-new-date {display:inline-block;padding:2px 7px;border-radius:4px;background:rgba(var(--color-green),0.15);color:rgb(var(--color-green));font-weight:700;}
      ${sel} .ala-dbf-new-date.assumed {background:rgba(235,168,52,0.16);color:rgb(235,168,52);}
      ${sel} .ala-dbf-source {margin-top:3px;font-size:1.1rem;color:rgb(var(--color-text-lighter));}
      ${sel} .ala-dbf-source.assumed {color:rgb(235,168,52);}
      ${sel} .ala-dbf-pill {display:inline-block;padding:2px 8px;border-radius:4px;font-size:1.1rem;font-weight:600;background:rgba(var(--color-text),0.1);color:rgb(var(--color-text));}
      ${sel} .ala-dbf-empty-note {padding:16px 14px;margin:0;color:rgb(var(--color-text-lighter));font-size:1.25rem;}
      ${sel} .ala-core-foot {padding:13px 22px;background:rgb(var(--color-background));border-top:1px solid rgba(var(--color-text),0.08);justify-content:space-between;gap:12px;flex-wrap:wrap;}
      ${sel} .ala-dbf-status {display:inline-flex;align-items:center;gap:8px;color:rgb(var(--color-text-lighter));font-size:1.2rem;min-width:0;}
      ${sel} .ala-dbf-dot {width:8px;height:8px;border-radius:50%;background:rgb(var(--color-text-lighter));flex-shrink:0;}
      ${sel} .ala-dbf-dot.active {background:rgb(var(--color-blue));animation:alaDbfPulse 1.1s infinite ease-in-out;}
      ${sel} .ala-dbf-dot.paused {background:rgb(235,168,52);}
      ${sel} .ala-dbf-dot.done {background:rgb(var(--color-green));}
      ${sel} .ala-dbf-actions {display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
      ${sel} .ala-dbf-actions[hidden] {display:none;}
      ${sel} button.ala-dbf-btn {padding:7px 14px;border:1px solid transparent;border-radius:6px;cursor:pointer;font-size:1.25rem;font-weight:600;background:rgb(var(--color-blue));color:#fff;transition:filter 0.14s,background 0.14s,opacity 0.14s;}
      ${sel} button.ala-dbf-btn:hover:not(:disabled) {filter:brightness(1.08);}
      ${sel} button.ala-dbf-btn.secondary {background:rgba(var(--color-text),0.1);color:rgb(var(--color-text));}
      ${sel} button.ala-dbf-btn.secondary:hover:not(:disabled) {background:rgba(var(--color-text),0.16);}
      ${sel} button.ala-dbf-btn.apply {background:rgb(var(--color-green));color:#fff;}
      ${sel} button.ala-dbf-btn.mini {padding:5px 10px;font-size:1.15rem;}
      ${sel} button:disabled {opacity:0.45;cursor:not-allowed;}
      @media (max-width:640px) {
        ${sel} {padding:10px;}
        ${sel} .ala-core-sheet {max-height:92vh;}
        ${sel} .ala-core-head {padding:12px 14px;}
        ${sel} .ala-core-body {padding:12px 14px;}
        ${sel} .ala-dbf-mode-grid {grid-template-columns:1fr;}
        ${sel} .ala-dbf-stats {grid-template-columns:repeat(2,minmax(0,1fr));}
        ${sel} .ala-dbf-search {font-size:16px;}
        ${sel} .ala-core-foot {padding:12px 14px;flex-direction:column;align-items:stretch;}
        ${sel} .ala-dbf-actions {display:flex;flex-direction:column;width:100%;}
        ${sel} .ala-dbf-actions[hidden] {display:none;}
        ${sel} .ala-core-foot button.ala-dbf-btn {width:100%;padding:10px 14px;text-align:center;}
        ${sel} table,${sel} tbody,${sel} tr,${sel} td {display:block;width:100%;}
        ${sel} thead {display:none;}
        ${sel} tbody tr {padding:10px 12px;border-bottom:1px solid rgba(var(--color-text),0.08);}
        ${sel} tbody tr:last-child {border-bottom:none;}
        ${sel} tbody td {padding:4px 0;border-bottom:none;}
        ${sel} tbody td.ala-dbf-check-cell {float:left;width:28px;padding-top:2px;}
        ${sel} tbody td.ala-dbf-title-cell {padding-left:28px;margin-bottom:4px;}
        ${sel} tbody td.ala-dbf-unresolved-title {margin-bottom:4px;}
        ${sel} tbody td[data-label] {display:flex;align-items:baseline;gap:8px;padding-left:28px;font-size:1.2rem;}
        ${sel} tbody td.ala-dbf-unresolved-meta[data-label] {padding-left:0;}
        ${sel} tbody td[data-label]::before {content:attr(data-label);flex-shrink:0;min-width:54px;font-size:1.1rem;font-weight:700;text-transform:uppercase;color:rgb(var(--color-text-lighter));}
      }`;

defineModule({
  id: "dateBackfill",
  key: "dateBackfillEnabled",
  section: "AniList Enhancements",
  title: "Missing Date Backfill",
  help: "Query your AniList activity logs to restore missing start and completion dates on anime and manga entries.",
  requiresReload: false,
  options: [
    {
      key: "dateBackfillScope",
      type: "select",
      def: "ANIME",
      options: [
        ["ANIME", "Anime only"],
        ["MANGA", "Manga only"],
        ["BOTH", "Anime & Manga"],
      ],
      title: "Media Scope",
      help: "Which list(s) to check for missing dates.",
    },
    {
      key: "dateBackfillOrder",
      type: "select",
      def: "ASC",
      options: [
        ["ASC", "Oldest first (best for older entries)"],
        ["DESC", "Newest first (best for recent entries)"],
      ],
      title: "Activity Scan Order",
      help: "Direction to read activity pages when searching for missing dates.",
    },
    {
      key: "dateBackfillPartial",
      type: "toggle",
      def: false,
      title: "Also fix incomplete dates",
      help: "Overwrite dates missing a year, month, or day (instead of only completely blank dates).",
    },
    {
      key: "dateBackfillDelayMs",
      type: "number",
      def: 250,
      min: 0,
      max: 5000,
      title: "Extra pacing delay (ms)",
      help: "Additional pause between paginated calls on top of the built-in AniList rate limiter.",
    },
  ],
  debug: {
    label: "Date Backfill",
    title: "Date Backfill Debug",
    help: "Log list scans, activity pagination, and entry updates.",
  },
  setup(ctx) {
    async function resolveUserId(signal?: AbortSignal): Promise<number | null> {
      if (ctx.session.userId) return ctx.session.userId;
      if (!ctx.session.hasAuth()) return null;
      const viewer = await ctx.api.viewer(false, { signal });
      return viewer?.id ?? null;
    }

    function openModal() {
      let activeScanAbort: AbortController | null = null;
      // Synchronous lock covering async resolveUserId() before scanState flips to "scanning".
      let scanStarting = false;
      let isApplying = false;

      const renderIdleScreenHtml = () => {
        const scopeSetting = ctx.get<string>("dateBackfillScope");
        const orderSetting = ctx.get<ScanOrder>("dateBackfillOrder");
        const partialSetting = ctx.get<boolean>("dateBackfillPartial");

        const scopeLabel =
          scopeSetting === "BOTH"
            ? "Anime & Manga"
            : scopeSetting === "MANGA"
              ? "Manga only"
              : "Anime only";
        const orderLabelSetting =
          orderSetting === "DESC" ? "Newest first" : "Oldest first";

        return `
          <div class="ala-dbf-config-bar">
            <span class="ala-dbf-config-chip">Scope: <strong>${scopeLabel}</strong></span>
            <span class="ala-dbf-config-chip">Order: <strong>${orderLabelSetting}</strong></span>
            <span class="ala-dbf-config-chip">Incomplete dates: <strong>${partialSetting ? "Include" : "Blank only"}</strong></span>
          </div>
          <div class="ala-dbf-mode-grid">
            <button type="button" class="ala-dbf-mode-card" data-act="scan-fast">
              <div class="ala-dbf-mode-card-head">
                <span class="ala-dbf-mode-card-title">Fast Scan</span>
                <span class="ala-dbf-mode-badge">Recommended</span>
              </div>
              <span class="ala-dbf-mode-desc">
                Queries activity history filtered directly to titles missing dates in batches of 10 (identical to Social → Recent Activity → Self).
              </span>
            </button>
            <button type="button" class="ala-dbf-mode-card" data-act="scan-full">
              <div class="ala-dbf-mode-card-head">
                <span class="ala-dbf-mode-card-title">Full Feed Scan</span>
              </div>
              <span class="ala-dbf-mode-desc">
                Walks your entire account activity feed chronologically from start to finish. Useful as a fallback if targeted queries miss anything.
              </span>
            </button>
          </div>
        `;
      };

      const modal = ctx.modal({
        id: "modal",
        title: "Missing Date Backfill",
        subtitle: "Recover missing start and completion dates from your AniList activity logs",
        maxWidth: "960px",
        style: buildDateBackfillModalCss,
        bodyHtml: renderIdleScreenHtml(),
        footerHtml: `
          <div class="ala-dbf-status">
            <span class="ala-dbf-dot" data-role="dot"></span>
            <span data-role="status">Ready to scan</span>
          </div>
          <div class="ala-dbf-actions" data-role="footer-actions" hidden>
            <button type="button" class="ala-dbf-btn secondary" data-act="primary-action">Pause</button>
            <button type="button" class="ala-dbf-btn apply" data-act="apply" disabled>Apply Selected (0)</button>
          </div>
        `,
      });
      modal.onCleanup(() => {
        activeScanAbort?.abort();
        activeScanAbort = null;
      });

      const overlay = modal.backdrop;
      const bodyEl = modal.body;
      const statusEl = modal.footer.querySelector('[data-role="status"]') as HTMLElement;
      const dotEl = modal.footer.querySelector('[data-role="dot"]') as HTMLElement;
      const footerActionsEl = modal.footer.querySelector('[data-role="footer-actions"]') as HTMLElement;

      const track = document.createElement("div");
      track.className = "ala-dbf-progress-track";
      track.innerHTML = '<div class="ala-dbf-progress-fill" data-role="progress"></div>';
      modal.sheet.insertBefore(track, bodyEl);
      const progressEl = track.querySelector('[data-role="progress"]') as HTMLElement;
      const primaryActionBtn = overlay.querySelector('[data-act="primary-action"]') as HTMLButtonElement;
      const applyBtn = overlay.querySelector('[data-act="apply"]') as HTMLButtonElement;

      let scanState: ScanState = "idle";
      let activeMode: ScanMode = "TARGETED";
      let pauseRequested = false;
      let resumeResolver: (() => void) | null = null;
      let wakeSleepFn: (() => void) | null = null;
      let filterQuery = "";
      let unresolvedCollapsed = false;

      let candidates = new Map<number, ListEntryCandidate>();
      let activitiesByMedia = new Map<number, ActivityRecord[]>();
      let seenActivityIds = new Set<number>();
      let ruledOutReasons = new Map<number, string>();
      let noEarlierLogsIds = new Set<number>();
      let selectionState = new Map<number, boolean>();
      let proposals: ProposedDateUpdate[] = [];
      let unresolved: UnresolvedCandidate[] = [];
      let appliedCount = 0;

      const modeLabel = (mode: ScanMode) =>
        mode === "TARGETED" ? "Fast Scan" : "Full Feed Scan";

      const setProgress = (
        pct: number | null,
        variant: "scanning" | "applying" | "idle" = "scanning",
      ) => {
        progressEl.classList.remove("indeterminate", "applying");
        if (variant === "applying") progressEl.classList.add("applying");

        if (variant === "idle") {
          progressEl.style.width = "0%";
        } else if (pct === null) {
          progressEl.style.width = "";
          progressEl.classList.add("indeterminate");
        } else {
          progressEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        }
      };

      const setStatusIndicator = (
        tone: "idle" | "active" | "paused" | "done",
        text: string,
      ) => {
        dotEl.className = `ala-dbf-dot ${tone === "idle" ? "" : tone}`.trim();
        statusEl.textContent = text;
      };

      // Sleeps for pacing between requests while allowing Pause to wake the timer without aborting the scan.
      const sleepInterruptible = async (ms: number, signal: AbortSignal): Promise<void> => {
        if (signal.aborted) {
          throw createAbortError(signal);
        }
        if (ms <= 0 || pauseRequested) {
          return;
        }
        const wakeAc = new AbortController();
        const { signal: combinedSignal, dispose } = composeAbortSignals(signal, wakeAc.signal);
        wakeSleepFn = () => {
          wakeAc.abort();
        };
        try {
          await sleep(ms, combinedSignal);
        } catch (err) {
          if (!signal.aborted && wakeAc.signal.aborted) {
            return;
          }
          throw err;
        } finally {
          wakeSleepFn = null;
          dispose();
        }
      };

      const waitIfPaused = (signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(createAbortError(signal));
            return;
          }
          if (!pauseRequested) {
            resolve();
            return;
          }
          setScanState("paused");
          setProgress(null, "idle");
          refreshSnapshotAndRender();
          setStatusIndicator(
            "paused",
            `Paused (${modeLabel(activeMode)}) — ${proposals.length} found, ${unresolved.length} not yet found.`,
          );

          const onAbort = () => {
            resumeResolver = null;
            reject(createAbortError(signal));
          };
          resumeResolver = () => {
            signal.removeEventListener("abort", onAbort);
            resumeResolver = null;
            pauseRequested = false;
            setScanState("scanning");
            resolve();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });

      const updateButtons = () => {
        const backBtn = bodyEl.querySelector<HTMLButtonElement>(
          '[data-act="back-idle"]',
        );
        const selectionBtns = bodyEl.querySelectorAll<HTMLButtonElement>(
          '[data-act="toggle-all"], [data-act="select-confirmed"]',
        );
        const checkboxes = bodyEl.querySelectorAll<HTMLInputElement>(
          'input[type="checkbox"][data-media-id]',
        );

        if (scanState === "idle") {
          footerActionsEl.hidden = true;
          return;
        }

        footerActionsEl.hidden = false;
        const selectedCount = proposals.filter((p) => p.selected).length;
        applyBtn.textContent = `Apply Selected (${selectedCount})`;

        if (scanState === "scanning") {
          primaryActionBtn.disabled = isApplying || pauseRequested;
          primaryActionBtn.textContent = pauseRequested ? "Pausing..." : "Pause";
          primaryActionBtn.className = "ala-dbf-btn secondary";
          applyBtn.disabled = true;
        } else if (scanState === "paused") {
          primaryActionBtn.disabled = isApplying;
          primaryActionBtn.textContent = "Resume Scan";
          primaryActionBtn.className = "ala-dbf-btn";
          applyBtn.disabled = isApplying || selectedCount === 0;
        } else {
          primaryActionBtn.disabled = isApplying;
          primaryActionBtn.textContent =
            activeMode === "TARGETED" ? "Full Feed Scan" : "Fast Scan";
          primaryActionBtn.className = "ala-dbf-btn";
          applyBtn.disabled = isApplying || selectedCount === 0;
        }

        if (backBtn) {
          backBtn.disabled = isApplying || scanState === "scanning";
        }
        for (const btn of selectionBtns) btn.disabled = isApplying;
        for (const cb of checkboxes) cb.disabled = isApplying;
      };

      const setScanState = (next: ScanState) => {
        scanState = next;
        updateButtons();
      };

      const resetToIdleScreen = () => {
        if (isApplying) return;
        activeScanAbort?.abort();
        activeScanAbort = null;
        scanStarting = false;
        pauseRequested = false;
        resumeResolver = null;
        wakeSleepFn = null;
        candidates.clear();
        activitiesByMedia.clear();
        seenActivityIds.clear();
        ruledOutReasons.clear();
        noEarlierLogsIds.clear();
        selectionState.clear();
        proposals = [];
        unresolved = [];
        appliedCount = 0;
        filterQuery = "";
        unresolvedCollapsed = false;

        setScanState("idle");
        setProgress(0, "idle");
        setStatusIndicator("idle", "Ready to scan");
        bodyEl.innerHTML = renderIdleScreenHtml();
      };

      const ensureResultsScaffold = (): HTMLElement => {
        let resultsContainer = bodyEl.querySelector(
          '[data-role="results"]',
        ) as HTMLElement | null;

        if (!resultsContainer) {
          bodyEl.innerHTML = `
            <div class="ala-dbf-toolbar">
              <button
                type="button"
                class="ala-dbf-btn secondary mini"
                data-act="back-idle"
                ${isApplying || scanState === "scanning" ? "disabled" : ""}
                title="Return to scan mode selection"
              >← Modes</button>
              <input
                type="search"
                class="ala-dbf-search"
                data-role="filter"
                placeholder="Filter entries by title..."
                value="${esc(filterQuery)}"
              />
            </div>
            <div data-role="results"></div>
          `;
          resultsContainer = bodyEl.querySelector(
            '[data-role="results"]',
          ) as HTMLElement;
        } else {
          const backBtn = bodyEl.querySelector(
            '[data-act="back-idle"]',
          ) as HTMLButtonElement | null;
          if (backBtn) backBtn.disabled = isApplying || scanState === "scanning";
        }
        return resultsContainer;
      };

      const refreshSnapshotAndRender = () => {
        const fillPartial = ctx.get<boolean>("dateBackfillPartial");
        const snap = buildScanSnapshot(
          candidates,
          activitiesByMedia,
          ruledOutReasons,
          noEarlierLogsIds,
          scanState === "done",
          fillPartial,
          selectionState,
        );
        proposals = snap.proposals;
        unresolved = snap.unresolved;
        renderResults();
        updateButtons();
      };

      modal.listen(overlay, "click", (ev) => {
        const target = (ev.target as HTMLElement).closest(
          "[data-act]",
        ) as HTMLElement | null;
        if (!target) return;
        const act = target.dataset.act;
        if (act === "scan-fast") {
          void runScan("TARGETED");
        } else if (act === "scan-full") {
          void runScan("FEED");
        } else if (act === "back-idle") {
          if (!isApplying && scanState !== "scanning" && !scanStarting) {
            resetToIdleScreen();
          }
        } else if (act === "primary-action") {
          if (isApplying) return;
          if (scanState === "scanning" && !pauseRequested) {
            pauseRequested = true;
            updateButtons();
            wakeSleepFn?.();
          } else if (scanState === "paused" && resumeResolver) {
            resumeResolver();
          } else if (scanState === "done") {
            const nextMode: ScanMode =
              activeMode === "TARGETED" ? "FEED" : "TARGETED";
            void runScan(nextMode);
          }
        } else if (act === "apply") {
          void runApply();
        } else if (act === "toggle-all") {
          if (isApplying) return;
          const allSelected =
            proposals.length > 0 && proposals.every((p) => p.selected);
          const nextVal = !allSelected;
          for (const p of proposals) {
            p.selected = nextVal;
            selectionState.set(p.entry.mediaId, nextVal);
          }
          renderResults();
          updateButtons();
        } else if (act === "select-confirmed") {
          if (isApplying) return;
          for (const p of proposals) {
            const nextVal = !isAssumedProposal(p);
            p.selected = nextVal;
            selectionState.set(p.entry.mediaId, nextVal);
          }
          renderResults();
          updateButtons();
        } else if (act === "toggle-unresolved") {
          unresolvedCollapsed = !unresolvedCollapsed;
          renderResults();
        }
      });

      modal.listen(overlay, "input", (ev) => {
        const input = ev.target as HTMLInputElement;
        if (input.dataset.role === "filter") {
          filterQuery = input.value;
          renderResults();
        }
      });

      modal.listen(overlay, "change", (ev) => {
        if (isApplying) return;
        const input = ev.target as HTMLInputElement;
        if (input.type === "checkbox" && input.dataset.mediaId !== undefined) {
          const mediaId = Number(input.dataset.mediaId);
          selectionState.set(mediaId, input.checked);
          const found = proposals.find((p) => p.entry.mediaId === mediaId);
          if (found) {
            found.selected = input.checked;
            const row = input.closest("tr");
            if (row) {
              row.classList.toggle("is-selected", input.checked);
              row.classList.toggle("is-unselected", !input.checked);
            }
            updateButtons();
          }
        }
      });

      const formatRateLimitHint = () => {
        const resumeAt = ctx.api.resumeAt();
        if (resumeAt <= Date.now()) return "";
        const secs = Math.max(1, Math.ceil((resumeAt - Date.now()) / 1000));
        return ` (rate-limit pause: ${secs}s)`;
      };

      async function runScan(mode: ScanMode) {
        if (
          isApplying ||
          scanStarting ||
          scanState === "scanning" ||
          modal.signal.aborted
        ) {
          return;
        }

        scanStarting = true;
        const modeButtons = Array.from(
          bodyEl.querySelectorAll<HTMLButtonElement>(
            '[data-act="scan-fast"], [data-act="scan-full"]',
          ),
        );
        const backBtn = bodyEl.querySelector<HTMLButtonElement>(
          '[data-act="back-idle"]',
        );
        for (const btn of modeButtons) btn.disabled = true;
        if (backBtn) backBtn.disabled = true;
        primaryActionBtn.disabled = true;

        activeScanAbort?.abort();
        const scanAbort = new AbortController();
        activeScanAbort = scanAbort;
        const signal = scanAbort.signal;

        const restorePreScanButtons = () => {
          for (const btn of modeButtons) btn.disabled = false;
          if (backBtn) backBtn.disabled = scanState === "scanning";
          updateButtons();
        };

        let userId: number | null = null;
        try {
          userId = await resolveUserId(modal.signal);
        } catch (err) {
          scanStarting = false;
          if (signal.aborted || modal.signal.aborted || isAbortError(err)) {
            return;
          }
          ctx.log.error("Failed to resolve AniList user:", err);
          if (activeScanAbort === scanAbort) activeScanAbort = null;
          restorePreScanButtons();
          ctx.toast.error("Date backfill scan failed.");
          return;
        }

        scanStarting = false;
        if (signal.aborted || modal.signal.aborted) {
          if (!modal.signal.aborted) {
            if (activeScanAbort === scanAbort) activeScanAbort = null;
            restorePreScanButtons();
          }
          return;
        }
        if (!userId) {
          if (activeScanAbort === scanAbort) activeScanAbort = null;
          restorePreScanButtons();
          ctx.toast.error("Please log in to AniList first.");
          return;
        }

        activeMode = mode;
        pauseRequested = false;
        resumeResolver = null;
        filterQuery = "";
        unresolvedCollapsed = false;
        candidates = new Map<number, ListEntryCandidate>();
        activitiesByMedia = new Map<number, ActivityRecord[]>();
        seenActivityIds = new Set<number>();
        ruledOutReasons = new Map<number, string>();
        noEarlierLogsIds = new Set<number>();
        selectionState = new Map<number, boolean>();
        proposals = [];
        unresolved = [];
        appliedCount = 0;

        setScanState("scanning");
        setProgress(null, "scanning");
        bodyEl.innerHTML = `<p class="ala-dbf-empty-note">Fetching your list entries...</p>`;

        const scope = ctx.get<string>("dateBackfillScope");
        const order = ctx.get<ScanOrder>("dateBackfillOrder");
        const fillPartial = ctx.get<boolean>("dateBackfillPartial");
        const delayMs = ctx.get<number>("dateBackfillDelayMs");

        const mediaTypes: Array<"ANIME" | "MANGA"> =
          scope === "BOTH" ? ["ANIME", "MANGA"] : [scope as "ANIME" | "MANGA"];
        const sortDir = order === "DESC" ? "ID_DESC" : "ID";

        try {
          for (const type of mediaTypes) {
            setStatusIndicator(
              "active",
              `Loading ${type.toLowerCase()} list...${formatRateLimitHint()}`,
            );
            const listRes: MediaListResult = await ctx.api.getMediaList(
              userId,
              type,
              { signal },
            );
            if (signal.aborted) return;

            for (const raw of listRes.allEntries) {
              // Planning entries have not been started or completed yet.
              if (raw.status === "PLANNING") continue;
              const cand: ListEntryCandidate = {
                entryId: raw.id,
                mediaId: raw.mediaId,
                mediaType: type,
                title:
                  raw.media?.title?.userPreferred ||
                  raw.media?.title?.romaji ||
                  raw.media?.title?.english ||
                  `Media #${raw.mediaId}`,
                status: raw.status,
                repeat: raw.repeat ?? 0,
                startedAt: normalizeFuzzyDate(raw.startedAt),
                completedAt: normalizeFuzzyDate(raw.completedAt),
              };

              if (
                entryNeedsStart(cand, fillPartial) ||
                entryNeedsFinish(cand, fillPartial)
              ) {
                candidates.set(cand.mediaId, cand);
              }
            }
          }

          if (candidates.size === 0) {
            setScanState("done");
            setProgress(100, "idle");
            setStatusIndicator(
              "done",
              "Done — no entries with missing dates found.",
            );
            bodyEl.innerHTML = `<p class="ala-dbf-empty-note">All checked list entries already have dates set!</p>`;
            return;
          }

          ctx.log.debug(
            "Candidates missing dates:",
            candidates.size,
            "mode:",
            mode,
            "order:",
            sortDir,
          );
          refreshSnapshotAndRender();

          const resolvedIds = new Set<number>();
          const foundStart = new Set<number>();
          const foundFinish = new Set<number>();
          const confirmedFirstEp = new Set<number>();
          const activityTypes = mediaTypes.map((t) => `${t}_LIST`);

          const ingestActivities = (
            activities: Array<{
              id?: number;
              status?: string;
              progress?: string | null;
              createdAt?: number;
              media?: { id: number };
            }>,
            effectiveOrder: ScanOrder,
          ) => {
            for (const act of activities) {
              if (!act.media || !act.id || !act.status || !act.createdAt) {
                continue;
              }
              if (seenActivityIds.has(act.id)) continue;
              seenActivityIds.add(act.id);

              const mid = act.media.id;
              const cand = candidates.get(mid);
              if (!cand || resolvedIds.has(mid)) continue;

              const st = act.status.trim().toLowerCase();

              if (effectiveOrder === "ASC") {
                // Once ASC timestamps pass completedAt, no earlier activity can exist for this entry.
                if (
                  !isDateEmpty(cand.completedAt) &&
                  compareFuzzyDatesCompatible(
                    fuzzyDateFromTimestamp(act.createdAt),
                    cand.completedAt,
                  ) > 0
                ) {
                  resolvedIds.add(mid);
                  noEarlierLogsIds.add(mid);
                  if (!foundStart.has(mid) && !foundFinish.has(mid)) {
                    ruledOutReasons.set(
                      mid,
                      "Passed completion date without earlier log",
                    );
                  }
                  continue;
                }

                // Hitting rewatch/reread before any initial progress/completion log means original logs are absent.
                if (
                  (st === "rewatched episode" || st === "reread chapter") &&
                  !foundStart.has(mid) &&
                  !foundFinish.has(mid)
                ) {
                  resolvedIds.add(mid);
                  noEarlierLogsIds.add(mid);
                  ruledOutReasons.set(mid, "Only rewatch/reread logs exist");
                  continue;
                }
              }

              const list = activitiesByMedia.get(mid) ?? [];
              list.push({
                id: act.id,
                status: act.status,
                progress: act.progress ?? null,
                createdAt: act.createdAt,
                mediaId: mid,
              });
              activitiesByMedia.set(mid, list);

              if (st === "watched episode" || st === "read chapter") {
                foundStart.add(mid);
                if (isFirstProgress(act.progress ?? null)) {
                  confirmedFirstEp.add(mid);
                }
              } else if (st === "completed") {
                foundStart.add(mid);
                foundFinish.add(mid);
              }

              if (effectiveOrder === "ASC") {
                const startDone =
                  !entryNeedsStart(cand, fillPartial) || foundStart.has(mid);
                const finishDone =
                  !entryNeedsFinish(cand, fillPartial) || foundFinish.has(mid);
                if (startDone && finishDone) {
                  resolvedIds.add(mid);
                }
              } else {
                // DESC scans see newest logs first, so require ep/ch 1 for start and repeat === 0 for finish
                // to avoid mistaking a mid-series or rewatch log for the initial date.
                const startDone =
                  !entryNeedsStart(cand, fillPartial) ||
                  confirmedFirstEp.has(mid);
                const finishDone =
                  !entryNeedsFinish(cand, fillPartial) ||
                  (foundFinish.has(mid) && cand.repeat === 0);
                if (startDone && finishDone) {
                  resolvedIds.add(mid);
                }
              }
            }
          };

          if (mode === "TARGETED") {
            const batches = chunkIds(
              Array.from(candidates.keys()),
              TARGETED_BATCH_SIZE,
            );

            for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
              if (signal.aborted) return;

              let activeIds = batches[bIdx].filter(
                (id) => candidates.has(id) && !resolvedIds.has(id),
              );
              let page = 1;
              let hasNextPage = true;

              while (
                activeIds.length > 0 &&
                hasNextPage &&
                !signal.aborted
              ) {
                if (pauseRequested) {
                  await waitIfPaused(signal);
                  activeIds = activeIds.filter(
                    (id) => candidates.has(id) && !resolvedIds.has(id),
                  );
                  if (activeIds.length === 0) break;
                }

                // When narrowed to 1 non-repeat entry that only still needs its finish date,
                // flip to DESC page 1 to grab the completion log directly without paging all episodes.
                const singleCand =
                  activeIds.length === 1 ? candidates.get(activeIds[0]) : null;
                const useFinishShortcut =
                  order === "ASC" &&
                  page > 1 &&
                  singleCand != null &&
                  singleCand.repeat === 0 &&
                  (!entryNeedsStart(singleCand, fillPartial) ||
                    foundStart.has(singleCand.mediaId)) &&
                  entryNeedsFinish(singleCand, fillPartial) &&
                  !foundFinish.has(singleCand.mediaId);

                const querySort: ScanOrder = useFinishShortcut ? "DESC" : order;
                const queryPage = useFinishShortcut ? 1 : page;

                setProgress(
                  Math.round((bIdx / batches.length) * 100),
                  "scanning",
                );
                setStatusIndicator(
                  "active",
                  `Fast Scan batch ${bIdx + 1}/${batches.length} (page ${queryPage}) — ${proposals.length} found, ${candidates.size - resolvedIds.size} searching...${formatRateLimitHint()}`,
                );

                const pageData = await ctx.api.query<{
                  Page: {
                    pageInfo: { hasNextPage: boolean; lastPage: number };
                    activities: Array<{
                      id?: number;
                      status?: string;
                      progress?: string | null;
                      createdAt?: number;
                      media?: { id: number };
                    }>;
                  };
                }>(
                  ACTIVITY_PAGE_QUERY,
                  {
                    userId,
                    page: queryPage,
                    types: activityTypes,
                    mediaIds: activeIds,
                    sort: [querySort === "DESC" ? "ID_DESC" : "ID"],
                  },
                  { signal },
                );

                if (signal.aborted) return;

                ingestActivities(pageData.Page.activities, querySort);
                refreshSnapshotAndRender();

                if (useFinishShortcut) {
                  break;
                }

                const nextActiveIds = activeIds.filter(
                  (id) => candidates.has(id) && !resolvedIds.has(id),
                );
                hasNextPage = pageData.Page.pageInfo.hasNextPage;

                if (nextActiveIds.length === 0 || !hasNextPage) {
                  break;
                }

                // Reset to page 1 whenever mediaIds shrinks because filtered pagination offsets shift.
                if (nextActiveIds.length < activeIds.length) {
                  activeIds = nextActiveIds;
                  page = 1;
                } else {
                  page += 1;
                }

                if (pauseRequested) {
                  await waitIfPaused(signal);
                } else {
                  await sleepInterruptible(delayMs, signal);
                  if (pauseRequested) {
                    await waitIfPaused(signal);
                  }
                }
              }
            }
          } else {
            let page = 1;
            let hasNextPage = true;

            while (hasNextPage && !signal.aborted) {
              if (pauseRequested) {
                await waitIfPaused(signal);
              }
              if (candidates.size === 0) break;

              const orderLabel = order === "DESC" ? "newest" : "oldest";
              setProgress(null, "scanning");
              setStatusIndicator(
                "active",
                `Full Feed Scan (${orderLabel} page ${page}) — ${proposals.length} found, ${candidates.size - resolvedIds.size} searching...${formatRateLimitHint()}`,
              );

              const pageData = await ctx.api.query<{
                Page: {
                  pageInfo: { hasNextPage: boolean; lastPage: number };
                  activities: Array<{
                    id?: number;
                    status?: string;
                    progress?: string | null;
                    createdAt?: number;
                    media?: { id: number };
                  }>;
                };
              }>(
                ACTIVITY_PAGE_QUERY,
                {
                  userId,
                  page,
                  types: activityTypes,
                  sort: [sortDir],
                },
                { signal },
              );

              if (signal.aborted) return;

              ingestActivities(pageData.Page.activities, order);
              refreshSnapshotAndRender();

              if (resolvedIds.size >= candidates.size) {
                ctx.log.debug(
                  "All candidates resolved; stopping early at page",
                  page,
                );
                break;
              }

              hasNextPage = pageData.Page.pageInfo.hasNextPage;
              page += 1;

              if (pauseRequested) {
                await waitIfPaused(signal);
              } else if (hasNextPage) {
                await sleepInterruptible(delayMs, signal);
                if (pauseRequested) {
                  await waitIfPaused(signal);
                }
              }
            }
          }

          if (signal.aborted) return;

          setScanState("done");
          setProgress(100, "idle");
          refreshSnapshotAndRender();
          setStatusIndicator(
            "done",
            `${modeLabel(mode)} complete: ${proposals.length} found, ${unresolved.length} without matching logs.`,
          );
        } catch (err) {
          if (
            signal.aborted ||
            modal.signal.aborted ||
            isAbortError(err)
          ) {
            return;
          }
          ctx.log.error("Scan failed:", err);
          setScanState("done");
          setProgress(0, "idle");
          setStatusIndicator(
            "idle",
            `Error: ${(err as Error)?.message ?? String(err)}`,
          );
          ctx.toast.error("Date backfill scan failed.");
        }
      }

      function renderResults() {
        const resultsEl = ensureResultsScaffold();
        const prevScroll = bodyEl.scrollTop;

        const isSearching = scanState === "scanning" || scanState === "paused";
        const query = filterQuery.trim().toLowerCase();

        const filteredProposals = query
          ? proposals.filter((p) =>
              p.entry.title.toLowerCase().includes(query),
            )
          : proposals;

        const filteredUnresolved = query
          ? unresolved.filter((u) =>
              u.entry.title.toLowerCase().includes(query),
            )
          : unresolved;

        const hasAssumed = proposals.some((p) => isAssumedProposal(p));
        const selectedCount = proposals.filter((p) => p.selected).length;

        const statsHtml = `
          <div class="ala-dbf-stats">
            <div class="ala-dbf-stat-card">
              <span class="ala-dbf-stat-label">Found Entries</span>
              <span class="ala-dbf-stat-val green">${proposals.length} <span style="font-size:1.15rem;font-weight:500;color:rgb(var(--color-text-lighter));">(${selectedCount} selected)</span></span>
            </div>
            <div class="ala-dbf-stat-card">
              <span class="ala-dbf-stat-label">${isSearching ? "Not Yet Found" : "Not Found"}</span>
              <span class="ala-dbf-stat-val">${unresolved.length}</span>
            </div>
            <div class="ala-dbf-stat-card">
              <span class="ala-dbf-stat-label">Applied</span>
              <span class="ala-dbf-stat-val blue">${appliedCount}</span>
            </div>
            <div class="ala-dbf-stat-card">
              <span class="ala-dbf-stat-label">Scan Mode</span>
              <span class="ala-dbf-stat-val" style="font-size:1.35rem;">${modeLabel(activeMode)}</span>
            </div>
          </div>
        `;

        let foundSectionHtml = "";
        if (filteredProposals.length > 0) {
          const allSelected = proposals.every((p) => p.selected);
          const confirmedOnlyBtn = hasAssumed
            ? `<button type="button" class="ala-dbf-btn secondary mini" data-act="select-confirmed" title="Select only entries backed by activity logs" ${isApplying ? "disabled" : ""}>Confirmed Only</button>`
            : "";

          const rows = filteredProposals
            .map((p) => {
              const assumed = isAssumedProposal(p);
              const mediaUrl = `/${p.entry.mediaType.toLowerCase()}/${p.entry.mediaId}`;
              const typeClass =
                p.entry.mediaType === "MANGA"
                  ? "ala-dbf-type-badge manga"
                  : "ala-dbf-type-badge";

              const startCell = p.newStartedAt
                ? `<div>
                    <div class="ala-dbf-date-diff">
                      <span class="ala-dbf-old-date">${formatFuzzyDate(p.entry.startedAt)}</span>
                      <span class="ala-dbf-arrow">→</span>
                      <span class="ala-dbf-new-date ${assumed ? "assumed" : ""}">${formatFuzzyDate(p.newStartedAt)}</span>
                    </div>
                    <div class="ala-dbf-source ${assumed ? "assumed" : ""}">${esc(p.startSource ?? "")}</div>
                  </div>`
                : `<span class="ala-dbf-old-date">${formatFuzzyDate(p.entry.startedAt)}</span>`;

              const finishCell = p.newCompletedAt
                ? `<div class="ala-dbf-date-diff">
                    <span class="ala-dbf-old-date">${formatFuzzyDate(p.entry.completedAt)}</span>
                    <span class="ala-dbf-arrow">→</span>
                    <span class="ala-dbf-new-date">${formatFuzzyDate(p.newCompletedAt)}</span>
                  </div>`
                : `<span class="ala-dbf-old-date">${formatFuzzyDate(p.entry.completedAt)}</span>`;

              return `
                <tr class="${p.selected ? "is-selected" : "is-unselected"}">
                  <td class="ala-dbf-check-cell"><input type="checkbox" data-media-id="${p.entry.mediaId}" ${p.selected ? "checked" : ""} ${isApplying ? "disabled" : ""} /></td>
                  <td class="ala-dbf-title-cell">
                    <a class="ala-dbf-media-link" href="${mediaUrl}" target="_blank" rel="noopener noreferrer">${esc(p.entry.title)}</a>
                    <span class="${typeClass}">${p.entry.mediaType}</span>
                  </td>
                  <td data-label="Start">${startCell}</td>
                  <td data-label="Finish">${finishCell}</td>
                </tr>
              `;
            })
            .join("");

          foundSectionHtml = `
            <div class="ala-dbf-section">
              <div class="ala-dbf-section-head">
                <span>Found Entries (${filteredProposals.length}${query ? ` of ${proposals.length}` : ""})</span>
                <div class="ala-dbf-actions">
                  ${confirmedOnlyBtn}
                  <button type="button" class="ala-dbf-btn secondary mini" data-act="toggle-all" ${isApplying ? "disabled" : ""}>
                    ${allSelected ? "Unselect All" : "Select All"}
                  </button>
                </div>
              </div>
              <div class="ala-dbf-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th style="width:38px;"></th>
                      <th>Title</th>
                      <th style="width:225px;">Start Date</th>
                      <th style="width:185px;">Finish Date</th>
                    </tr>
                  </thead>
                  <tbody>${rows}</tbody>
                </table>
              </div>
            </div>
          `;
        } else {
          foundSectionHtml = `
            <div class="ala-dbf-section">
              <div class="ala-dbf-section-head">
                <span>Found Entries (0)</span>
              </div>
              <p class="ala-dbf-empty-note">${
                query
                  ? "No found entries match your title filter."
                  : isSearching
                    ? "No dates matched yet — still scanning activity pages..."
                    : "No matching activity history was found for the remaining entries."
              }</p>
            </div>
          `;
        }

        let unresolvedSectionHtml = "";
        if (filteredUnresolved.length > 0) {
          const unresolvedHeading = isSearching
            ? `Not Yet Found (${filteredUnresolved.length}${query ? ` of ${unresolved.length}` : ""})`
            : `No Matching Activity Found (${filteredUnresolved.length}${query ? ` of ${unresolved.length}` : ""})`;

          const uRows = filteredUnresolved
            .map((u) => {
              const mediaUrl = `/${u.entry.mediaType.toLowerCase()}/${u.entry.mediaId}`;
              const typeClass =
                u.entry.mediaType === "MANGA"
                  ? "ala-dbf-type-badge manga"
                  : "ala-dbf-type-badge";
              const statusNote = u.ruledOutReason
                ? esc(u.ruledOutReason)
                : isSearching
                  ? "Still scanning..."
                  : "No matching activity in history";

              return `
                <tr>
                  <td class="ala-dbf-unresolved-title">
                    <a class="ala-dbf-media-link" href="${mediaUrl}" target="_blank" rel="noopener noreferrer">${esc(u.entry.title)}</a>
                    <span class="${typeClass}">${u.entry.mediaType}</span>
                  </td>
                  <td class="ala-dbf-unresolved-meta" data-label="Status"><span class="ala-dbf-pill">${esc(u.entry.status)}</span></td>
                  <td class="ala-dbf-unresolved-meta" data-label="Missing">${esc(u.missingLabel)}</td>
                  <td class="ala-dbf-unresolved-meta" data-label="Scan" style="color:rgb(var(--color-text-lighter));font-size:1.15rem;">${statusNote}</td>
                </tr>
              `;
            })
            .join("");

          const tableBody = unresolvedCollapsed
            ? ""
            : `<div class="ala-dbf-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Title</th>
                      <th style="width:120px;">List Status</th>
                      <th style="width:120px;">Missing</th>
                      <th style="width:210px;">Scan Status</th>
                    </tr>
                  </thead>
                  <tbody>${uRows}</tbody>
                </table>
              </div>`;

          unresolvedSectionHtml = `
            <div class="ala-dbf-section">
              <div class="ala-dbf-section-head collapsible" data-act="toggle-unresolved">
                <span>${unresolvedHeading}</span>
                <span style="font-size:1.15rem;font-weight:600;color:rgb(var(--color-text-lighter));">
                  ${unresolvedCollapsed ? "▸ Show" : "▾ Hide"}
                </span>
              </div>
              ${tableBody}
            </div>
          `;
        }

        resultsEl.innerHTML = statsHtml + foundSectionHtml + unresolvedSectionHtml;
        bodyEl.scrollTop = prevScroll;
      }

      async function runApply() {
        if (isApplying || modal.signal.aborted) return;
        const chosen = proposals.filter((p) => p.selected);
        if (chosen.length === 0) return;

        isApplying = true;
        const previousState = scanState;
        updateButtons();

        const delayMs = ctx.get<number>("dateBackfillDelayMs");
        const signal = modal.signal;

        let saved = 0;
        try {
          for (const item of chosen) {
            if (signal.aborted) return;
            setProgress(
              Math.round((saved / chosen.length) * 100),
              "applying",
            );
            setStatusIndicator(
              "active",
              `Updating ${saved + 1}/${chosen.length}: ${item.entry.title}...${formatRateLimitHint()}`,
            );

            const vars: Record<string, unknown> = { id: item.entry.entryId };
            if (item.newStartedAt) vars.startedAt = item.newStartedAt;
            if (item.newCompletedAt) vars.completedAt = item.newCompletedAt;

            await ctx.api.query(SAVE_ENTRY_MUTATION, vars, { signal });
            if (signal.aborted) return;

            candidates.delete(item.entry.mediaId);
            activitiesByMedia.delete(item.entry.mediaId);
            noEarlierLogsIds.delete(item.entry.mediaId);
            selectionState.delete(item.entry.mediaId);
            saved += 1;
            appliedCount += 1;

            if (saved < chosen.length) {
              await sleepInterruptible(delayMs, signal);
              if (signal.aborted) return;
            }
          }

          if (signal.aborted) return;
          setProgress(100, "applying");
          refreshSnapshotAndRender();
          if (previousState === "paused") {
            setStatusIndicator(
              "paused",
              `Applied ${saved} updates (scan still paused — click Resume Scan to continue).`,
            );
          } else {
            setStatusIndicator("done", `Done! Updated ${saved} entries.`);
          }
          ctx.toast.success(`Updated dates on ${saved} AniList entries.`);
        } catch (err) {
          if (signal.aborted || isAbortError(err)) return;
          ctx.log.error("Update failed:", err);
          setProgress(0, "idle");
          refreshSnapshotAndRender();
          setStatusIndicator(
            "idle",
            `Stopped after ${saved}/${chosen.length}: ${(err as Error)?.message ?? String(err)}`,
          );
          ctx.toast.error("Failed while saving updates.");
        } finally {
          isApplying = false;
          if (!signal.aborted) {
            setScanState(previousState);
          }
        }
      }
    }

    ctx.menuCommand("Backfill Missing Media Dates", () => openModal());
  },
});