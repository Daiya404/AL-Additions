import { defineModule } from '../../core/registry';
import { createSharedFlight, type SharedFlight } from '../../utils/flight';
import { createAbortError, isAbortError, sleep } from '../../utils/helpers';
import type { CleanupFn } from '../../types';
import {
  DEFAULT_ANISONGS_CONFIG,
  validateAniSongsConfig,
  getValidAniSongsConfig,
  buildProviderUrl,
  openAniSongsModal,
  type SongProviderPreset,
  type SongParams
} from './anisongModal';

export { DEFAULT_ANISONGS_CONFIG, validateAniSongsConfig, getValidAniSongsConfig, buildProviderUrl };

/** Individual video/variant entry within a multi-version OP/ED theme card. */
export interface ThemeVersionEntry {
  version?: number;
  label: string;
  songTitle?: string;
  episodes?: string;
  notes?: string;
  url: string | null;
}

/** Normalized OP or ED theme song entry displayed in the AniSongs section. */
export interface SongEntry {
  sequence: number;
  name: string;
  url: string | null;
  versions?: ThemeVersionEntry[];
  title?: string;
  title_romaji?: string;
  title_jp?: string;
  artists?: string[];
  type?: 'OP' | 'ED';
  animeName?: string;
  animeRomaji?: string;
  animeEn?: string;
  animeJp?: string;
  year?: string | number;
  season?: string;
  eps?: string;
  /** Verified direct streaming URLs keyed by AnimeThemes resource site (e.g. `SPOTIFY`, `YOUTUBE`). */
  resources?: Record<string, string>;
}

/** Grouped opening and ending themes for a single anime. */
export interface ThemesGroup {
  OP: SongEntry[];
  ED: SongEntry[];
}

interface AnimeThemesCacheEntry {
  expires: number;
  data: ThemesGroup;
}

interface AnisongsState {
  id: string;
  themes: ThemesGroup | null;
  busy: boolean;
}

/** Anime-level title/season metadata passed into theme parsing for provider URL substitution. */
export interface AnimeMetaInfo {
  animeName: string;
  animeRomaji: string;
  animeEn: string;
  animeJp: string;
  year: string | number;
  season: string;
}

const str = (v: any): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Exact preset-ID to AnimeThemes resource-site mapping for direct track/video links.
 * Theme-search presets (`youtube_theme`, `youtube_jp`) are intentionally omitted so they still build search queries.
 */
export const DIRECT_SITE_MAP: Record<string, string> = {
  spotify: 'SPOTIFY',
  youtube: 'YOUTUBE',
  youtube_music: 'YOUTUBE_MUSIC',
  apple_music: 'APPLE_MUSIC'
};

/**
 * Resolves a provider action link, preferring a verified direct resource URL when the preset ID strictly matches.
 * @param preset Provider shortcut definition.
 * @param song Normalized theme song entry.
 * @param groupType Theme slot category (`OP` or `ED`).
 * @returns Resolved URL and whether it is a direct streaming link.
 */
export function resolveProviderLink(
  preset: SongProviderPreset,
  song: SongEntry,
  groupType: 'OP' | 'ED'
): { url: string; isDirect: boolean } {
  const directSite = DIRECT_SITE_MAP[preset.id];
  const rawDirect = directSite && song.resources ? song.resources[directSite] : null;
  const directUrl = typeof rawDirect === 'string' ? rawDirect.trim() : '';
  if (directUrl && /^https?:\/\//i.test(directUrl)) {
    return { url: directUrl, isDirect: true };
  }
  const params = extractSongParams(song, groupType);
  return { url: buildProviderUrl(preset.url, params), isDirect: false };
}

/**
 * Picks the best playable HTTP(S) video URL across theme entries, preferring `WEB` encodes over `BD`/other sources.
 * @param entries Raw AnimeThemes entry objects containing video lists.
 * @returns Preferred video URL, or `null` if none are valid HTTP(S) links.
 */
export function pickVideo(entries: any[]): string | null {
  let fallback: string | null = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const rawVideos = entry?.videos;
    const videos = Array.isArray(rawVideos?.nodes)
      ? rawVideos.nodes
      : Array.isArray(rawVideos)
      ? rawVideos
      : [];
    for (const video of videos) {
      const link = str(video?.link);
      if (!/^https?:\/\//i.test(link)) continue;
      if (str(video?.source).toUpperCase() === 'WEB') return link;
      fallback = fallback || link;
    }
  }
  return fallback;
}

const PERFORMER_ROLES = new Set(['PERFORMANCE', 'FEATURING']);
const relevanceOf = (v: any): number =>
  v != null && Number.isFinite(Number(v)) ? Number(v) : Number.MAX_SAFE_INTEGER;

/**
 * Extracts performer credits from AnimeThemes `staff` (filtering out non-performer roles like
 * Arrangement/Lyrics, ordering by `relevance`, deduplicating repeated band credits across members,
 * and formatting `feat.` credits) with a fallback to legacy `song.artists`.
 * @param song Raw AnimeThemes song object.
 * @returns Deduplicated artist names and formatted display credit string.
 */
function extractSongArtists(song: any): { artists: string[]; credit: string } {
  const mainArtists: string[] = [];
  const featArtists: string[] = [];
  const seen = new Set<string>();

  if (Array.isArray(song?.staff)) {
    const sorted = [...song.staff].sort((a: any, b: any) => relevanceOf(a?.relevance) - relevanceOf(b?.relevance));
    for (const s of sorted) {
      const role = str(s?.role).toUpperCase();
      if (role && !PERFORMER_ROLES.has(role)) continue;
      const name = str(s?.as || s?.alias || s?.artist?.name?.main || s?.artist?.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (role === 'FEATURING') featArtists.push(name);
      else mainArtists.push(name);
    }
  } else if (Array.isArray(song?.artists)) {
    for (const a of song.artists) {
      const name = str(a?.name);
      if (name && !seen.has(name)) {
        seen.add(name);
        mainArtists.push(name);
      }
    }
  }

  const artists = [...mainArtists, ...featArtists];
  const credit =
    mainArtists.length && featArtists.length
      ? `${mainArtists.join(', ')} feat. ${featArtists.join(', ')}`
      : artists.join(', ');
  return { artists, credit };
}

function firstEpisodeNum(eps?: string): number {
  const m = (eps || '').match(/\d+/);
  return m ? Number(m[0]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Deduplicates and numerically sorts comma-separated episode segments (e.g., `"10, 2, 1-3"` -> `"1-3, 2, 10"`).
 * @param raw Comma-separated episode numbers or ranges.
 * @returns Deduplicated, sorted episode string.
 */
export function sortEpisodes(raw: string): string {
  const seen = new Set<string>();
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => {
      if (!p || seen.has(p)) return false;
      seen.add(p);
      return true;
    });
  if (parts.length <= 1) return parts[0] || '';
  parts.sort((a, b) => firstEpisodeNum(a) - firstEpisodeNum(b) || a.localeCompare(b));
  return parts.join(', ');
}

/**
 * Formats an episode range string as `(ep N)` for single episodes or `(eps ...)` for ranges/lists.
 * @param eps Episode number or range string.
 * @returns Formatted parenthetical tag, or an empty string when `eps` is empty.
 */
export function formatEpsTag(eps: string): string {
  if (!eps) return '';
  return `(${/[-,]/.test(eps) ? 'eps' : 'ep'} ${eps})`;
}

const LANGUAGE_GROUP_RE = /\b(english|dub(?:bed)?|spanish|french|german|italian|portuguese|korean|chinese|castilian|latin)\b/i;

function cleanGroupName(group: string): string {
  return group.replace(/\s+Version\b/i, '').trim();
}

const normTitle = (s: string): string => s.trim().toLowerCase();

interface RawParsedTheme {
  type: 'OP' | 'ED';
  rawSequence: number | null;
  sequence: number;
  title: string;
  titleJp?: string;
  artists: string[];
  artistCredit: string;
  groupName: string;
  entries: ThemeVersionEntry[];
  resources?: Record<string, string>;
}

function extractRawTheme(theme: any): RawParsedTheme | null {
  const songTitle = str(theme?.song?.title?.romaji || theme?.song?.title);
  if (!songTitle) return null;

  const rawSeqVal =
    theme?.sequence != null && Number.isFinite(Number(theme.sequence)) ? Math.floor(Number(theme.sequence)) : null;
  const rawSequence = rawSeqVal != null && rawSeqVal >= 1 ? rawSeqVal : null;
  const sequence = rawSequence ?? 1;

  const { artists, credit: artistCredit } = extractSongArtists(theme?.song);

  const entriesList = Array.isArray(theme?.entries)
    ? theme.entries
    : Array.isArray(theme?.animethemeentries)
    ? theme.animethemeentries
    : [];

  const sortedEntries = [...entriesList].sort((a: any, b: any) => {
    const va = a?.version != null && Number.isFinite(Number(a.version)) ? Number(a.version) : 1;
    const vb = b?.version != null && Number.isFinite(Number(b.version)) ? Number(b.version) : 1;
    if (va !== vb) return va - vb;
    return firstEpisodeNum(str(a?.episodes)) - firstEpisodeNum(str(b?.episodes));
  });

  const entries: ThemeVersionEntry[] = sortedEntries.map((e: any, idx: number) => {
    const vNum = e?.version != null && Number.isFinite(Number(e.version)) ? Math.floor(Number(e.version)) : idx + 1;
    const ep = sortEpisodes(str(e?.episodes));
    const notes = str(e?.notes);
    return {
      version: vNum,
      label: `v${vNum}`,
      ...(ep ? { episodes: ep } : {}),
      ...(notes ? { notes } : {}),
      url: pickVideo([e])
    };
  });

  const groupName = typeof theme?.group === 'object' && theme?.group !== null ? str(theme.group.name) : str(theme?.group);
  const type = str(theme?.type).toUpperCase() === 'ED' ? 'ED' : 'OP';
  const nativeTitle = str(theme?.song?.title?.native);
  const hasJp = !!nativeTitle || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(songTitle);

  const resourcesList = Array.isArray(theme?.song?.resources?.nodes) ? theme.song.resources.nodes : [];
  const resources: Record<string, string> = {};
  for (const r of resourcesList) {
    const site = str(r?.site).toUpperCase();
    const link = typeof r?.link === 'string' ? r.link.trim() : '';
    if (site && /^https?:\/\//i.test(link)) resources[site] = link;
  }

  return {
    type,
    rawSequence,
    sequence,
    title: songTitle,
    titleJp: nativeTitle || (hasJp ? songTitle : undefined),
    artists,
    artistCredit,
    groupName,
    entries,
    resources: Object.keys(resources).length ? resources : undefined
  };
}

/**
 * Combines a bucket of same-slot themes (e.g. original + dub/language variants) into a single
 * `SongEntry`, ordering ungrouped entries first and generating version labels when multiple variants exist.
 * @param bucket Parsed theme variants belonging to the same slot.
 * @param meta Anime-level title and season metadata for URL substitution.
 * @returns Combined `SongEntry`.
 */
function buildSongEntry(bucket: RawParsedTheme[], meta: AnimeMetaInfo): SongEntry {
  const ordered = [...bucket].sort((a, b) => {
    const ag = a.groupName ? 1 : 0;
    const bg = b.groupName ? 1 : 0;
    if (ag !== bg) return ag - bg;
    return a.groupName.localeCompare(b.groupName);
  });
  const primary = ordered[0];
  const merged = ordered.length > 1;

  let versions: ThemeVersionEntry[];
  if (!merged) {
    versions = primary.entries;
  } else {
    const hasLanguageSibling = ordered.some((t) => t.groupName && LANGUAGE_GROUP_RE.test(t.groupName));
    versions = [];
    for (const sub of ordered) {
      const grpLabel = sub.groupName
        ? cleanGroupName(sub.groupName)
        : hasLanguageSibling
        ? 'Japanese'
        : 'Original';
      const subSongDiffers = normTitle(sub.title) !== normTitle(primary.title);
      const subEntries = sub.entries.length ? sub.entries : [{ version: 1, label: 'v1', url: null }];
      const multiInSub = subEntries.length > 1;
      for (const e of subEntries) {
        versions.push({
          version: e.version,
          label: multiInSub ? `${grpLabel} v${e.version}` : grpLabel,
          ...(subSongDiffers ? { songTitle: sub.title } : {}),
          ...(e.episodes ? { episodes: e.episodes } : {}),
          ...(e.notes ? { notes: e.notes } : {}),
          url: e.url
        });
      }
    }
  }

  const multiVersion = versions.length > 1;
  const eps = sortEpisodes(versions.map((v) => v.episodes).filter(Boolean).join(', '));
  const epsSuffix = !multiVersion && eps ? ` ${formatEpsTag(eps)}` : '';
  const singleGroupTag = !merged && primary.groupName ? ` (${cleanGroupName(primary.groupName)})` : '';

  return {
    sequence: primary.sequence,
    title: primary.title,
    title_romaji: primary.title,
    title_jp: primary.titleJp,
    artists: primary.artists,
    type: primary.type,
    animeName: meta.animeName,
    animeRomaji: meta.animeRomaji,
    animeEn: meta.animeEn,
    animeJp: meta.animeJp,
    year: meta.year,
    season: meta.season,
    eps: eps || undefined,
    ...(multiVersion ? { versions } : {}),
    resources: primary.resources,
    name:
      `${primary.sequence}. "${primary.title}"` +
      (primary.artistCredit ? ` by ${primary.artistCredit}` : '') +
      epsSuffix +
      singleGroupTag,
    url: versions.find((v) => v.url)?.url || null
  };
}

/**
 * Parses a single AnimeThemes theme object into a `SongEntry`.
 * @param theme Raw AnimeThemes theme object.
 * @param meta Anime-level title and season metadata for URL substitution.
 * @returns Parsed `SongEntry`, or `null` if it lacks a title.
 */
export function parseTheme(theme: any, meta: AnimeMetaInfo): SongEntry | null {
  const raw = extractRawTheme(theme);
  return raw ? buildSongEntry([raw], meta) : null;
}

/**
 * Groups raw AnimeThemes entries into sorted `OP` and `ED` lists.
 * Themes with a numeric `sequence` merge by sequence number; unnumbered (`sequence: null`)
 * themes only merge when a grouped dub/variant matches an existing unnumbered song title.
 * @param anime Raw AnimeThemes anime payload.
 * @param meta Anime-level title and season metadata for URL substitution.
 * @returns Grouped and sorted opening and ending song entries.
 */
export function groupThemes(anime: any, meta: AnimeMetaInfo): ThemesGroup {
  const out: ThemesGroup = { OP: [], ED: [] };
  const themeList = Array.isArray(anime?.themes)
    ? anime.themes
    : Array.isArray(anime?.animethemes)
    ? anime.animethemes
    : [];

  const buckets: Record<'OP' | 'ED', Map<string, RawParsedTheme[]>> = {
    OP: new Map(),
    ED: new Map()
  };
  let anonIdx = 0;

  for (const theme of themeList) {
    const raw = extractRawTheme(theme);
    if (!raw) continue;
    const map = buckets[raw.type];
    let key: string;
    if (raw.rawSequence != null) {
      key = `seq:${raw.rawSequence}`;
    } else if (raw.groupName) {
      const target = [...map.entries()].find(
        ([k, items]) => k.startsWith('anon:') && normTitle(items[0].title) === normTitle(raw.title)
      );
      key = target ? target[0] : `anon:${anonIdx++}`;
    } else {
      key = `anon:${anonIdx++}`;
    }
    const list = map.get(key) || [];
    list.push(raw);
    map.set(key, list);
  }

  for (const type of ['OP', 'ED'] as const) {
    for (const bucket of buckets[type].values()) {
      out[type].push(buildSongEntry(bucket, meta));
    }
    out[type].sort((a, b) => a.sequence - b.sequence || a.name.localeCompare(b.name));
  }

  return out;
}

const COLLAPSE_FALLBACK_MS = 260;

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

interface ActivePlayer {
  wrap: HTMLDivElement;
  video: HTMLVideoElement;
  row: HTMLElement | null;
}

// Tracks detach callbacks for closing collapsible players so rapid re-clicks can revive them mid-transition.
const cancelClosingMap = new WeakMap<HTMLElement, () => void>();

/**
 * Builds the animated grid-collapsible `<video>` wrapper with click propagation stopped on the player.
 * @param videoUrl Direct video source URL.
 * @returns Wrapper element and inner `<video>` element.
 */
function createCollapsibleVideo(videoUrl: string): { wrap: HTMLDivElement; video: HTMLVideoElement } {
  const wrap = document.createElement('div');
  wrap.className = 'daiya-anisong-collapsible';

  const inner = document.createElement('div');
  inner.className = 'daiya-anisong-collapsible-inner';

  const pad = document.createElement('div');
  pad.className = 'daiya-anisong-video-pad';

  const video = document.createElement('video');
  video.controls = true;
  video.preload = 'none';
  video.volume = 0.4;
  video.src = videoUrl;
  video.addEventListener('click', (ev) => ev.stopPropagation());

  pad.appendChild(video);
  inner.appendChild(pad);
  wrap.appendChild(inner);
  return { wrap, video };
}

type TimeoutFn = (fn: () => void, ms: number) => CleanupFn;

function scheduleFallback(fn: () => void, ms: number, timeout?: TimeoutFn): CleanupFn {
  if (timeout) return timeout(fn, ms);
  let cancelled = false;
  void sleep(ms).then(() => {
    if (!cancelled) fn();
  });
  return () => {
    cancelled = true;
  };
}

/**
 * Renders a single OP/ED card with optional provider shortcut links and inline collapsible video playback.
 * Multi-version songs expand per-version rows; single-version songs toggle directly from the card header.
 * @param song Song entry to render.
 * @param activePresets Enabled provider shortcut definitions.
 * @param groupType Theme slot category (`OP` or `ED`).
 * @param timeout Optional managed timeout scheduler for collapse transitions.
 * @returns Card element ready to append to a song group.
 */
export function createSongCard(
  song: SongEntry,
  activePresets: SongProviderPreset[],
  groupType: 'OP' | 'ED',
  timeout?: TimeoutFn
): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'daiya-anisong-entry';

  const header = document.createElement('div');
  header.className = 'daiya-anisong-header';

  const titleSpan = document.createElement('span');
  titleSpan.className = 'daiya-anisong-title';
  titleSpan.textContent = song.name;
  header.appendChild(titleSpan);

  if (activePresets.length) {
    const actions = document.createElement('div');
    actions.className = 'daiya-anisong-actions';

    activePresets.forEach((p) => {
      if (!p || !p.url) return;
      const a = document.createElement('a');
      a.className = 'daiya-anisong-link';
      const { url, isDirect } = resolveProviderLink(p, song, groupType);
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = isDirect ? `Listen on ${p.name}` : `Search on ${p.name}`;
      a.addEventListener('click', (ev) => ev.stopPropagation());

      const img = document.createElement('img');
      img.className = 'daiya-anisong-icon';
      img.src = p.icon;
      img.alt = p.name;
      img.onerror = () => {
        img.src = 'https://www.google.com/s2/favicons?domain=youtube.com&sz=32';
      };
      a.appendChild(img);
      actions.appendChild(a);
    });

    header.appendChild(actions);
  }

  el.appendChild(header);

  let active: ActivePlayer | null = null;
  const closingByRow = new Map<HTMLElement | null, ActivePlayer>();

  function closePlayer(player: ActivePlayer): void {
    player.video.pause?.();
    player.row?.classList.remove('is-active');
    if (prefersReducedMotion()) {
      player.wrap.remove();
      return;
    }

    closingByRow.set(player.row, player);
    player.wrap.classList.remove('is-open');

    let done = false;
    let cancelTimer: CleanupFn = () => {};
    const detach = () => {
      if (done) return false;
      done = true;
      cancelTimer();
      player.wrap.removeEventListener('transitionend', onEnd);
      cancelClosingMap.delete(player.wrap);
      if (closingByRow.get(player.row) === player) closingByRow.delete(player.row);
      return true;
    };
    const finish = () => {
      if (detach()) player.wrap.remove();
    };
    const onEnd = (e: TransitionEvent) => {
      if (e.target === player.wrap && e.propertyName === 'grid-template-rows') finish();
    };
    cancelTimer = scheduleFallback(finish, COLLAPSE_FALLBACK_MS, timeout);
    player.wrap.addEventListener('transitionend', onEnd);
    cancelClosingMap.set(player.wrap, detach);
  }

  function toggleVideo(videoUrl: string, row: HTMLElement | null): void {
    const prev = active;
    if (prev && prev.row === row) {
      active = null;
      closePlayer(prev);
      return;
    }

    const reduced = prefersReducedMotion();
    const revived = closingByRow.get(row) || null;
    let next: ActivePlayer;

    if (revived) {
      cancelClosingMap.get(revived.wrap)?.();
      next = revived;
    } else {
      const { wrap, video } = createCollapsibleVideo(videoUrl);
      next = { wrap, video, row };
      if (row) row.insertAdjacentElement('afterend', next.wrap);
      else el.appendChild(next.wrap);
      // Force layout before adding is-open so the CSS grid-template-rows transition animates from 0fr.
      if (!reduced) void next.wrap.offsetHeight;
    }

    if (prev) closePlayer(prev);

    active = next;
    row?.classList.add('is-active');
    next.wrap.classList.add('is-open');
    Promise.resolve(next.video.play?.()).catch(() => {});
  }

  const versions = Array.isArray(song.versions) && song.versions.length > 1 ? song.versions : null;
  if (versions) {
    el.classList.add('has-versions');
    const list = document.createElement('div');
    list.className = 'daiya-anisongs-versions';

    versions.forEach((v) => {
      const row = document.createElement('div');
      row.className = 'daiya-anisong-version';

      const badge = document.createElement('span');
      badge.className = 'daiya-anisong-version-tag';
      badge.textContent = v.label || (v.version != null ? `v${v.version}` : '');
      row.appendChild(badge);

      const metaParts: string[] = [];
      if (v.songTitle) metaParts.push(`"${v.songTitle}"`);
      if (v.episodes) metaParts.push(formatEpsTag(v.episodes));
      if (v.notes) metaParts.push(`— ${v.notes}`);
      if (metaParts.length) {
        const info = document.createElement('span');
        info.className = 'daiya-anisong-version-meta';
        info.textContent = metaParts.join(' ');
        row.appendChild(info);
      }

      if (v.url) {
        const verUrl = v.url;
        row.classList.add('has-video');
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.addEventListener('click', (e) => {
          if (e.target instanceof HTMLVideoElement) return;
          toggleVideo(verUrl, row);
        });
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleVideo(verUrl, row);
          }
        });
      }

      list.appendChild(row);
    });

    el.appendChild(list);
    return el;
  }

  const url = song.url;
  if (!url) return el;

  el.classList.add('has-video');
  header.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('.daiya-anisong-actions')) return;
    if (e.target instanceof HTMLVideoElement) return;
    toggleVideo(url, null);
  });

  return el;
}

const INITIAL_VISIBLE_SONGS = 5;

function getDocumentHeight(): number {
  if (typeof document === 'undefined') return 0;
  return Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0);
}

/**
 * Adjusts `window.scrollY` frame-by-frame while "Show less" collapses above-the-fold cards so
 * the toggle button remains under the user's cursor/viewport. Stops on user wheel/touch or disconnect.
 * @param anchor Button or element to keep anchored in the viewport.
 * @param collapsible Collapsing container driving the height reduction.
 * @param startScrollY Initial `window.scrollY` before collapse starts.
 * @param startDocHeight Initial document height before collapse starts.
 * @param startAnchorDocTop Initial document-relative top offset of `anchor`.
 * @param listen Optional managed event listener registrar for wheel/touch cancel hooks.
 * @param timeout Optional managed timeout scheduler for the collapse fallback.
 * @param onCleanup Optional cleanup registrar for stopping early on unmount.
 * @param raf Optional managed animation frame scheduler.
 * @param onFinish Optional callback invoked once tracking stops.
 * @returns Stop function to cancel scroll tracking manually.
 */
function followElementWhileCollapsing(
  anchor: HTMLElement,
  collapsible: HTMLElement,
  startScrollY: number,
  startDocHeight: number,
  startAnchorDocTop: number,
  listen?: (target: EventTarget, type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => () => void,
  timeout?: TimeoutFn,
  onCleanup?: (fn: CleanupFn) => void,
  raf?: (fn: FrameRequestCallback) => CleanupFn,
  onFinish?: () => void
): () => void {
  if (typeof window === 'undefined' || typeof window.scrollBy !== 'function') {
    onFinish?.();
    return () => {};
  }

  const stepScroll = () => {
    const docShrink = Math.max(0, startDocHeight - getDocumentHeight());
    if (docShrink <= 0.5) return;
    const currentAnchorDocTop = anchor.getBoundingClientRect().top + window.scrollY;
    const anchorShift = Math.max(0, startAnchorDocTop - currentAnchorDocTop);
    const follow = Math.min(docShrink, anchorShift);
    const desiredScrollY = Math.max(0, startScrollY - follow);
    const delta = desiredScrollY - window.scrollY;
    if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);
  };

  if (prefersReducedMotion()) {
    stepScroll();
    onFinish?.();
    return () => {};
  }

  let cancelRaf: CleanupFn = () => {};
  let active = true;
  let unlistenWheel = () => {};
  let unlistenTouch = () => {};
  let cancelTimer: CleanupFn = () => {};
  const scheduleFrame = (fn: FrameRequestCallback): CleanupFn => {
    if (raf) return raf(fn);
    const id = requestAnimationFrame(fn);
    return () => cancelAnimationFrame(id);
  };
  const stop = () => {
    if (!active) return;
    active = false;
    cancelRaf();
    cancelRaf = () => {};
    cancelTimer();
    cancelTimer = () => {};
    collapsible.removeEventListener('transitionend', onEnd);
    unlistenWheel();
    unlistenWheel = () => {};
    unlistenTouch();
    unlistenTouch = () => {};
    onFinish?.();
  };
  const onEnd = (e: TransitionEvent) => {
    if (e.target === collapsible && e.propertyName === 'grid-template-rows') {
      stepScroll();
      stop();
    }
  };
  const tick = () => {
    if (!active || !anchor.isConnected || !collapsible.isConnected) {
      stop();
      return;
    }
    stepScroll();
    cancelRaf = scheduleFrame(tick);
  };

  cancelTimer = scheduleFallback(() => {
    stepScroll();
    stop();
  }, COLLAPSE_FALLBACK_MS, timeout);

  collapsible.addEventListener('transitionend', onEnd);
  if (listen) {
    unlistenWheel = listen(window, 'wheel', stop, { passive: true, once: true });
    unlistenTouch = listen(window, 'touchstart', stop, { passive: true, once: true });
  }
  onCleanup?.(stop);
  cancelRaf = scheduleFrame(tick);
  return stop;
}

/**
 * Renders an OP or ED section with up to `INITIAL_VISIBLE_SONGS` visible entries and an animated
 * "Show all / Show less" collapsible drawer for remaining songs.
 * @param title Section heading text.
 * @param songs Ordered song entries for the section.
 * @param activePresets Enabled provider shortcut definitions.
 * @param groupType Theme slot category (`OP` or `ED`).
 * @param listen Optional managed event listener registrar.
 * @param timeout Optional managed timeout scheduler.
 * @param onCleanup Optional cleanup registrar for scroll-follow loops.
 * @param raf Optional managed animation frame scheduler.
 * @returns Rendered song group container.
 */
export function createSongGroup(
  title: string,
  songs: SongEntry[],
  activePresets: SongProviderPreset[],
  groupType: 'OP' | 'ED',
  listen?: (target: EventTarget, type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => () => void,
  timeout?: TimeoutFn,
  onCleanup?: (fn: CleanupFn) => void,
  raf?: (fn: FrameRequestCallback) => CleanupFn
): HTMLDivElement {
  const g = document.createElement('div');
  g.className = 'daiya-anisongs-group';
  const h = document.createElement('h2');
  h.textContent = title;
  g.appendChild(h);

  if (!songs.length) {
    const empty = document.createElement('div');
    empty.className = 'daiya-anisongs-empty';
    empty.textContent = 'No songs to show (つ﹏<)･ﾟ｡';
    g.appendChild(empty);
    return g;
  }

  const initial = songs.slice(0, INITIAL_VISIBLE_SONGS);
  const rest = songs.slice(INITIAL_VISIBLE_SONGS);
  initial.forEach((s) => g.appendChild(createSongCard(s, activePresets, groupType, timeout)));

  if (!rest.length) return g;

  const extraWrap = document.createElement('div');
  extraWrap.className = 'daiya-anisong-collapsible daiya-anisongs-extra';
  const extraInner = document.createElement('div');
  extraInner.className = 'daiya-anisong-collapsible-inner';
  rest.forEach((s) => extraInner.appendChild(createSongCard(s, activePresets, groupType, timeout)));
  extraWrap.appendChild(extraInner);
  g.appendChild(extraWrap);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'daiya-anisongs-toggle';
  const showAllLabel = `Show all (${songs.length})`;
  btn.textContent = showAllLabel;
  btn.setAttribute('aria-expanded', 'false');

  let expanded = false;
  let stopFollow: (() => void) | null = null;
  let cleanupRegistered = false;
  const stopCurrentFollow = () => {
    stopFollow?.();
    stopFollow = null;
  };
  btn.addEventListener('click', () => {
    stopCurrentFollow();
    const startScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    const startDocHeight = getDocumentHeight();
    const startBtnDocTop = btn.getBoundingClientRect().top + startScrollY;
    expanded = !expanded;
    if (!expanded) {
      extraWrap.querySelectorAll('video').forEach((v) => v.pause?.());
    }
    extraWrap.classList.toggle('is-open', expanded);
    btn.textContent = expanded ? 'Show less' : showAllLabel;
    btn.setAttribute('aria-expanded', String(expanded));
    if (!expanded) {
      if (!cleanupRegistered && onCleanup) {
        cleanupRegistered = true;
        onCleanup(stopCurrentFollow);
      }
      stopFollow = followElementWhileCollapsing(
        btn,
        extraWrap,
        startScrollY,
        startDocHeight,
        startBtnDocTop,
        listen,
        timeout,
        undefined,
        raf,
        () => {
          stopFollow = null;
        }
      );
    }
  });

  g.appendChild(btn);
  return g;
}

/**
 * Extracts `SongParams` from a `SongEntry` for provider URL substitution.
 * Includes regex parsing on `song.name` as a fallback for legacy cached entries lacking structured fields.
 * @param song Song entry to read fields from.
 * @param groupType Fallback theme slot category when `song.type` is missing. Defaults to `'OP'`.
 * @returns Normalized placeholder values for `buildProviderUrl`.
 */
export function extractSongParams(song: SongEntry, groupType: 'OP' | 'ED' = 'OP'): SongParams {
  let title = (song.title || '').trim();
  if (!title) {
    const m = song.name.match(/"([^"]+)"/);
    title = m ? m[1].trim() : song.name.replace(/^\d+\.\s*/, '').trim();
  }

  let artist = '';
  if (Array.isArray(song.artists) && song.artists.length) {
    artist = song.artists.filter(Boolean).join(' ');
  } else if (typeof (song as any).artist === 'string') {
    artist = (song as any).artist.trim();
  } else {
    const m = song.name.match(/ by ([^(]+)/i);
    if (m) artist = m[1].trim();
  }

  const anime =
    (song.animeName || '').trim() ||
    document.querySelector('.header h1')?.textContent?.trim() ||
    document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim() ||
    '';

  const type = song.type === 'ED' || groupType === 'ED' ? 'ED' : 'OP';
  const number = Number.isFinite(song.sequence) && song.sequence >= 1 ? Math.floor(song.sequence) : 1;

  return {
    title,
    title_romaji: song.title_romaji || title,
    title_jp: song.title_jp || title,
    artist,
    artists: Array.isArray(song.artists) && song.artists.length ? song.artists.join(', ') : artist,
    anime,
    anime_romaji: song.animeRomaji || anime,
    anime_en: song.animeEn || anime,
    anime_jp: song.animeJp || anime,
    year: song.year,
    season: song.season,
    type,
    number,
    eps: song.eps
  };
}

defineModule({
  id: 'aniSongs',
  key: 'aniSongsEnabled',
  section: 'AniList Enhancements',
  layer: 'feature',
  requiresReload: false,
  legacy: ['aniSongsEnabled', 'animeThemeSongsEnabled', 'anisongsEnabled'],
  title: 'Anime Opening & Ending Songs',
  help: 'Show OP/ED theme songs on anime pages.',
  debug: {
    debug: false,
    label: 'AniSongs'
  },
  options: [
    {
      key: 'aniSongsProviders',
      type: 'json',
      def: DEFAULT_ANISONGS_CONFIG,
      title: 'Song Search Providers',
      help: 'Configure search shortcuts (YouTube, Spotify, etc.) and active music services.',
      validate: validateAniSongsConfig,
      editor: openAniSongsModal
    }
  ],
  migrate(m) {
    // @migration(from: "v0.9.1", kind: "cleanup", sunset: "2-3 releases")
    m.legacy.del('daiya_anisongs_cache_v8');
  },
  setup(ctx) {
    const API = 'https://rs.animethemes.moe/graphql';
    const ROOT = ctx.getId('root');
    const TTL = 7 * 86400e3;
    // Shorter TTL when AnimeThemes returns no songs so newly indexed themes appear within 12 hours.
    const EMPTY_TTL = 12 * 3600e3;

    ctx.ownUi(`#${ROOT}`);
    ctx.addStyle(`
      #${ROOT}{width:100%;margin-top:30px}
      #${ROOT} .daiya-anisongs-columns{display:flex;gap:30px;width:100%}
      #${ROOT} .daiya-anisongs-group{flex:1 1 0;min-width:0}
      #${ROOT} h2{margin-top:0}
      #${ROOT} .daiya-anisong-entry{background:rgb(var(--color-foreground));border-radius:4px;padding:8px 10px;font-size:1.3rem;margin-bottom:10px;color:rgb(var(--color-text))}
      #${ROOT} .daiya-anisong-header{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%}
      #${ROOT} .daiya-anisong-title{flex:1 1 auto;min-width:0;word-break:break-word}
      #${ROOT} .daiya-anisong-entry.has-video .daiya-anisong-title{cursor:pointer}
      #${ROOT} .daiya-anisong-entry.has-video .daiya-anisong-title:hover{color:rgb(var(--color-blue));transition:color .15s}
      #${ROOT} .daiya-anisong-actions{display:inline-flex;align-items:center;gap:6px;flex-shrink:0}
      #${ROOT} .daiya-anisong-link{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:4px;background:rgba(var(--color-text-lighter),.08);padding:3px;transition:all .15s;text-decoration:none}
      #${ROOT} .daiya-anisong-link:hover{background:rgba(var(--color-blue),.2);transform:translateY(-1px)}
      #${ROOT} .daiya-anisong-icon{width:16px;height:16px;object-fit:contain;display:block;border-radius:2px}
      #${ROOT} .daiya-anisong-collapsible{display:grid;grid-template-rows:0fr;transition:grid-template-rows .22s cubic-bezier(0.4,0,0.2,1),visibility 0s .22s;visibility:hidden;overflow:hidden;overflow-anchor:none}
      #${ROOT} .daiya-anisong-collapsible.is-open{grid-template-rows:1fr;transition:grid-template-rows .22s cubic-bezier(0.4,0,0.2,1),visibility 0s 0s;visibility:visible}
      #${ROOT} .daiya-anisong-collapsible-inner{min-height:0;overflow:hidden}
      #${ROOT} .daiya-anisong-video-pad{padding-top:10px}
      #${ROOT} .daiya-anisongs-versions .daiya-anisong-video-pad{padding:4px 0 6px}
      #${ROOT} video{display:block;width:100%;max-width:39em;aspect-ratio:16/9;background:#000;border-radius:4px;cursor:auto}
      #${ROOT} .daiya-anisongs-versions{display:flex;flex-direction:column;margin-top:8px;padding-top:6px;border-top:1px solid rgba(var(--color-text-lighter),.15)}
      #${ROOT} .daiya-anisong-version{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 6px;border-radius:4px;font-size:1.2rem;color:rgb(var(--color-text-lighter));transition:color .15s,background .15s}
      #${ROOT} .daiya-anisongs-versions>.daiya-anisong-version~.daiya-anisong-version{margin-top:4px}
      #${ROOT} .daiya-anisong-version-tag{font-weight:700;color:rgb(var(--color-text));white-space:nowrap}
      #${ROOT} .daiya-anisong-version.has-video{cursor:pointer}
      #${ROOT} .daiya-anisong-version.has-video:hover{color:rgb(var(--color-blue));background:rgba(var(--color-blue),.08)}
      #${ROOT} .daiya-anisong-version.has-video:hover .daiya-anisong-version-tag{color:rgb(var(--color-blue))}
      #${ROOT} .daiya-anisong-version.is-active{color:rgb(var(--color-blue));background:rgba(var(--color-blue),.14)}
      #${ROOT} .daiya-anisong-version.is-active .daiya-anisong-version-tag{color:rgb(var(--color-blue))}
      #${ROOT} .daiya-anisongs-toggle{display:block;width:100%;padding:7px 10px;border:0;border-radius:4px;background:rgb(var(--color-foreground));color:rgb(var(--color-text-lighter));font:inherit;font-size:1.2rem;font-weight:600;cursor:pointer;text-align:center;transition:color .15s,background .15s}
      #${ROOT} .daiya-anisongs-toggle:hover{color:rgb(var(--color-blue));background:rgba(var(--color-blue),.1)}
      #${ROOT} .daiya-anisongs-empty{text-align:center;opacity:.7;padding:10px}
      @media (max-width:700px){#${ROOT} .daiya-anisongs-columns{flex-direction:column;gap:10px}}
      @media (prefers-reduced-motion:reduce){#${ROOT} .daiya-anisong-collapsible,#${ROOT} .daiya-anisong-entry.has-video .daiya-anisong-title,#${ROOT} .daiya-anisong-link,#${ROOT} .daiya-anisong-version,#${ROOT} .daiya-anisongs-toggle{transition:none!important}}`
    );

    const cacheStore = ctx.persistent<Record<string, AnimeThemesCacheEntry>>('daiya_anisongs_cache_v8', (d) => {
      for (const id of Object.keys(d)) {
        if (!(Number(d[id]?.expires) > Date.now())) delete d[id];
      }
    });
    const cache = cacheStore.data;

    const atQuery = `query ($id: [Int!]) {
      filterAnimeByExternalSite(site: ANILIST, id: $id) {
        title { romaji native }
        themes {
          type
          sequence
          group { name }
          song {
            title { romaji native }
            staff {
              role
              relevance
              alias
              as
              artist {
                name { main }
              }
            }
            resources {
              nodes {
                site
                link
              }
            }
          }
          entries {
            episodes
            version
            notes
            videos {
              nodes {
                link
                source
                basename
              }
            }
          }
        }
      }
    }`;

    let disposed = false;
    const inFlight = new Map<string, SharedFlight<ThemesGroup>>();

    const loadThemes = (id: string | number, signal?: AbortSignal): Promise<ThemesGroup> => {
      const key = String(id);
      const hit = cache[key];
      if (hit && hit.expires > Date.now()) {
        if (signal?.aborted) return Promise.reject(createAbortError(signal));
        return Promise.resolve(hit.data);
      }

      const alQuery = `query ($id: Int, $type: MediaType) {
        Media(id: $id, type: $type) {
          title { userPreferred english romaji native }
          seasonYear
          season
        }
      }`;

      let flight = inFlight.get(key);
      if (!flight) {
        flight = createSharedFlight<ThemesGroup>({
          start: async (flightSignal) => {
            const [themesRes, alRes] = await Promise.allSettled([
              ctx.http.json(API, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'User-Agent': 'AL-Additions'
                },
                data: JSON.stringify({
                  query: atQuery,
                  variables: { id: [Number(id)] }
                }),
                signal: flightSignal
              }),
              ctx.api.query(alQuery, { id: Number(id), type: 'ANIME' }, { signal: flightSignal })
            ]);

            if (flightSignal.aborted || disposed) {
              throw createAbortError(flightSignal);
            }

            if (themesRes.status === 'rejected') throw themesRes.reason;
            if (alRes.status === 'rejected' && isAbortError(alRes.reason)) {
              throw alRes.reason;
            }

            const result = themesRes.value;
            if (
              Array.isArray(result?.errors) &&
              result.errors.length &&
              !Array.isArray(result?.data?.filterAnimeByExternalSite)
            ) {
              throw new Error(String(result.errors[0]?.message || 'AnimeThemes GraphQL error'));
            }

            const alOk = alRes.status === 'fulfilled';
            const alMedia = alOk ? alRes.value?.Media : null;
            const rawAnime = Array.isArray(result?.data?.filterAnimeByExternalSite)
              ? result.data.filterAnimeByExternalSite[0]
              : null;

            const animeName =
              str(alMedia?.title?.userPreferred) ||
              str(rawAnime?.title?.romaji) ||
              str(rawAnime?.name) ||
              document.querySelector('.header h1')?.textContent?.trim() ||
              '';

            const meta: AnimeMetaInfo = {
              animeName,
              animeRomaji: str(alMedia?.title?.romaji) || str(rawAnime?.title?.romaji) || str(rawAnime?.name) || animeName,
              animeEn: str(alMedia?.title?.english) || animeName,
              animeJp: str(alMedia?.title?.native) || str(rawAnime?.title?.native) || '',
              year: alMedia?.seasonYear || rawAnime?.year || '',
              season: alMedia?.season || rawAnime?.season || ''
            };

            const data = groupThemes(rawAnime, meta);
            // Skip 7-day caching if AniList metadata failed so fallback titles/years aren't persisted long-term.
            if (!disposed && !flightSignal.aborted && alOk) {
              const empty = !data.OP.length && !data.ED.length;
              cache[key] = { expires: Date.now() + (empty ? EMPTY_TTL : TTL), data };
              cacheStore.save();
            }
            return data;
          },
          onEvict: (f) => {
            if (inFlight.get(key) === f) inFlight.delete(key);
          },
          onSettled: (f) => {
            if (inFlight.get(key) === f) inFlight.delete(key);
          }
        });
        inFlight.set(key, flight);
      }

      return flight.wait({
        signal,
        check: () => {
          if (disposed) throw createAbortError(signal);
        }
      });
    };

    function buildRoot(
      state: { id: string; themes: ThemesGroup },
      listen: typeof ctx.listen,
      timeout: typeof ctx.timeout,
      onCleanup: typeof ctx.onCleanup,
      raf: typeof ctx.raf
    ): HTMLElement {
      const config = getValidAniSongsConfig(ctx.get('aniSongsProviders'));
      const presetMap = new Map<string, SongProviderPreset>();
      config.presets.forEach((p) => presetMap.set(p.id, p));
      const activePresets = config.active.map((id) => presetMap.get(id)).filter(Boolean) as SongProviderPreset[];

      const root = document.createElement('section');
      root.id = ROOT;
      root.dataset.animeId = state.id;
      const cols = document.createElement('div');
      cols.className = 'daiya-anisongs-columns';
      cols.append(
        createSongGroup('Openings', state.themes.OP, activePresets, 'OP', listen, timeout, onCleanup, raf),
        createSongGroup('Endings', state.themes.ED, activePresets, 'ED', listen, timeout, onCleanup, raf)
      );
      root.appendChild(cols);
      return root;
    }

    // Per-anime 30s cooldown after fetch errors to avoid hammering AnimeThemes on rapid route re-entry.
    let backoff = { id: null as string | null, until: 0 };

    ctx.onRoute(/^\/anime\/(\d+)(?:\/|$)/, async (rc) => {
      const id = rc.match![1];
      if (backoff.id === id && Date.now() < backoff.until) return;
      document.getElementById(ROOT)?.remove();
      const mine: AnisongsState = { id, themes: null, busy: true };
      try {
        const themes = await loadThemes(id, rc.signal);
        if (rc.signal.aborted) return;
        if (!themes.OP.length && !themes.ED.length) return;
        mine.themes = themes;
        const overview = await rc.waitForSelector('.overview', 10000);
        if (rc.signal.aborted || !overview) return;
        let mountCleanups: CleanupFn[] = [];
        rc.mount({
          id: 'root',
          anchor: '.overview',
          position: 'beforeend',
          ownUi: true,
          create: () => {
            // Run previous mount cleanups (e.g. scroll-follow rAF loops) if rc.mount re-creates the node.
            for (const fn of mountCleanups.splice(0)) fn();
            document.getElementById(ROOT)?.remove();
            return buildRoot(
              mine as { id: string; themes: ThemesGroup },
              rc.listen,
              rc.timeout,
              (fn) => mountCleanups.push(fn),
              rc.raf
            );
          },
          onMount: () => () => {
            for (const fn of mountCleanups.splice(0)) fn();
          }
        });
      } catch (err) {
        if (rc.signal.aborted || disposed || isAbortError(err)) return;
        ctx.log.error('Anisongs sync error:', err);
        backoff = { id, until: Date.now() + 30000 };
      } finally {
        mine.busy = false;
      }
    });
    ctx.onCleanup(() => {
      disposed = true;
      for (const flight of inFlight.values()) {
        flight.controller.abort();
      }
      inFlight.clear();
      document.getElementById(ROOT)?.remove();
    });
  }
});