import type {
  CatalogCharacterSchema,
  CatalogHandle,
  CatalogMediaAnimeSchema,
  CatalogMediaMangaSchema,
  CatalogStaffSchema
} from '../../types';

/** Subset of catalog media fields required for fuzzy title matching and variable filter checks. */
export type FuzzyMediaItem = Pick<
  CatalogMediaAnimeSchema & CatalogMediaMangaSchema,
  | 'id'
  | 'title'
  | 'synonyms'
  | 'genres'
  | 'tags'
  | 'format'
  | 'status'
  | 'countryOfOrigin'
  | 'source'
  | 'externalLinks'
  | 'popularity'
  | 'isAdult'
  | 'season'
  | 'seasonYear'
  | 'startDate'
>;

/** Subset of catalog character/staff fields required for fuzzy name matching and ranking. */
export type FuzzyPersonItem = Pick<
  CatalogCharacterSchema & CatalogStaffSchema,
  'id' | 'name' | 'favourites'
>;

/** Pre-normalized representation of a single searchable title or name string. */
export interface PreparedSearchString {
  norm: string;
  tokens: string[];
  compact: string;
  acronyms?: string[];
  boundaries?: Uint8Array;
  isCjk?: boolean;
}

/** Compiled candidate record cached inside `createLazyCatalogIndex` across searches. */
export interface SearchCandidateRecord<TRaw = any> {
  id: number;
  raw: TRaw;
  strings: PreparedSearchString[];
  weight: number;
}

/** Scored search result returned by `rankCandidates` and index providers. */
export interface RankedHit<TRaw = any> {
  id: number;
  textScore: number;
  score: number;
  raw: TRaw;
}

const DELIM_RE = /['’".,:;!?/\\()[\]{}<>|~_*+×–—・…\-\s]+/g;
const DELIM_CHAR_RE = /['’".,:;!?/\\()[\]{}<>|~_*+×–—・…\-\s]/;
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

// Boundary DP weights: consecutive runs and boundary starts outweigh cross-word gap
// jumps so scattered single-letter hits cannot outscore contiguous prefixes or acronyms.
const SCORE_MATCH = 16;
const BONUS_BOUNDARY = 8;
const BONUS_CONSECUTIVE = 5;
const FIRST_CHAR_MULTIPLIER = 2;
const PENALTY_GAP_JUMP = 13;
const PENALTY_STOPWORD_JUMP = 15;

// Module-level reusable DP scratch buffers eliminate per-candidate typed-array
// allocations during synchronous catalog scans (safe only for single-threaded sync calls).
let scratchPrevRun1 = new Int32Array(256);
let scratchPrevRun2Plus = new Int32Array(256);
let scratchCurrRun1 = new Int32Array(256);
let scratchCurrRun2Plus = new Int32Array(256);
let scratchWordIds = new Uint16Array(256);
let scratchWordLens = new Uint16Array(256);
let scratchWordMaxValidPrev = new Int32Array(256);

let dlPrevPrev = new Int32Array(64);
let dlPrev = new Int32Array(64);
let dlCurr = new Int32Array(64);

function ensureDpCapacity(n: number): void {
  if (n <= scratchPrevRun1.length) return;
  let cap = scratchPrevRun1.length;
  while (cap < n) cap *= 2;
  scratchPrevRun1 = new Int32Array(cap);
  scratchPrevRun2Plus = new Int32Array(cap);
  scratchCurrRun1 = new Int32Array(cap);
  scratchCurrRun2Plus = new Int32Array(cap);
  scratchWordIds = new Uint16Array(cap);
  scratchWordLens = new Uint16Array(cap);
  scratchWordMaxValidPrev = new Int32Array(cap);
}

function ensureDlCapacity(n: number): void {
  if (n <= dlPrev.length) return;
  let cap = dlPrev.length;
  while (cap < n) cap *= 2;
  dlPrevPrev = new Int32Array(cap);
  dlPrev = new Int32Array(cap);
  dlCurr = new Int32Array(cap);
}

/**
 * Normalizes accents (NFKD), case, and title punctuation into space-separated search tokens.
 * @param raw Arbitrary input value.
 * @returns Normalized lowercase string, or `''` for non-strings.
 */
export function normalizeSearchText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(DELIM_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeNorm(norm: string): string[] {
  return norm ? norm.split(' ').filter(Boolean) : [];
}

// Generates standard word-initial, letter-only, camelCase/digit-split, and subtitle
// acronyms (e.g. `sg`, `fmab`, `ubw`, `rezero`) for compact acronym matching.
function extractAcronyms(stripped: string, normTokens: readonly string[]): string[] {
  const out = new Set<string>();

  if (normTokens.length >= 2) {
    const standard = normTokens.map((t) => t[0]).join('');
    if (standard.length >= 2) out.add(standard);

    const lettersOnly = normTokens
      .filter((t) => t.charCodeAt(0) >= 97 && t.charCodeAt(0) <= 122)
      .map((t) => t[0])
      .join('');
    if (lettersOnly.length >= 2) out.add(lettersOnly);
  }

  const camelTokens = tokenizeNorm(
    normalizeSearchText(
      stripped
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([A-Za-z])(\d)/g, '$1 $2')
        .replace(/(\d)([A-Za-z])/g, '$1 $2')
    )
  );
  if (camelTokens.length >= 2) {
    const camelAcr = camelTokens.map((t) => t[0]).join('');
    if (camelAcr.length >= 2) out.add(camelAcr);
  }

  const colonIdx = stripped.search(/:\s+|\s+-\s+/);
  if (colonIdx !== -1) {
    const subTokens = tokenizeNorm(normalizeSearchText(stripped.slice(colonIdx + 1)));
    if (subTokens.length >= 3) {
      out.add(subTokens.map((t) => t[0]).join(''));
    }
  }

  return [...out];
}

function prepareStringEntry(raw: unknown): PreparedSearchString | null {
  if (typeof raw !== 'string') return null;
  const stripped = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim();
  if (!stripped) return null;

  const norm = normalizeSearchText(stripped);
  if (!norm) return null;

  const tokens = tokenizeNorm(norm);
  const compactChars: string[] = [];
  const boundaryFlags: number[] = [];

  let nextIsBoundary = true;
  let prevWasLower = false;
  let prevWasLetter = false;
  let prevWasDigit = false;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (DELIM_CHAR_RE.test(ch)) {
      nextIsBoundary = true;
      prevWasLower = false;
      prevWasLetter = false;
      prevWasDigit = false;
      continue;
    }

    const isUpper = ch >= 'A' && ch <= 'Z';
    const isLower = ch >= 'a' && ch <= 'z';
    const isDigit = ch >= '0' && ch <= '9';
    const isLetter = isUpper || isLower;

    const isBoundary =
      nextIsBoundary ||
      (prevWasLower && isUpper) ||
      (prevWasLetter && isDigit) ||
      (prevWasDigit && isLetter);

    compactChars.push(ch.toLowerCase());
    boundaryFlags.push(isBoundary ? 1 : 0);

    nextIsBoundary = false;
    prevWasLower = isLower;
    prevWasLetter = isLetter;
    prevWasDigit = isDigit;
  }

  const compact = compactChars.join('');
  if (!compact) return null;

  return {
    norm,
    tokens,
    compact,
    acronyms: extractAcronyms(stripped, tokens),
    boundaries: Uint8Array.from(boundaryFlags),
    isCjk: CJK_RE.test(compact)
  };
}

function resolveBoundaries(cand: PreparedSearchString): Uint8Array {
  if (cand.boundaries && cand.boundaries.length === cand.compact.length) {
    return cand.boundaries;
  }
  const flags = new Uint8Array(cand.compact.length);
  let pos = 0;
  for (const tok of cand.tokens) {
    if (pos < flags.length) flags[pos] = 1;
    pos += tok.length;
  }
  return flags;
}

function scoreAcronym(queryCompact: string, acronyms?: readonly string[]): number {
  if (!acronyms || acronyms.length === 0 || queryCompact.length < 2 || queryCompact.length > 8) {
    return 0;
  }
  let best = 0;
  for (const acr of acronyms) {
    if (acr === queryCompact) {
      const score = queryCompact.length === 2 ? 0.9 : 0.92;
      if (score > best) best = score;
    } else if (queryCompact.length >= 3 && acr.startsWith(queryCompact)) {
      const score = 0.82 + (queryCompact.length / acr.length) * 0.06;
      if (score > best) best = score;
    }
  }
  return best;
}

/**
 * Scores a compact query against pre-computed word boundaries using a 2-state DP
 * (`prevRun1` = length-1 match in current word, `prevRun2Plus` = run of >= 2 chars).
 * Invariant: a length-1 match inside a multi-character word cannot jump across a gap
 * to another word (`wordMaxValidPrev` only accepts `prevRun2Plus` or 1-char words),
 * preventing unrelated titles from scoring via scattered single-letter coincidences.
 * @param queryCompact Query with whitespace and delimiters removed.
 * @param cand Pre-normalized candidate string with boundary flags.
 * @param queryHasCjk Whether the query contains CJK characters (relaxes boundary start rules).
 * @returns Normalized boundary match score in `[0, 1]`, or `0` when unmatched.
 */
function fzfBoundaryScore(queryCompact: string, cand: PreparedSearchString, queryHasCjk: boolean): number {
  const target = cand.compact;
  const m = queryCompact.length;
  const n = target.length;
  if (m === 0 || n === 0 || m > n) return 0;
  if (target === queryCompact) return 1;

  if (queryHasCjk && m >= 2 && target.includes(queryCompact)) {
    return Math.min(0.98, 0.86 + 0.1 * (m / n));
  }

  const boundaries = resolveBoundaries(cand);
  const isCjk = cand.isCjk ?? CJK_RE.test(target);
  const allowMidStart = queryHasCjk && isCjk;

  // Fast subsequence precheck: require alignment start on a word boundary unless both are CJK.
  let qi = 0;
  for (let ti = 0; ti < n && qi < m; ti++) {
    if (qi === 0 && !allowMidStart && boundaries[ti] === 0) continue;
    if (target.charCodeAt(ti) === queryCompact.charCodeAt(qi)) {
      qi++;
    }
  }
  if (qi < m) return 0;

  ensureDpCapacity(n);
  const wordIds = scratchWordIds;
  const wordLens = scratchWordLens;
  let wIdx = 0;
  let curLen = 0;
  for (let j = 0; j < n; j++) {
    if (j > 0 && boundaries[j] === 1) {
      wordLens[wIdx] = curLen;
      wIdx++;
      curLen = 0;
    }
    wordIds[j] = wIdx;
    curLen++;
  }
  wordLens[wIdx] = curLen;
  const wordCount = wIdx + 1;

  let prevRun1 = scratchPrevRun1;
  let prevRun2Plus = scratchPrevRun2Plus;
  let currRun1 = scratchCurrRun1;
  let currRun2Plus = scratchCurrRun2Plus;
  const wordMaxValidPrev = scratchWordMaxValidPrev;

  for (let i = 0; i < m; i++) {
    const qCode = queryCompact.charCodeAt(i);
    currRun1.fill(0, 0, n);
    currRun2Plus.fill(0, 0, n);

    if (i > 0) {
      wordMaxValidPrev.fill(0, 0, wordCount);
      for (let k = 0; k < n; k++) {
        const w = wordIds[k];
        const valid = Math.max(prevRun2Plus[k], wordLens[w] === 1 ? prevRun1[k] : 0);
        if (valid > wordMaxValidPrev[w]) {
          wordMaxValidPrev[w] = valid;
        }
      }
    }

    let rowHits = 0;
    for (let j = i; j < n; j++) {
      if (target.charCodeAt(j) !== qCode) continue;

      const isBound = boundaries[j] === 1;
      if (i === 0) {
        if (!isBound && !(queryHasCjk && isCjk)) continue;
        const startBonus = j === 0 ? BONUS_BOUNDARY * FIRST_CHAR_MULTIPLIER : BONUS_BOUNDARY;
        currRun1[j] = SCORE_MATCH + startBonus;
        rowHits++;
        continue;
      }

      const curW = wordIds[j];
      let bestR1 = 0;
      let bestR2 = 0;

      if (j > 0) {
        if (isBound) {
          const prevW = wordIds[j - 1];
          const validCross = Math.max(
            prevRun2Plus[j - 1],
            wordLens[prevW] === 1 ? prevRun1[j - 1] : 0
          );
          if (validCross > 0) {
            bestR1 = validCross + SCORE_MATCH + BONUS_BOUNDARY;
          }
        } else {
          const prevAny = Math.max(prevRun1[j - 1], prevRun2Plus[j - 1]);
          if (prevAny > 0) {
            bestR2 = prevAny + SCORE_MATCH + BONUS_CONSECUTIVE;
          }
        }
      }

      if (isBound) {
        if (curW >= 1 && wordMaxValidPrev[curW - 1] > 0) {
          const jumpScore = wordMaxValidPrev[curW - 1] + SCORE_MATCH + BONUS_BOUNDARY - PENALTY_GAP_JUMP;
          if (jumpScore > bestR1) bestR1 = jumpScore;
        }
        // Allow skipping a single short connector/stopword (<= 3 chars, e.g. "no", "of") with extra penalty.
        if (curW >= 2 && wordLens[curW - 1] <= 3 && wordMaxValidPrev[curW - 2] > 0) {
          const stopJumpScore =
            wordMaxValidPrev[curW - 2] + SCORE_MATCH + BONUS_BOUNDARY - PENALTY_STOPWORD_JUMP;
          if (stopJumpScore > bestR1) bestR1 = stopJumpScore;
        }
      }

      if (bestR1 > 0) currRun1[j] = bestR1;
      if (bestR2 > 0) currRun2Plus[j] = bestR2;
      if (bestR1 > 0 || bestR2 > 0) rowHits++;
    }

    if (rowHits === 0) return 0;
    const tmp1 = prevRun1;
    prevRun1 = currRun1;
    currRun1 = tmp1;
    const tmp2 = prevRun2Plus;
    prevRun2Plus = currRun2Plus;
    currRun2Plus = tmp2;
  }

  let bestRaw = 0;
  for (let j = m - 1; j < n; j++) {
    const s = Math.max(prevRun1[j], prevRun2Plus[j]);
    if (s > bestRaw) bestRaw = s;
  }
  if (bestRaw <= 0) return 0;

  const maxIdeal =
    SCORE_MATCH + BONUS_BOUNDARY * FIRST_CHAR_MULTIPLIER + (m - 1) * (SCORE_MATCH + BONUS_CONSECUTIVE);
  const alignmentRatio = Math.min(1, bestRaw / maxIdeal);
  const coverage = m / n;
  const score = alignmentRatio * (0.86 + 0.14 * coverage);

  // Reject weak 2-char Latin boundary alignments that do not closely cover the target.
  if (m === 2 && !queryHasCjk && score < 0.78) return 0;
  return score;
}

/**
 * Computes optimal string alignment (restricted Damerau-Levenshtein) distance with
 * a row-minimum early exit once `maxDist` is exceeded.
 * @param a First string to compare.
 * @param b Second string to compare.
 * @param maxDist Maximum allowed edit distance before aborting (default `4`).
 * @returns Edit distance, or `maxDist + 1` if exceeded.
 */
export function damerauLevenshtein(a: string, b: string, maxDist = 4): number {
  const alen = a.length;
  const blen = b.length;
  if (a === b) return 0;
  if (Math.abs(alen - blen) > maxDist) return maxDist + 1;
  if (alen === 0) return blen;
  if (blen === 0) return alen;

  ensureDlCapacity(blen + 1);
  let prevPrev = dlPrevPrev;
  let prev = dlPrev;
  let curr = dlCurr;
  for (let j = 0; j <= blen; j++) prev[j] = j;

  for (let i = 1; i <= alen; i++) {
    curr[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= blen; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      if (ins < val) val = ins;
      const sub = prev[j - 1] + cost;
      if (sub < val) val = sub;
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        const trans = prevPrev[j - 2] + 1;
        if (trans < val) val = trans;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[blen] <= maxDist ? prev[blen] : maxDist + 1;
}

function isAdjacentTransposition(a: string, b: string): boolean {
  if (a.length !== b.length || a.length < 2) return false;
  let swapIdx = -1;
  for (let i = 0; i < a.length; i++) {
    if (a.charCodeAt(i) === b.charCodeAt(i)) continue;
    if (
      swapIdx === -1 &&
      i + 1 < a.length &&
      a.charCodeAt(i) === b.charCodeAt(i + 1) &&
      a.charCodeAt(i + 1) === b.charCodeAt(i)
    ) {
      swapIdx = i;
      i++;
      continue;
    }
    return false;
  }
  return swapIdx !== -1;
}

function isTranspositionAtZero(a: string, b: string): boolean {
  if (a.length !== b.length || a.length < 3) return false;
  if (a.charCodeAt(0) !== b.charCodeAt(1) || a.charCodeAt(1) !== b.charCodeAt(0)) return false;
  for (let i = 2; i < a.length; i++) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return false;
  }
  return true;
}

function maxTokenEditDist(qLen: number): number {
  if (qLen <= 4) return 0;
  if (qLen <= 6) return 1;
  return 2;
}

function maxSliceEditDist(qLen: number): number {
  if (qLen <= 4) return 0;
  if (qLen <= 7) return 1;
  return 2;
}

function nonTranspositionMult(denom: number): number {
  return denom <= 5 ? 0.87 : 0.89;
}

function hasPrefixOverlap(a: string, b: string, k: number): boolean {
  const al = Math.min(k, a.length);
  const bl = Math.min(k, b.length);
  for (let i = 0; i < al; i++) {
    const ch = a.charCodeAt(i);
    for (let j = 0; j < bl; j++) {
      if (ch === b.charCodeAt(j)) return true;
    }
  }
  return false;
}

function scoreTypoToken(qTok: string, cTok: string): number {
  if (qTok === cTok) return 1;
  const qLen = qTok.length;
  const cLen = cTok.length;
  const q0 = qTok.charCodeAt(0);
  const c0 = cTok.charCodeAt(0);
  const needsLeadGuard = qLen <= 6;
  const canLeadSwap = cLen >= 2 && q0 === cTok.charCodeAt(1) && qTok.charCodeAt(1) === c0;

  if (qLen >= 2 && c0 === q0 && cTok.startsWith(qTok)) {
    return 0.9 + Math.min(0.06, (qLen / Math.max(1, cLen)) * 0.06);
  }
  if (cLen >= 3 && c0 === q0 && qTok.startsWith(cTok)) {
    return 0.78 * (cLen / qLen);
  }

  // Guard short tokens (<= 6 chars) by requiring matching first char or lead transposition
  // so 4-char typos like "frei" never match unrelated words like "oreimo" or "reincarnation".
  if (qLen < 4) return 0;
  if (needsLeadGuard) {
    if (q0 !== c0 && !canLeadSwap) return 0;
  } else if (!hasPrefixOverlap(qTok, cTok, 3)) {
    return 0;
  }

  if (qLen === 4) {
    if (cLen === 4 && isAdjacentTransposition(qTok, cTok)) {
      return 0.75 * 0.96;
    }
    if (cLen > 4) {
      const slice = cTok.slice(0, 4);
      if (isAdjacentTransposition(qTok, slice)) {
        return 0.75 * 0.96;
      }
    }
    return 0;
  }

  let best = 0;
  const maxDist = maxTokenEditDist(qLen);

  if (
    maxDist > 0 &&
    Math.abs(qLen - cLen) <= maxDist &&
    (!needsLeadGuard || q0 === c0 || isTranspositionAtZero(qTok, cTok))
  ) {
    if (isAdjacentTransposition(qTok, cTok)) {
      best = Math.max(best, (1 - 1 / qLen) * 0.96);
    } else {
      const fullDist = damerauLevenshtein(qTok, cTok, maxDist);
      if (fullDist <= maxDist) {
        const denom = Math.max(qLen, cLen);
        best = Math.max(best, (1 - fullDist / denom) * nonTranspositionMult(denom));
      }
    }
  }

  if (cLen > qLen) {
    const sliceMax = maxSliceEditDist(qLen);
    for (const prefixLen of [qLen, qLen + 1, qLen - 1]) {
      if (prefixLen < 4 || prefixLen > cLen) continue;
      const slice = cTok.slice(0, prefixLen);
      if (needsLeadGuard && q0 !== c0 && !isTranspositionAtZero(qTok, slice)) {
        continue;
      }
      if (isAdjacentTransposition(qTok, slice)) {
        const s = (1 - 1 / prefixLen) * 0.96;
        if (s > best) best = s;
        continue;
      }
      if (sliceMax === 0) continue;
      const prefixDist = damerauLevenshtein(qTok, slice, sliceMax);
      if (prefixDist <= sliceMax && prefixDist < qLen / 2) {
        const denom = Math.max(qLen, slice.length);
        const prefixScore = (1 - prefixDist / denom) * nonTranspositionMult(denom);
        if (prefixScore > best) best = prefixScore;
      }
    }
  }

  return best;
}

function typoFallbackScore(
  queryTokens: readonly string[],
  queryCompact: string,
  cand: PreparedSearchString
): number {
  const qCompactLen = queryCompact.length;
  if (qCompactLen < 4) return 0;

  let best = 0;

  if (cand.compact.length >= 4) {
    if (qCompactLen === 4) {
      if (
        cand.compact.length >= 4 &&
        (queryCompact.charCodeAt(0) === cand.compact.charCodeAt(0) ||
          (queryCompact.charCodeAt(0) === cand.compact.charCodeAt(1) &&
            queryCompact.charCodeAt(1) === cand.compact.charCodeAt(0)))
      ) {
        const slice = cand.compact.slice(0, 4);
        if (isAdjacentTransposition(queryCompact, slice)) {
          const coverage = 4 / cand.compact.length;
          best = Math.max(best, 0.75 * 0.96 + Math.min(0.03, coverage * 0.03));
        }
      }
    } else {
      const sliceMax = maxSliceEditDist(qCompactLen);
      const needsLeadGuard = qCompactLen <= 6;
      const q0 = queryCompact.charCodeAt(0);
      const c0 = cand.compact.charCodeAt(0);
      const canCompactSwap = cand.compact.length >= 2 && q0 === cand.compact.charCodeAt(1) && queryCompact.charCodeAt(1) === c0;
      const passCompactPrefilter = needsLeadGuard
        ? q0 === c0 || canCompactSwap
        : hasPrefixOverlap(queryCompact, cand.compact, 3);
      if (passCompactPrefilter) {
        for (const rawLen of [qCompactLen, qCompactLen + 1, qCompactLen - 1]) {
          const sliceLen = Math.min(cand.compact.length, rawLen);
          if (sliceLen < 4) continue;
          const slice = cand.compact.slice(0, sliceLen);
          if (needsLeadGuard && q0 !== c0 && !isTranspositionAtZero(queryCompact, slice)) {
            continue;
          }
          const coverage = slice.length / cand.compact.length;
          const covTie = Math.min(0.03, coverage * 0.03);
          if (isAdjacentTransposition(queryCompact, slice)) {
            const score = (1 - 1 / sliceLen) * 0.96 + covTie;
            if (score > best) best = score;
            continue;
          }
          if (sliceMax > 0) {
            const cDist = damerauLevenshtein(queryCompact, slice, sliceMax);
            if (cDist <= sliceMax) {
              const denom = Math.max(qCompactLen, slice.length);
              const sim = 1 - cDist / denom;
              const score = sim * nonTranspositionMult(denom) + covTie;
              if (score > best) best = score;
            }
          }
        }
      }
    }
  }

  if (queryTokens.length === 1) {
    const qTok = queryTokens[0];
    for (let idx = 0; idx < cand.tokens.length; idx++) {
      const tokScore = scoreTypoToken(qTok, cand.tokens[idx]);
      if (tokScore <= 0) continue;
      const tieBreak = idx === 0 ? 0.01 : Math.max(0, 0.008 - idx * 0.002);
      const score = Math.min(0.99, tokScore + tieBreak);
      if (score > best) best = score;
    }
    return best;
  }

  const usedTargets = new Uint8Array(cand.tokens.length);
  let tokenSum = 0;
  let strongCount = 0;

  for (const qTok of queryTokens) {
    let tokBest = 0;
    let bestIdx = -1;
    for (let j = 0; j < cand.tokens.length; j++) {
      if (usedTargets[j] === 1) continue;
      const s = scoreTypoToken(qTok, cand.tokens[j]);
      if (s > tokBest) {
        tokBest = s;
        bestIdx = j;
      }
      if (tokBest >= 1) break;
    }
    if (bestIdx !== -1) {
      usedTargets[bestIdx] = 1;
      tokenSum += tokBest;
      if (tokBest >= 0.65) strongCount++;
    }
  }

  // Require at least half of query tokens to match strongly (>= 0.65) and average >= 0.56
  // so a single common word cannot carry unrelated extra words.
  const avg = tokenSum / queryTokens.length;
  const coverage = strongCount / queryTokens.length;
  if (coverage >= 0.5 && avg >= 0.56) {
    const combined = avg * 0.82 + coverage * 0.14;
    if (combined > best) best = combined;
  }

  if (qCompactLen >= 6) {
    const compactMax = maxTokenEditDist(qCompactLen);
    if (compactMax > 0) {
      const fullDist = damerauLevenshtein(queryCompact, cand.compact, compactMax);
      if (fullDist <= compactMax) {
        const denom = Math.max(qCompactLen, cand.compact.length);
        const mult = fullDist === 1 && isAdjacentTransposition(queryCompact, cand.compact)
          ? 0.96
          : nonTranspositionMult(denom);
        const fullScore = (1 - fullDist / denom) * mult;
        if (fullScore > best) best = fullScore;
      }
    }
  }

  return best;
}

/**
 * Checks whether any candidate string has an exact pre-extracted acronym match.
 * @param queryNorm Raw or normalized query string.
 * @param candidates Pre-compiled candidate strings.
 * @returns `true` if any candidate acronym equals the compact query.
 */
export function hasExactAcronymMatch(
  queryNorm: string,
  candidates: readonly PreparedSearchString[]
): boolean {
  const norm = normalizeSearchText(queryNorm);
  const compact = norm.replace(/\s+/g, '');
  if (!compact) return false;
  for (const cand of candidates) {
    if (cand.acronyms?.includes(compact)) return true;
  }
  return false;
}

/**
 * Computes the best normalized similarity score across prepared candidate strings
 * using tiered exact, prefix, acronym, boundary DP, and gated typo fallback scoring (floor `0.54`).
 * @param queryNorm Normalized space-separated query string.
 * @param queryTokens Tokenized query words.
 * @param candidates Pre-compiled candidate strings.
 * @returns Best score in `[0, 1]`, or `0` if below `0.54`.
 */
export function scoreCandidateStrings(
  queryNorm: string,
  queryTokens: readonly string[],
  candidates: readonly PreparedSearchString[]
): number {
  if (!queryNorm || queryTokens.length === 0) return 0;
  const queryCompact = queryNorm.replace(/\s+/g, '');
  if (!queryCompact) return 0;
  const queryHasCjk = CJK_RE.test(queryCompact);
  let bestScore = 0;

  for (const cand of candidates) {
    if (!cand.norm) continue;
    if (cand.norm === queryNorm || cand.compact === queryCompact) {
      return 1;
    }

    if (cand.norm.startsWith(queryNorm)) {
      const s = Math.min(0.99, 0.93 + 0.06 * (queryNorm.length / cand.norm.length));
      if (s > bestScore) bestScore = s;
      continue;
    }

    const acrHit = scoreAcronym(queryCompact, cand.acronyms);
    if (acrHit > bestScore) bestScore = acrHit;

    if (queryTokens.length === 1) {
      const qTok = queryTokens[0];
      let tokHit = 0;
      if (qTok.length >= 2) {
        for (let idx = 0; idx < cand.tokens.length; idx++) {
          const t = cand.tokens[idx];
          if (t === qTok) {
            const lenBonus = 0.03 * (queryNorm.length / cand.norm.length);
            tokHit = Math.max(tokHit, (idx === 0 ? 0.94 : 0.9) + lenBonus);
            break;
          }
          if (t.startsWith(qTok)) {
            const wordCov = qTok.length / t.length;
            tokHit = Math.max(tokHit, (idx === 0 ? 0.91 : 0.89) + 0.04 * wordCov);
          }
        }
      }
      if (tokHit > bestScore) bestScore = tokHit;

      if (tokHit === 0 && queryNorm.length >= 5 && cand.norm.includes(queryNorm)) {
        const subScore = 0.68 + 0.04 * (queryNorm.length / cand.norm.length);
        if (subScore > bestScore) bestScore = subScore;
      }
    } else {
      let idx = cand.norm.indexOf(queryNorm);
      while (idx > 0 && cand.norm.charCodeAt(idx - 1) !== 32) {
        idx = cand.norm.indexOf(queryNorm, idx + 1);
      }
      if (idx !== -1) {
        const s = Math.min(0.95, 0.88 + 0.06 * (queryNorm.length / cand.norm.length));
        if (s > bestScore) bestScore = s;
      }
    }

    const fzf = fzfBoundaryScore(queryCompact, cand, queryHasCjk);
    if (fzf > bestScore) bestScore = fzf;

    // Only run Damerau-Levenshtein typo fallback when stronger structural checks scored < 0.78.
    if (bestScore < 0.78 && queryCompact.length >= 4) {
      const typo = typoFallbackScore(queryTokens, queryCompact, cand);
      if (typo > bestScore) bestScore = typo;
    }

    if (bestScore >= 0.99) break;
  }

  return bestScore >= 0.54 ? bestScore : 0;
}

/**
 * Scores a raw search query against a list of raw candidate title/name strings.
 * @param query Raw user search query.
 * @param rawCandidates Candidate titles, names, or synonyms.
 * @returns Best similarity score in `[0, 1]`, or `0` if below threshold.
 */
export function fuzzyScoreStrings(query: string, rawCandidates: readonly (string | null | undefined)[]): number {
  const queryNorm = normalizeSearchText(query);
  if (!queryNorm) return 0;
  const queryTokens = tokenizeNorm(queryNorm);
  const prepared: PreparedSearchString[] = [];
  for (const s of rawCandidates) {
    const entry = prepareStringEntry(s);
    if (entry) prepared.push(entry);
  }
  return scoreCandidateStrings(queryNorm, queryTokens, prepared);
}

/**
 * Deduplicates and pre-compiles raw title/name strings into `PreparedSearchString` entries.
 * @param values Raw title, name, or synonym strings (nullish entries ignored).
 * @returns Deduplicated array of compiled search strings.
 */
export function buildPreparedStrings(values: readonly (string | null | undefined)[]): SearchCandidateRecord['strings'] {
  const seen = new Set<string>();
  const out: SearchCandidateRecord['strings'] = [];
  for (const val of values) {
    const entry = prepareStringEntry(val);
    if (!entry || seen.has(entry.norm)) continue;
    seen.add(entry.norm);
    out.push(entry);
  }
  return out;
}

/**
 * Extracts all non-empty title variants and synonyms from a media item.
 * @param item Media record containing optional `title` and `synonyms`.
 * @returns Array of non-empty searchable strings.
 */
export function extractMediaSearchStrings(item: {
  title?: {
    userPreferred?: string | null;
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  } | null;
  synonyms?: readonly string[] | null;
}): string[] {
  const out: string[] = [];
  if (item.title?.userPreferred) out.push(item.title.userPreferred);
  if (item.title?.romaji) out.push(item.title.romaji);
  if (item.title?.english) out.push(item.title.english);
  if (item.title?.native) out.push(item.title.native);
  if (Array.isArray(item.synonyms)) {
    for (const s of item.synonyms) {
      if (typeof s === 'string' && s.trim()) out.push(s);
    }
  }
  return out;
}

/**
 * Extracts all non-empty name variants and alternatives from a character or staff item.
 * @param item Character or staff record containing optional `name`.
 * @returns Array of non-empty searchable strings.
 */
export function extractPersonSearchStrings(item: {
  name?: {
    userPreferred?: string | null;
    full?: string | null;
    native?: string | null;
    alternative?: readonly string[] | null;
  } | null;
}): string[] {
  const out: string[] = [];
  if (item.name?.userPreferred) out.push(item.name.userPreferred);
  if (item.name?.full) out.push(item.name.full);
  if (item.name?.native) out.push(item.name.native);
  if (Array.isArray(item.name?.alternative)) {
    for (const alt of item.name!.alternative!) {
      if (typeof alt === 'string' && alt.trim()) out.push(alt);
    }
  }
  return out;
}

function toStringArray(val: unknown): string[] {
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  if (Array.isArray(val)) return val.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  return [];
}

function parseAniListYearPrefix(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d{4})/);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseFuzzyDateInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string' && /^\d{8}$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function rowStartDateInt(row: FuzzyMediaItem): number | null {
  if (row.startDate?.year) {
    const y = row.startDate.year;
    const m = row.startDate.month ?? 1;
    const d = row.startDate.day ?? 1;
    return y * 10000 + m * 100 + d;
  }
  if (row.seasonYear) return row.seasonYear * 10000 + 101;
  return null;
}

/**
 * Evaluates AniList GraphQL media filter variables against a local catalog row.
 * Missing fields on partially seeded rows are treated permissively so records are not dropped prematurely.
 * @param row Local catalog media record.
 * @param vars GraphQL query variables containing optional AniList media filters.
 * @returns `true` if `row` satisfies all enforceable filters.
 */
export function matchesMediaFilters(
  row: FuzzyMediaItem,
  vars: Record<string, any> | undefined
): boolean {
  if (!vars) return true;

  if (typeof vars.isAdult === 'boolean' && row.isAdult !== undefined && row.isAdult !== null) {
    if (row.isAdult !== vars.isAdult) return false;
  }

  const reqGenres = [...toStringArray(vars.genre), ...toStringArray(vars.genre_in)];
  if (reqGenres.length > 0 && Array.isArray(row.genres)) {
    const lowerSet = new Set(row.genres.map((g) => g.toLowerCase()));
    for (const req of reqGenres) {
      if (!lowerSet.has(req.toLowerCase())) return false;
    }
  }

  const excludedGenres = toStringArray(vars.genre_not_in);
  if (excludedGenres.length > 0 && Array.isArray(row.genres)) {
    const lowerSet = new Set(row.genres.map((g) => g.toLowerCase()));
    for (const ex of excludedGenres) {
      if (lowerSet.has(ex.toLowerCase())) return false;
    }
  }

  const minTagRank = typeof vars.minimumTagRank === 'number' && Number.isFinite(vars.minimumTagRank) ? vars.minimumTagRank : 0;
  const reqTags = [...toStringArray(vars.tag), ...toStringArray(vars.tag_in)];
  if (reqTags.length > 0 && Array.isArray(row.tags)) {
    const tagMap = new Map<string, number>();
    for (const t of row.tags) {
      if (typeof t?.name === 'string') {
        tagMap.set(t.name.toLowerCase(), typeof t.rank === 'number' ? t.rank : 100);
      }
    }
    for (const req of reqTags) {
      const rank = tagMap.get(req.toLowerCase());
      if (rank === undefined || rank < minTagRank) return false;
    }
  }

  const excludedTags = toStringArray(vars.tag_not_in);
  if (excludedTags.length > 0 && Array.isArray(row.tags)) {
    const tagSet = new Set(row.tags.map((t) => t?.name?.toLowerCase()).filter(Boolean));
    for (const ex of excludedTags) {
      if (tagSet.has(ex.toLowerCase())) return false;
    }
  }

  const reqYear = parseAniListYearPrefix(vars.year) ?? parseAniListYearPrefix(vars.seasonYear);
  const rowYear = row.seasonYear ?? row.startDate?.year ?? null;
  if (reqYear !== null && rowYear !== null && rowYear !== reqYear) {
    return false;
  }

  const startGreater = parseFuzzyDateInt(vars.startDate_greater);
  const startLesser = parseFuzzyDateInt(vars.startDate_lesser);
  const rowDateInt = rowStartDateInt(row);
  if (rowDateInt !== null) {
    if (startGreater !== null && rowDateInt < startGreater) return false;
    if (startLesser !== null && rowDateInt > startLesser) return false;
  }

  if (typeof vars.season === 'string' && vars.season && row.season) {
    if (row.season.toUpperCase() !== vars.season.toUpperCase()) return false;
  }

  const reqFormats = [...toStringArray(vars.format), ...toStringArray(vars.format_in)];
  if (reqFormats.length > 0 && row.format) {
    const fmtUpper = row.format.toUpperCase();
    if (!reqFormats.some((f) => f.toUpperCase() === fmtUpper)) return false;
  }
  const exFormats = toStringArray(vars.format_not_in);
  if (exFormats.length > 0 && row.format) {
    const fmtUpper = row.format.toUpperCase();
    if (exFormats.some((f) => f.toUpperCase() === fmtUpper)) return false;
  }

  const reqStatuses = [...toStringArray(vars.status), ...toStringArray(vars.status_in)];
  if (reqStatuses.length > 0 && row.status) {
    const stUpper = row.status.toUpperCase();
    if (!reqStatuses.some((s) => s.toUpperCase() === stUpper)) return false;
  }
  const exStatuses = toStringArray(vars.status_not_in);
  if (exStatuses.length > 0 && row.status) {
    const stUpper = row.status.toUpperCase();
    if (exStatuses.some((s) => s.toUpperCase() === stUpper)) return false;
  }

  if (typeof vars.countryOfOrigin === 'string' && vars.countryOfOrigin && row.countryOfOrigin) {
    if (row.countryOfOrigin.toUpperCase() !== vars.countryOfOrigin.toUpperCase()) return false;
  }

  const reqSources = [...toStringArray(vars.source), ...toStringArray(vars.source_in)];
  if (reqSources.length > 0 && row.source) {
    const srcUpper = row.source.toUpperCase();
    if (!reqSources.some((s) => s.toUpperCase() === srcUpper)) return false;
  }

  const reqLicensedSites = [...toStringArray(vars.licensedBy), ...toStringArray(vars.licensedBy_in)];
  if (reqLicensedSites.length > 0 && Array.isArray(row.externalLinks)) {
    const sites = new Set(
      row.externalLinks
        .map((l) => (typeof l?.site === 'string' ? l.site.toLowerCase() : ''))
        .filter(Boolean)
    );
    if (!reqLicensedSites.some((s) => sites.has(s.toLowerCase()))) return false;
  }

  return true;
}

/** Options controlling candidate filtering, score dropoff bands, and tail noise caps. */
export interface RankCandidatesOptions<TRaw = any> {
  limit?: number;
  filter?: (raw: TRaw) => boolean;
  minScore?: number;
  maxDrop?: number;
  maxDropMinStrong?: number;
  weakHitLimit?: number | ((queryNormLen: number) => number);
}

/**
 * Ranks pre-compiled candidates for `query`, applying score thresholds, weight capping,
 * `topTextScore - maxDrop` band filtering, and weak-tail noise caps.
 * @param query Raw search query.
 * @param candidates Pre-compiled candidate records to score.
 * @param opts Optional filtering, dropoff band, and limit settings.
 * @returns Ranked hits sorted by descending score then ascending ID.
 */
export function rankCandidates<TRaw>(
  query: string,
  candidates: readonly SearchCandidateRecord<TRaw>[],
  opts?: RankCandidatesOptions<TRaw>
): RankedHit<TRaw>[] {
  const queryNorm = normalizeSearchText(query);
  if (!queryNorm) return [];
  const queryTokens = tokenizeNorm(queryNorm);
  const minScore = opts?.minScore ?? 0.54;
  // Cap tie-breaker weight at 0.02 when band/noise controls are enabled so high popularity
  // cannot promote weak text matches ahead of stronger textual hits.
  const capWeight = opts?.maxDrop !== undefined || opts?.weakHitLimit !== undefined;
  let hits: RankedHit<TRaw>[] = [];

  for (const cand of candidates) {
    if (opts?.filter && !opts.filter(cand.raw)) continue;
    const textScore = scoreCandidateStrings(queryNorm, queryTokens, cand.strings);
    if (textScore < minScore) continue;
    const w = capWeight ? Math.min(0.02, Math.max(0, cand.weight)) : cand.weight;
    hits.push({
      id: cand.id,
      textScore,
      score: textScore + w,
      raw: cand.raw
    });
  }

  if (hits.length === 0) return [];
  hits.sort((a, b) => b.score - a.score || a.id - b.id);

  // Measure dropoff from `topTextScore` (independent of popularity weight) so band
  // pruning cannot be skewed by a popular outlier.
  let topTextScore = 0;
  for (const h of hits) {
    if (h.textScore > topTextScore) topTextScore = h.textScore;
  }

  let maxDropApplied = false;
  if (opts?.maxDrop !== undefined) {
    const floor = topTextScore - opts.maxDrop;
    const minStrong = opts.maxDropMinStrong ?? 1;
    let strongInWindow = 0;
    for (const h of hits) {
      if (h.textScore >= floor) strongInWindow++;
    }
    if (topTextScore < 0.85 || strongInWindow >= minStrong) {
      hits = hits.filter((h) => h.textScore >= floor);
      maxDropApplied = true;
    }
  }

  if (opts?.weakHitLimit !== undefined && (topTextScore < 0.85 || !maxDropApplied)) {
    const cap = typeof opts.weakHitLimit === 'function' ? opts.weakHitLimit(queryNorm.length) : opts.weakHitLimit;
    if (cap >= 0 && hits.length > cap) {
      hits = hits.slice(0, cap);
    }
  }

  return opts?.limit ? hits.slice(0, opts.limit) : hits;
}

/**
 * Wraps a `CatalogHandle` with lazy compilation and object-identity memoization (`prev.row === row`)
 * so incremental catalog updates only re-prepare modified rows.
 * @param handle Underlying catalog storage handle.
 * @param toCandidate Mapper that compiles a raw row into a `SearchCandidateRecord`.
 * @returns Object exposing memoized `getEntries` and `search` methods.
 */
export function createLazyCatalogIndex<TRaw extends { id: number }>(
  handle: CatalogHandle<TRaw>,
  toCandidate: (row: TRaw) => SearchCandidateRecord<TRaw>
) {
  let dirty = true;
  let cached: SearchCandidateRecord<TRaw>[] | null = null;
  let inflightLoad: Promise<SearchCandidateRecord<TRaw>[]> | null = null;
  const compiledById = new Map<number, { row: TRaw; record: SearchCandidateRecord<TRaw> }>();

  handle.onUpdate(() => {
    dirty = true;
  });

  async function getEntries(signal?: AbortSignal): Promise<SearchCandidateRecord<TRaw>[]> {
    if (!dirty && cached) return cached;
    if (inflightLoad) return inflightLoad;

    inflightLoad = handle
      .getAll({ signal })
      .then((rows) => {
        const compiled: SearchCandidateRecord<TRaw>[] = [];
        const seenIds = new Set<number>();
        for (const row of rows) {
          seenIds.add(row.id);
          const prev = compiledById.get(row.id);
          if (prev && prev.row === row) {
            compiled.push(prev.record);
            continue;
          }
          const rec = toCandidate(row);
          compiledById.set(row.id, { row, record: rec });
          compiled.push(rec);
        }
        if (compiledById.size > seenIds.size) {
          for (const id of compiledById.keys()) {
            if (!seenIds.has(id)) compiledById.delete(id);
          }
        }
        cached = compiled;
        dirty = false;
        return compiled;
      })
      .finally(() => {
        inflightLoad = null;
      });

    return inflightLoad;
  }

  return {
    getEntries,
    async search(
      query: string,
      opts?: RankCandidatesOptions<TRaw> & { signal?: AbortSignal }
    ): Promise<RankedHit<TRaw>[]> {
      const entries = await getEntries(opts?.signal);
      return rankCandidates(query, entries, opts);
    }
  };
}
