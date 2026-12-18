import { registerAccountProvider } from '../core/accounts';
import { showToast } from '../core/toast';
import { createSharedFlight, type SharedFlight } from '../utils/flight';
import {
  authError,
  createAbortError,
  createCoreLogger,
  gm,
  isAbortError,
  openTab,
  raceWithSignal,
  randomString,
  sleep,
  store
} from '../utils/helpers';
import { RateLimiter } from '../utils/limiter';

export interface MalCallOptions {
  checkCancel?: () => void;
  signal?: AbortSignal;
}

/**
 * Normalizes a title for strict equality comparisons across MAL/AniList search results.
 * Strips apostrophes without inserting spaces and collapses non-alphanumeric Unicode runs.
 *
 * @param s Raw title string.
 * @returns Lowercased, NFKC-normalized comparison key.
 */
export const strictTitle = (s: string | null | undefined): string =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[’‘'`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');

const malLog = createCoreLogger('mal');

export const MAL_AUTH_URL = 'https://myanimelist.net/v1/oauth2/authorize';
export const MAL_TOKEN_URL = 'https://myanimelist.net/v1/oauth2/token';
export const MAL_API = 'https://api.myanimelist.net/v2';
export const MAL_REDIRECT = 'https://myanimelist.net/';
export const MAL_CLIENT_ID = 'f8197fe8cb24188073de4c0227307edf';
export const MAL_CLIENT_SECRET = '';
export const MAL_SECRET_KEYS = [
  'mal_code_verifier',
  'mal_token',
  'mal_refresh_token',
  'mal_expires_at'
] as const;

export const hooks: { checkCancel?: () => void } = {};

export let logLines: string[] = [];
export let lastNotice = '';

export interface MalUiSink {
  onLog?: (entry: { line: string; message: string; level: 'info' | 'warn' | 'error' | 'success' }) => void;
  onToast?: (msg: string, isError?: boolean, closeTab?: boolean) => void;
}

let uiSink: MalUiSink | null = null;

/**
 * Registers a UI sink to mirror MAL log and toast notifications into an active sync panel.
 *
 * @param sink Callback sink, or `null` to clear the current sink.
 * @returns Scoped disposer that unregisters only this sink.
 */
export function setMalUiSink(sink: MalUiSink | null): () => void {
  uiSink = sink;
  return () => {
    if (uiSink === sink) uiSink = null;
  };
}

/**
 * Appends a timestamped entry to the in-memory MAL log ring buffer (max 60) and forwards to `uiSink`.
 *
 * @param msg Log message or error value.
 * @param level Severity level for formatting and logger routing.
 */
export function log(msg: any, level: 'info' | 'warn' | 'error' | 'success' = 'info'): void {
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const marker = level === 'error' ? 'ERROR' : level === 'warn' ? 'WARN ' : level === 'success' ? 'OK   ' : 'INFO ';
  const line = `${time}  ${marker} ${String(msg)}`;
  logLines.unshift(line);
  logLines = logLines.slice(0, 60);
  if (level === 'error') malLog.error(msg);
  else if (level === 'warn') malLog.warn(msg);
  else malLog.debug(msg);
  lastNotice = String(msg);
  try {
    uiSink?.onLog?.({ line, message: lastNotice, level });
  } catch (e) {
    malLog.error('uiSink.onLog failed:', e);
  }
}

/**
 * Displays a toast notification (via `uiSink.onToast` or `showToast`) and records it in the MAL log.
 *
 * @param msg Notification text.
 * @param isError Render as an error toast and log at error level.
 * @param closeTab Hint for the toast UI to offer or trigger closing the auth tab.
 */
export function toast(msg: string, isError?: boolean, closeTab?: boolean): void {
  log(msg, isError ? 'error' : 'info');
  try {
    if (uiSink?.onToast) {
      uiSink.onToast(msg, isError, closeTab);
      return;
    }
  } catch (e) {
    malLog.error('uiSink.onToast failed:', e);
  }
  showToast(msg, { type: isError ? 'error' : 'success', closeTab });
}

/** Removes stored MAL OAuth access, refresh, and expiry credentials (preserving `mal_code_verifier`). */
export const clearMalAuth = (): void => {
  ['mal_token', 'mal_refresh_token', 'mal_expires_at'].forEach((k) => store.del(k));
};

/**
 * Exchanges an OAuth2 authorization code or refresh token at `MAL_TOKEN_URL` and persists the tokens.
 *
 * @param params Form-encoded OAuth2 grant parameters (`grant_type`, `code` / `refresh_token`, etc.).
 * @returns Newly issued MAL bearer access token.
 */
export async function malTokenRequest(params: Record<string, string>): Promise<string> {
  const body = new URLSearchParams({ client_id: MAL_CLIENT_ID, ...params });
  if (MAL_CLIENT_SECRET) body.set('client_secret', MAL_CLIENT_SECRET);
  const res = await gm.request(MAL_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: body.toString()
  });
  let json: any = {};
  try {
    json = JSON.parse(res.responseText);
  } catch (_) {}
  if (typeof json.access_token !== 'string' || !json.access_token) {
    if (params.grant_type === 'refresh_token' && [400, 401, 403].includes(res.status)) {
      clearMalAuth();
      throw authError('MAL', 'MAL session expired — reconnect MAL.');
    }
    throw new Error(json.hint || json.message || json.error || res.responseText || `HTTP ${res.status}`);
  }
  store.set('mal_token', json.access_token);
  if (typeof json.refresh_token === 'string' && json.refresh_token) {
    store.set('mal_refresh_token', json.refresh_token);
  }
  const expiresIn = Number(json.expires_in);
  store.set('mal_expires_at', Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000);
  return json.access_token;
}

/**
 * Completes the PKCE authorization code exchange and clears the temporary `mal_code_verifier`.
 *
 * @param code Authorization code from the OAuth2 redirect query string.
 * @returns Newly issued MAL bearer access token.
 */
export async function exchangeMalCode(code: string): Promise<string> {
  const token = await malTokenRequest({
    code,
    code_verifier: store.get('mal_code_verifier', ''),
    grant_type: 'authorization_code',
    redirect_uri: MAL_REDIRECT
  });
  store.del('mal_code_verifier');
  return token;
}

// Single-flight lock coalescing concurrent token refreshes across parallel MAL requests.
let malRefresh: Promise<string> | null = null;

function isStoredTokenValid(token: unknown, expiresAt: unknown, failedToken?: string): token is string {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    // Reject the specific token that just returned 401 so a still-unexpired rejected token forces a refresh.
    token !== failedToken &&
    // 60s safety margin avoids sending an access token right as it expires in transit.
    Date.now() < expiresAt - 60000
  );
}

/**
 * Resolves a valid MAL bearer token, coalescing concurrent refresh attempts.
 *
 * @param failedToken Token that just received HTTP 401; refreshes only if the stored token still matches
 *   so a late 401 from an older token does not trigger a redundant refresh or wipe a newer token.
 * @returns Valid MAL bearer access token.
 */
export async function malEnsureToken(failedToken?: string): Promise<string> {
  if (malRefresh) return malRefresh;

  const current = store.get<unknown>('mal_token', null);
  const expiresAt = store.get<unknown>('mal_expires_at', 0);
  if (isStoredTokenValid(current, expiresAt, failedToken)) return current;

  malRefresh = (async () => {
    const latest = store.get<unknown>('mal_token', null);
    const latestExp = store.get<unknown>('mal_expires_at', 0);
    if (isStoredTokenValid(latest, latestExp, failedToken)) return latest;
    const refresh = store.get<unknown>('mal_refresh_token', null);
    if (typeof refresh !== 'string' || !refresh) {
      throw authError('MAL', 'No MAL refresh token stored — reconnect MAL.');
    }
    return malTokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });
  })().finally(() => {
    malRefresh = null;
  });
  return malRefresh;
}

/** Starts the MAL OAuth2 PKCE (`plain` challenge) flow by storing a verifier and opening the auth tab. */
export function malConnect(): void {
  const verifier = randomString(96);
  store.set('mal_code_verifier', verifier);
  openTab(
    `${MAL_AUTH_URL}?response_type=code&client_id=${encodeURIComponent(MAL_CLIENT_ID)}&code_challenge=${encodeURIComponent(
      verifier
    )}&code_challenge_method=plain&redirect_uri=${encodeURIComponent(MAL_REDIRECT)}`
  );
  log('Opened MAL authorization in a new tab. Finish connecting there, then return to your list.');
}

/** Handles the OAuth2 redirect callback on `myanimelist.net` when `?code=...` and a pending verifier exist. */
export function captureCredentials(): void {
  if (location.hostname === 'myanimelist.net') {
    const code = new URLSearchParams(location.search).get('code');
    if (!code || !store.get('mal_code_verifier')) return;
    exchangeMalCode(code)
      .then(() => {
        const url = new URL(location.href);
        url.searchParams.delete('code');
        url.searchParams.delete('state');
        history.replaceState(null, '', url.pathname + url.search);
        toast('MAL connected! You can close this tab.', false, true);
      })
      .catch((e) => toast('MAL connection failed: ' + e.message, true));
  }
}

export const isMalConnected = (): boolean => !!store.get('mal_token', null);

registerAccountProvider({
  id: 'mal',
  name: 'MyAnimeList',
  secretKeys: MAL_SECRET_KEYS,
  isConnected: () => isMalConnected(),
  connect: () => malConnect(),
  disconnect: () => clearMalAuth(),
  onAuthCallback: () => captureCredentials()
});

export const malLimiter = new RateLimiter({
  rate: 60,
  min: 12,
  max: 180,
  burst: 4,
  adaptive: true,
  jitter: true,
  persistKey: 'ala_mal_api_resume_at'
});

const BREAKER_THRESHOLD = 8;
const BREAKER_COOLDOWN_MS = 90e3;

// Tag abort errors with `cancelled: true` so MAL callers and sync loops distinguish cancellation from API faults.
function createMalAbortError(signal?: AbortSignal): Error & { cancelled: boolean } {
  const reason = (signal as { reason?: unknown } | undefined)?.reason;
  const base = reason instanceof Error ? reason : createAbortError(signal);
  const tagged = base as Error & { cancelled?: boolean };
  if (!tagged.cancelled) {
    try {
      tagged.cancelled = true;
    } catch {
      return Object.assign(new Error(base.message), { name: base.name, cancelled: true });
    }
  }
  return tagged as Error & { cancelled: boolean };
}

function rethrowMalAbort(err: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) {
    throw createMalAbortError(signal);
  }
  if (isAbortError(err)) {
    const tagged = err as Error & { cancelled?: boolean };
    if (!tagged.cancelled) {
      try {
        tagged.cancelled = true;
      } catch {
        throw Object.assign(new Error(tagged.message), { name: tagged.name, cancelled: true });
      }
    }
    throw tagged;
  }
  throw err;
}

function sleepMal(ms: number, signal?: AbortSignal): Promise<void> {
  return sleep(ms, signal).catch((err) => rethrowMalAbort(err, signal));
}

// Falls back to global `hooks.checkCancel` only when the caller provided neither `checkCancel` nor `signal`.
function normalizeMalCallOptions(cancelOrOpts?: (() => void) | MalCallOptions): {
  checkFn?: () => void;
  signal?: AbortSignal;
  check: () => void;
} {
  const opts: MalCallOptions | undefined =
    typeof cancelOrOpts === 'function' ? { checkCancel: cancelOrOpts } : cancelOrOpts;
  const hasExplicit = Boolean(opts?.checkCancel || opts?.signal);
  const checkFn = opts?.checkCancel ?? (hasExplicit ? undefined : () => hooks.checkCancel?.());
  const signal = opts?.signal;
  const check = (): void => {
    checkFn?.();
    if (signal?.aborted) throw createMalAbortError(signal);
  };
  return { checkFn, signal, check };
}

/** Circuit breaker pausing MAL writes for 90s after 8 consecutive failures. */
export const breaker = (() => {
  let fails = 0;
  let until = 0;
  let trips = 0;
  return {
    ok() {
      fails = 0;
    },
    fail() {
      if (++fails >= BREAKER_THRESHOLD && Date.now() >= until) {
        fails = 0;
        trips++;
        until = Date.now() + BREAKER_COOLDOWN_MS;
        log(`⚠ ${BREAKER_THRESHOLD} consecutive MAL failures — pausing writes for ${BREAKER_COOLDOWN_MS / 1000}s.`);
      }
    },
    async wait(cancelOrOpts?: (() => void) | MalCallOptions) {
      const { check, signal } = normalizeMalCallOptions(cancelOrOpts);
      while (Date.now() < until) {
        check();
        await sleepMal(Math.min(1000, until - Date.now()), signal);
      }
      check();
    },
    get trips() {
      return trips;
    },
    reset() {
      fails = 0;
      until = 0;
      trips = 0;
    }
  };
})();

export class MalError extends Error {
  status: number;
  html: boolean;
  constructor(what: string, res: any) {
    super(`${what} ${res.status}: ${String(res.responseText || 'request failed').slice(0, 200)}`);
    this.status = res.status;
    this.html = /^\s*</.test(res.responseText || '');
  }
}

/**
 * Parses an HTTP `Retry-After` header (seconds or HTTP-date), clamped to `[1000, 120000]` ms.
 *
 * @param headers Raw response headers string.
 * @param fallback Delay in milliseconds when the header is missing or unparseable.
 * @returns Clamped wait duration in milliseconds.
 */
export function parseRetryAfterMs(headers: string, fallback: number): number {
  const m = String(headers || '').match(/retry-after:\s*([^\r\n]+)/i);
  if (!m) return fallback;
  const raw = m[1].trim();
  if (!raw) return fallback;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(1000, Math.min(secs * 1000, 120000));
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(1000, Math.min(date - Date.now(), 120000)) : fallback;
}

/**
 * Detects HTTP 429 or Cloudflare/HTML 403 challenge pages as rate-limiting responses.
 *
 * @param res GM HTTP response object.
 * @returns `true` if the response indicates rate limiting or a challenge page.
 */
export const looksLimited = (res: any): boolean =>
  res.status === 429 || (res.status === 403 && /^\s*</.test(res.responseText || ''));

const backoff = (attempt: number) => Math.min(30000, 1000 * 2 ** attempt) * (0.8 + Math.random() * 0.4);

async function malRequestWithToken(
  {
    method = 'GET',
    url,
    data,
    headers = {},
    timeout = 30000
  }: { method?: string; url: string; data?: any; headers?: any; timeout?: number },
  cancelOrOpts?: (() => void) | MalCallOptions,
  failedToken?: string,
  onTokenResolved?: () => void
): Promise<{ res: any; token: string }> {
  const { check, signal } = normalizeMalCallOptions(cancelOrOpts);
  await malLimiter.acquire({ check, signal }).catch((err) => rethrowMalAbort(err, signal));
  check();
  const token = await raceWithSignal(malEnsureToken(failedToken), signal, createMalAbortError);
  check();
  onTokenResolved?.();
  malLog.debug(`MAL ${method} ${url}`, data ? { data } : '');
  const res = await raceWithSignal(
    gm.request(url, { method, data, timeout, headers: { Authorization: `Bearer ${token}`, ...headers } }),
    signal,
    createMalAbortError
  );
  check();
  malLog.debug(`MAL ${method} response: ${res.status} for ${url}`);
  if (looksLimited(res)) malLimiter.limit(parseRetryAfterMs(res.responseHeaders, res.status === 429 ? 5000 : 60000));
  else if (res.status >= 500) malLimiter.limit(2000);
  else if (res.status >= 200 && res.status < 300) malLimiter.success();
  return { res, token };
}

/**
 * Performs a single rate-limited MAL API request with a valid bearer token and updates `malLimiter`.
 * Prefer `malCall()` when automatic 401 refresh and retry handling are needed.
 *
 * @param opts Request configuration (`url`, optional `method`, `data`, `headers`, `timeout`).
 * @param cancelOrOpts Cancellation callback or `{ checkCancel, signal }` options.
 * @returns Raw GM HTTP response.
 */
export async function malRequest(
  opts: { method?: string; url: string; data?: any; headers?: any; timeout?: number },
  cancelOrOpts?: (() => void) | MalCallOptions
): Promise<any> {
  const { res } = await malRequestWithToken(opts, cancelOrOpts);
  return res;
}

/**
 * Executes a MAL API request with automatic 401 single-retry token refresh, rate-limit handling,
 * and exponential backoff on network errors / 5xx responses (without double-sleeping on 429).
 *
 * @param opts Request configuration (`url`, optional `method`, `data`, `headers`, `timeout`).
 * @param retriesOrCallOpts Max retry attempts for network/5xx/429 responses (default `4`), or call options.
 * @param cancelOrOpts Cancellation callback or `{ checkCancel, signal }` options.
 * @returns Raw GM HTTP response for the final attempt.
 */
export function malCall(opts: any, callOpts?: MalCallOptions): Promise<any>;
export function malCall(opts: any, retries?: number, cancelOrOpts?: (() => void) | MalCallOptions): Promise<any>;
export async function malCall(
  opts: any,
  retriesOrCallOpts: number | MalCallOptions = 4,
  cancelOrOpts?: (() => void) | MalCallOptions
): Promise<any> {
  const retries = typeof retriesOrCallOpts === 'number' ? retriesOrCallOpts : 4;
  const effectiveCancel =
    typeof retriesOrCallOpts === 'object' && retriesOrCallOpts !== null ? retriesOrCallOpts : cancelOrOpts;
  const { check, signal } = normalizeMalCallOptions(effectiveCancel);
  const forwardOpts: MalCallOptions = { checkCancel: check, signal };
  let refreshed = false;
  let failedToken: string | undefined;
  let attempt = 0;
  while (true) {
    check();
    let res: any;
    let usedToken = '';
    try {
      const out = await malRequestWithToken(opts, forwardOpts, failedToken, () => {
        // Clear `failedToken` once a token resolves so subsequent network retries reuse the fresh token.
        failedToken = undefined;
      });
      res = out.res;
      usedToken = out.token;
    } catch (e: any) {
      if (e?.auth || e?.cancelled || isAbortError(e) || signal?.aborted || attempt >= retries) throw e;
      await sleepMal(backoff(attempt), signal);
      check();
      attempt++;
      continue;
    }
    if (res.status === 401) {
      if (refreshed) {
        clearMalAuth();
        throw authError('MAL', 'MAL rejected the access token — reconnect MAL.');
      }
      // Refresh once without consuming the network/5xx `attempt` retry budget.
      refreshed = true;
      failedToken = usedToken;
      continue;
    }
    if (!looksLimited(res) && res.status < 500) return res;
    if (attempt >= retries) return res;
    // Rate-limited responses already schedule `malLimiter.limit(...)` inside `malRequestWithToken`.
    if (!looksLimited(res)) {
      check();
      await sleepMal(backoff(attempt), signal);
      check();
    }
    attempt++;
  }
}

export const parseJson = (res: any, what: string): any => {
  try {
    return JSON.parse(res.responseText || '{}');
  } catch (_) {
    throw new Error(`MAL returned invalid JSON for ${what}.`);
  }
};

/**
 * Updates a user's MAL list status (`PUT`), omitting `undefined`/`null` patch fields while keeping `0` and `""`.
 *
 * @param type Media list type (`'ANIME'` or `'MANGA'`).
 * @param malId Target MyAnimeList media ID.
 * @param patch Form fields to send to `my_list_status`.
 * @param opts Optional cancellation controls.
 * @returns Raw GM HTTP response on 2xx success.
 */
export async function malUpdateEntry(
  type: 'ANIME' | 'MANGA',
  malId: number,
  patch: Record<string, any>,
  opts?: MalCallOptions
): Promise<any> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null) body.append(k, String(v));
  }
  const res = await malCall(
    {
      method: 'PUT',
      url: `${MAL_API}/${type === 'ANIME' ? 'anime' : 'manga'}/${malId}/my_list_status`,
      data: body.toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    },
    opts
  );
  if (res.status < 200 || res.status >= 300) throw new MalError('MAL', res);
  return res;
}

/**
 * Deletes a user's MAL list entry (`DELETE`), treating HTTP 404 as already absent.
 *
 * @param type Media list type (`'ANIME'` or `'MANGA'`).
 * @param malId Target MyAnimeList media ID.
 * @param opts Optional cancellation controls.
 * @returns Raw GM HTTP response on 2xx or 404.
 */
export async function malDeleteEntry(type: 'ANIME' | 'MANGA', malId: number, opts?: MalCallOptions): Promise<any> {
  const res = await malCall(
    {
      method: 'DELETE',
      url: `${MAL_API}/${type === 'ANIME' ? 'anime' : 'manga'}/${malId}/my_list_status`
    },
    opts
  );
  if (res.status === 404) return res;
  if (res.status < 200 || res.status >= 300) throw new MalError('MAL delete', res);
  return res;
}

/**
 * Fetches the authenticated MAL user's profile from `/users/@me`.
 *
 * @param opts Optional cancellation controls.
 * @returns Parsed JSON profile payload.
 */
export async function malWhoAmI(opts?: MalCallOptions): Promise<any> {
  const res = await malCall({ url: `${MAL_API}/users/@me` }, opts);
  if (res.status < 200 || res.status >= 300) throw new MalError('MAL profile', res);
  return parseJson(res, 'the profile');
}

/**
 * Paginates through the user's full MAL anime or manga list (up to 100,000 entries).
 *
 * @param type Media list type (`'ANIME'` or `'MANGA'`).
 * @param opts Optional cancellation controls.
 * @returns Map of list status entries keyed by MAL media ID.
 */
export async function malFetchList(type: 'ANIME' | 'MANGA', opts?: MalCallOptions): Promise<Record<number, any>> {
  const MAL_LIST_PAGE_SIZE = 1000;
  const MAL_LIST_MAX = 100000;
  const { check } = normalizeMalCallOptions(opts);
  const anime = type === 'ANIME';
  const fields = anime
    ? 'num_episodes,list_status{status,score,num_episodes_watched,is_rewatching,num_times_rewatched,start_date,finish_date,comments}'
    : 'num_chapters,num_volumes,list_status{status,score,num_chapters_read,num_volumes_read,is_rereading,num_times_reread,start_date,finish_date,comments}';
  const entries: Record<number, any> = {};
  let total = 0;

  for (let offset = 0; offset <= MAL_LIST_MAX; ) {
    check();
    const res = await malCall(
      {
        url: `${MAL_API}/users/@me/${anime ? 'animelist' : 'mangalist'}?fields=${encodeURIComponent(
          fields
        )}&limit=${MAL_LIST_PAGE_SIZE}&offset=${offset}&nsfw=true`,
        timeout: 60000
      },
      6,
      opts
    );
    check();
    if (res.status < 200 || res.status >= 300) throw new MalError('MAL list', res);
    const json = parseJson(res, 'the list');
    const nodes = Array.isArray(json.data) ? json.data : [];
    for (const row of nodes) {
      const id = Number(row?.node?.id);
      if (!(id > 0) || !row.list_status) continue;
      const node = row.node;
      if (!entries[id]) total++;
      entries[id] = {
        ...row.list_status,
        __malTitle: node.title || '',
        __total: Number(anime ? node.num_episodes : node.num_chapters) || 0,
        __totalVolumes: anime ? 0 : Number(node.num_volumes) || 0
      };
    }
    if (total > MAL_LIST_MAX) throw new Error(`MAL list exceeded the ${MAL_LIST_MAX.toLocaleString()}-entry safety limit.`);
    if (!nodes.length || !json.paging?.next) break;
    offset += nodes.length;
  }
  return entries;
}

type SearchCandidate = { id: number; titles: string[]; year: number };
const SEARCH_CACHE_MAX = 1000;
const searchCache = new Map<string, SearchCandidate[]>();
const searchFlights = new Map<string, SharedFlight<SearchCandidate[]>>();

async function fetchSearchCandidates(
  type: 'ANIME' | 'MANGA',
  q: string,
  opts: MalCallOptions
): Promise<SearchCandidate[]> {
  const params = new URLSearchParams({
    q: q.slice(0, 64),
    limit: '10',
    nsfw: 'true',
    fields: 'alternative_titles,start_date'
  });
  const res = await malCall({ url: `${MAL_API}/${type === 'ANIME' ? 'anime' : 'manga'}?${params}` }, 2, opts);
  if (res.status === 400) return [];
  if (res.status < 200 || res.status >= 300) throw new MalError('MAL search', res);
  const json = parseJson(res, 'a search');
  return (Array.isArray(json.data) ? json.data : []).map((r: any) => {
    const n = r?.node || {};
    const alt = n.alternative_titles || {};
    return {
      id: Number(n.id) || 0,
      titles: [n.title, alt.en, alt.ja, ...(alt.synonyms || [])].map(strictTitle).filter(Boolean),
      year: Number(String(n.start_date || '').slice(0, 4)) || 0
    };
  });
}

/**
 * Searches MAL for title candidates with bounded LRU caching (1000 entries) and SharedFlight coalescing
 * so per-caller `AbortSignal` / `checkCancel` cancellations stay isolated.
 *
 * @param key Cache and in-flight coalescing key.
 * @param type Media type (`'ANIME'` or `'MANGA'`).
 * @param q Search query string (truncated to 64 characters by the request builder).
 * @param opts Optional cancellation controls.
 * @returns Candidate entries with normalized titles and start year.
 */
export async function searchCandidates(
  key: string | number,
  type: 'ANIME' | 'MANGA',
  q: string,
  opts?: MalCallOptions
): Promise<SearchCandidate[]> {
  const { check, signal } = normalizeMalCallOptions(opts);
  check();
  const k = String(key);
  if (searchCache.has(k)) {
    return searchCache.get(k)!;
  }

  let flight = searchFlights.get(k);
  if (!flight || flight.controller.signal.aborted) {
    flight = createSharedFlight<SearchCandidate[]>({
      start: (controllerSignal) => {
        const flightOpts: MalCallOptions = {
          checkCancel: () => {
            if (controllerSignal.aborted) throw createMalAbortError(controllerSignal);
          },
          signal: controllerSignal
        };
        return fetchSearchCandidates(type, q, flightOpts).then((cands) => {
          if (!controllerSignal.aborted) {
            if (searchCache.size >= SEARCH_CACHE_MAX) {
              searchCache.delete(searchCache.keys().next().value as string);
            }
            searchCache.set(k, cands);
          }
          return cands;
        });
      },
      onEvict: (evicted) => {
        if (searchFlights.get(k) === evicted) {
          searchFlights.delete(k);
        }
      },
      onSettled: (doneFlight) => {
        if (searchFlights.get(k) === doneFlight) {
          searchFlights.delete(k);
        }
      },
      createAbortError: createMalAbortError
    });
    searchFlights.set(k, flight);
  }

  return flight.wait({ signal, check });
}

/**
 * Matches an AniList entry against MAL search candidates by normalized title and `startYear` (+/- 1 year).
 *
 * @param type Media type (`'ANIME'` or `'MANGA'`).
 * @param entry Normalized AniList entry with `queryTitles`, `titles`, and `startYear`.
 * @param opts Optional cancellation controls.
 * @returns Matched MAL media ID, or `0` when ambiguous or unmatched.
 */
export async function searchMalId(type: 'ANIME' | 'MANGA', entry: any, opts?: MalCallOptions): Promise<number> {
  const { check } = normalizeMalCallOptions(opts);
  check();
  for (const q of (entry.queryTitles as string[]).filter((s) => s.length >= 3).slice(0, 2)) {
    check();
    const cands = await searchCandidates(`${type}:${q}`, type, q, opts);
    check();
    const ok = cands.filter(
      (c: any) =>
        c.id &&
        c.titles.some((t: string) => entry.titles.includes(t)) &&
        (!c.year || !entry.startYear || Math.abs(c.year - entry.startYear) <= 1)
    );
    if (ok.length === 1) return ok[0].id;
    if (ok.length > 1) {
      const exact = ok.filter((c: any) => c.year && c.year === entry.startYear);
      return exact.length === 1 ? exact[0].id : 0;
    }
  }
  return 0;
}
