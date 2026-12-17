import type { FeatureContext, MediaListEntryItem, RouteContext } from '../../types';
import {
  buildPreparedStrings,
  extractMediaSearchStrings,
  fuzzyScoreStrings,
  hasExactAcronymMatch,
  normalizeSearchText,
  rankCandidates,
  scoreCandidateStrings,
  type SearchCandidateRecord
} from './matcher';

const USER_LIST_RE = /^\/(?:user\/([^/]+)\/)?(animelist|mangalist)(?:\/(?!compare(?:\/|$)).*)?$/i;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

const isQueryableNorm = (norm: string): boolean => norm.length >= 3 || (norm.length === 2 && !norm.includes(' '));

function safeCoverUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

function collectScopeAttrs(el: Element | null | undefined): string[] {
  if (!el) return [];
  const out: string[] = [];
  for (const attr of Array.from(el.attributes)) {
    if (attr.name.startsWith('data-v-')) {
      out.push(attr.name);
    }
  }
  return out;
}

function applyScopeAttrs(el: Element, attrs: readonly string[]): void {
  for (const name of attrs) {
    if (!el.hasAttribute(name)) {
      el.setAttribute(name, '');
    }
  }
}

interface ListDomTemplate {
  wrapAttrs: string[];
  sectionNameAttrs: string[];
  sectionAttrs: string[];
  entriesAttrs: string[];
  headClone: HTMLElement | null;
  rowAttrs: string[];
  rowChildAttrs: Record<string, string[]>;
  cardAttrs: string[];
  cardChildAttrs: Record<string, string[]>;
}

function captureChildScopeAttrs(root: Element | null, selectors: string[]): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  if (!root) return map;
  for (const sel of selectors) {
    const child = root.querySelector(sel);
    if (child) map[sel] = collectScopeAttrs(child);
  }
  return map;
}

function getSearchInputs(): HTMLInputElement[] {
  const found = document.querySelectorAll<HTMLInputElement>(
    '.filters input, .filter-group input, input[placeholder*="Filter" i]'
  );
  const out: HTMLInputElement[] = [];
  for (const el of found) {
    if (el.closest('.el-select')) continue;
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'text' || t === 'search' || t === '') {
      out.push(el);
    }
  }
  return out;
}

function formatEntryTitle(entry: MediaListEntryItem): string {
  const t = entry.media?.title;
  return t?.userPreferred || t?.romaji || t?.english || t?.native || `Media #${entry.mediaId}`;
}

function formatEntryTotal(entry: MediaListEntryItem, type: 'ANIME' | 'MANGA'): string {
  const total = type === 'ANIME' ? entry.media?.episodes : entry.media?.chapters;
  const prog = entry.progress ?? 0;
  if (total && prog === total) return String(prog);
  return total ? `${prog}/${total}` : `${prog}`;
}

function formatEntryStatus(status: unknown): string {
  if (typeof status !== 'string' || !status) return '';
  const low = status.toLowerCase();
  return low.charAt(0).toUpperCase() + low.slice(1);
}

const FORMAT_LABELS: Record<string, string> = {
  TV: 'TV',
  TV_SHORT: 'TV Short',
  MOVIE: 'Movie',
  SPECIAL: 'Special',
  OVA: 'OVA',
  ONA: 'ONA',
  MUSIC: 'Music',
  MANGA: 'Manga',
  NOVEL: 'Novel',
  ONE_SHOT: 'One Shot'
};

function formatMediaFormat(format: unknown): string {
  if (typeof format !== 'string' || !format) return '';
  return FORMAT_LABELS[format] || format;
}

export function setupUserListFuzzySearch(
  ctx: Pick<FeatureContext<any, any>, 'session' | 'onRoute'>,
  opts: {
    isEnabled: () => boolean;
    getExtraSynonyms?: (type: 'ANIME' | 'MANGA', mediaId: number) => readonly string[] | undefined;
    debugLog?: (...args: any[]) => void;
  }
) {
  ctx.onRoute(USER_LIST_RE, (rc: RouteContext) => {
    if (!opts.isEnabled() || !rc.match) return;

    const snap = ctx.session.peek({ reconcile: false });
    let userName = '';
    if (rc.match[1]) {
      userName = rc.match[1];
      try {
        userName = decodeURIComponent(userName);
      } catch {}
    } else if (snap.username) {
      userName = snap.username;
    }

    const type: 'ANIME' | 'MANGA' = rc.match[2].toLowerCase().startsWith('manga') ? 'MANGA' : 'ANIME';
    const mediaPathKind = type === 'ANIME' ? 'anime' : 'manga';
    const matchingViewerId =
      snap.userId && (!rc.match[1] || (snap.username && snap.username.toLowerCase() === userName.toLowerCase()))
        ? snap.userId
        : undefined;

    if (!userName && !matchingViewerId) {
      opts.debugLog?.('userList skipping route (no target username or viewer id)');
      return;
    }

    opts.debugLog?.('userList active on', location.pathname, 'target:', userName || matchingViewerId, 'type:', type);

    let compiledPromise: Promise<SearchCandidateRecord<MediaListEntryItem>[]> | null = null;
    let loadedCandidatesById: Map<number, SearchCandidateRecord<MediaListEntryItem>> | null = null;
    let activeHits: MediaListEntryItem[] = [];
    let currentQuery = '';
    let mutatingOwnDom = false;
    const entrySectionsMap = new Map<number, Array<{ sectionName: string; isCustomList: boolean }>>();
    const sectionOrder: string[] = [];
    const FUZZY_MARKER_ATTR = 'data-ala-fuzzy';
    const domTemplate: ListDomTemplate = {
      wrapAttrs: [],
      sectionNameAttrs: [],
      sectionAttrs: [],
      entriesAttrs: [],
      headClone: null,
      rowAttrs: [],
      rowChildAttrs: {},
      cardAttrs: [],
      cardChildAttrs: {}
    };

    const captureTemplateMetadata = () => {
      const listsRoot = document.querySelector('.lists');
      if (!listsRoot) return;
      const sampleWrap = Array.from(listsRoot.querySelectorAll<HTMLElement>('.list-wrap')).find(
        (el) => !el.hasAttribute(FUZZY_MARKER_ATTR)
      );
      if (!sampleWrap) return;

      if (domTemplate.wrapAttrs.length === 0) {
        domTemplate.wrapAttrs = collectScopeAttrs(sampleWrap);
      }
      if (domTemplate.sectionNameAttrs.length === 0) {
        domTemplate.sectionNameAttrs = collectScopeAttrs(sampleWrap.querySelector('.section-name'));
      }
      if (domTemplate.sectionAttrs.length === 0) {
        domTemplate.sectionAttrs = collectScopeAttrs(sampleWrap.querySelector('.list-section'));
      }
      if (domTemplate.entriesAttrs.length === 0) {
        domTemplate.entriesAttrs = collectScopeAttrs(sampleWrap.querySelector('.list-entries'));
      }
      if (!domTemplate.headClone) {
        const head = sampleWrap.querySelector<HTMLElement>('.list-head');
        if (head) {
          domTemplate.headClone = head.cloneNode(true) as HTMLElement;
        }
      }
      if (domTemplate.rowAttrs.length === 0) {
        const row = sampleWrap.querySelector<HTMLElement>('.list-entries .entry');
        if (row) {
          domTemplate.rowAttrs = collectScopeAttrs(row);
          domTemplate.rowChildAttrs = captureChildScopeAttrs(row, [
            '.cover',
            '.cover .image',
            '.title',
            '.title a',
            '.score',
            '.progress',
            '.format'
          ]);
        }
      }
      if (domTemplate.cardAttrs.length === 0) {
        const card = sampleWrap.querySelector<HTMLElement>('.list-entries .entry-card');
        if (card) {
          domTemplate.cardAttrs = collectScopeAttrs(card);
          domTemplate.cardChildAttrs = captureChildScopeAttrs(card, [
            '.cover',
            '.cover .image',
            '.title',
            '.title a',
            '.score',
            '.progress'
          ]);
        }
      }
    };

    const loadCandidates = (): Promise<SearchCandidateRecord<MediaListEntryItem>[]> => {
      if (compiledPromise) return compiledPromise;

      compiledPromise = rc.api
        .getMediaList(matchingViewerId ?? userName, type, {
          userId: matchingViewerId,
          userName: matchingViewerId ? undefined : userName,
          signal: rc.signal
        })
        .then((res) => {
          opts.debugLog?.('userList loaded entries:', res.allEntries.length);
          entrySectionsMap.clear();
          sectionOrder.length = 0;

          if (Array.isArray(res.lists)) {
            for (const list of res.lists) {
              const name = typeof list?.name === 'string' && list.name.trim() ? list.name.trim() : '';
              if (!name) continue;
              if (!sectionOrder.includes(name)) sectionOrder.push(name);
              const isCustomList = Boolean(list.isCustomList);
              if (!Array.isArray(list.entries)) continue;
              for (const e of list.entries) {
                let listRefs = entrySectionsMap.get(e.mediaId);
                if (!listRefs) {
                  listRefs = [];
                  entrySectionsMap.set(e.mediaId, listRefs);
                }
                if (!listRefs.some((s) => s.sectionName.toLowerCase() === name.toLowerCase())) {
                  listRefs.push({ sectionName: name, isCustomList });
                }
              }
            }
          }

          const records = res.allEntries.map((entry) => {
            if (!entrySectionsMap.has(entry.mediaId)) {
              const fallbackName = formatEntryStatus(entry.status) || 'Other';
              entrySectionsMap.set(entry.mediaId, [{ sectionName: fallbackName, isCustomList: false }]);
              if (!sectionOrder.includes(fallbackName)) sectionOrder.push(fallbackName);
            }
            const extraSyns = opts.getExtraSynonyms?.(type, entry.mediaId) ?? [];
            const strs = buildPreparedStrings([
              ...extractMediaSearchStrings(entry.media ?? {}),
              ...extraSyns
            ]);
            return {
              id: entry.mediaId,
              raw: entry,
              strings: strs,
              weight: 0
            };
          });
          const byId = new Map<number, SearchCandidateRecord<MediaListEntryItem>>();
          for (const rec of records) {
            byId.set(rec.id, rec);
          }
          loadedCandidatesById = byId;
          return records;
        })
        .catch(() => []);

      return compiledPromise;
    };

    const createChildEl = (
      tag: keyof HTMLElementTagNameMap,
      className: string,
      scopedAttrs: readonly string[],
      fallbackAttrs: readonly string[]
    ): HTMLElement => {
      const el = document.createElement(tag);
      if (className) el.className = className;
      applyScopeAttrs(el, scopedAttrs.length > 0 ? scopedAttrs : fallbackAttrs);
      return el;
    };

    const removeInjectedDom = () => {
      mutatingOwnDom = true;
      try {
        document.querySelectorAll(`[${FUZZY_MARKER_ATTR}]`).forEach((node) => node.remove());
      } finally {
        mutatingOwnDom = false;
      }
    };

    const buildEntryElement = (entry: MediaListEntryItem, isCardsView: boolean): HTMLElement => {
      const baseAttrs = isCardsView ? domTemplate.cardAttrs : domTemplate.rowAttrs;
      const childMap = isCardsView ? domTemplate.cardChildAttrs : domTemplate.rowChildAttrs;

      const row = createChildEl(
        'div',
        isCardsView ? 'entry-card row' : 'entry row',
        baseAttrs,
        domTemplate.entriesAttrs
      );
      row.setAttribute(FUZZY_MARKER_ATTR, '1');

      const coverUrl = safeCoverUrl(entry.media?.coverImage?.large || entry.media?.coverImage?.medium);
      const cover = createChildEl('div', 'cover', childMap['.cover'] || [], baseAttrs);
      const image = createChildEl('div', 'image', childMap['.cover .image'] || [], baseAttrs);
      if (coverUrl) {
        image.style.backgroundImage = `url("${coverUrl}")`;
      }
      cover.appendChild(image);
      row.appendChild(cover);

      const titleWrap = createChildEl('div', 'title', childMap['.title'] || [], baseAttrs);
      const link = createChildEl('a', '', childMap['.title a'] || [], baseAttrs) as HTMLAnchorElement;
      link.href = `/${mediaPathKind}/${entry.mediaId}`;
      link.textContent = formatEntryTitle(entry);
      titleWrap.appendChild(link);
      row.appendChild(titleWrap);

      const scoreEl = createChildEl('div', 'score', childMap['.score'] || [], baseAttrs);
      scoreEl.setAttribute('score', String(entry.score ?? 0));
      scoreEl.setAttribute('label', 'Score');
      scoreEl.textContent = entry.score ? String(entry.score) : '';
      row.appendChild(scoreEl);

      const progressEl = createChildEl('div', 'progress', childMap['.progress'] || [], baseAttrs);
      progressEl.setAttribute('label', 'Progress');
      progressEl.textContent = formatEntryTotal(entry, type);
      row.appendChild(progressEl);

      if (!isCardsView) {
        if (type === 'MANGA') {
          const volEl = createChildEl('div', 'progress progress-volumes', childMap['.progress'] || [], baseAttrs);
          volEl.setAttribute('label', 'Volumes');
          const vp = (entry as any).progressVolumes ?? 0;
          const vt = entry.media?.volumes;
          volEl.textContent = vt ? `${vp}/${vt}` : `${vp}`;
          row.appendChild(volEl);
        }

        const statusEl = createChildEl('div', 'status', [], baseAttrs);
        statusEl.setAttribute('label', 'Status');
        statusEl.textContent = formatEntryStatus(entry.status);
        row.appendChild(statusEl);

        const formatEl = createChildEl('div', 'format', childMap['.format'] || [], baseAttrs);
        formatEl.setAttribute('label', 'Format');
        formatEl.textContent = formatMediaFormat(entry.media?.format);
        row.appendChild(formatEl);
      }

      const mediaStatus = typeof entry.media?.status === 'string' ? entry.media.status : '';
      const releaseDot = document.createElement('span');
      releaseDot.className = mediaStatus ? `release-status ${mediaStatus}` : 'release-status';
      row.appendChild(releaseDot);

      return row;
    };

    const extractSidebarLabel = (el: Element): string => {
      let directText = '';
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) {
          directText += node.textContent || '';
        }
      }
      return (directText || el.textContent || '')
        .replace(/\(\d+\)\s*$/, '')
        .replace(/\s+\d+\s*$/, '')
        .trim();
    };

    const getSidebarSectionOrder = (): string[] => {
      const listsGroup = document.querySelector('.filters .filter-group');
      if (!listsGroup) return [];
      const out: string[] = [];
      const seen = new Set<string>();
      for (const span of listsGroup.querySelectorAll<HTMLElement>('span')) {
        if (span.parentElement !== listsGroup) continue;
        const label = extractSidebarLabel(span);
        const low = label.toLowerCase();
        if (!label || low === 'all' || seen.has(low)) continue;
        seen.add(low);
        out.push(label);
      }
      return out;
    };

    const getActiveSidebarSection = (): string | null => {
      const listsGroup = document.querySelector('.filters .filter-group');
      const activeSpan = listsGroup?.querySelector<HTMLElement>('span.active');
      if (!activeSpan) return null;
      const raw = extractSidebarLabel(activeSpan);
      if (!raw || /^all$/i.test(raw)) return null;
      return raw;
    };

    const renderMatchesIntoSections = () => {
      captureTemplateMetadata();
      removeInjectedDom();
      if (activeHits.length === 0) return;

      const listsRoot = document.querySelector<HTMLElement>('.lists');
      if (!listsRoot) return;

      const existingWraps = new Map<string, HTMLElement>();
      const existingIdsBySection = new Map<string, Set<number>>();
      const idLinkRe = new RegExp(`/${mediaPathKind}/(\\d+)`, 'i');
      for (const wrap of listsRoot.querySelectorAll<HTMLElement>('.list-wrap')) {
        if (wrap.hasAttribute(FUZZY_MARKER_ATTR)) continue;
        const name = (wrap.querySelector('.section-name')?.textContent || '').trim().toLowerCase();
        if (!name) continue;
        existingWraps.set(name, wrap);
        const idsInWrap = new Set<number>();
        for (const a of wrap.querySelectorAll<HTMLAnchorElement>(`a[href*="/${mediaPathKind}/"]`)) {
          const m = (a.getAttribute('href') || '').match(idLinkRe);
          if (m) idsInWrap.add(Number(m[1]));
        }
        existingIdsBySection.set(name, idsInWrap);
      }

      const activeSidebarSection = getActiveSidebarSection();
      const grouped = new Map<string, { isCustomList: boolean; hits: MediaListEntryItem[] }>();
      for (const hit of activeHits) {
        const sections = entrySectionsMap.get(hit.mediaId) ?? [
          { sectionName: formatEntryStatus(hit.status) || 'Other', isCustomList: false }
        ];
        for (const info of sections) {
          if (activeSidebarSection && info.sectionName.toLowerCase() !== activeSidebarSection.toLowerCase()) {
            continue;
          }
          const secKey = info.sectionName.toLowerCase();
          if (existingIdsBySection.get(secKey)?.has(hit.mediaId)) {
            continue;
          }
          let bucket = grouped.get(info.sectionName);
          if (!bucket) {
            bucket = { isCustomList: info.isCustomList, hits: [] };
            grouped.set(info.sectionName, bucket);
          }
          if (!bucket.hits.some((x) => x.mediaId === hit.mediaId)) {
            bucket.hits.push(hit);
          }
        }
      }

      if (grouped.size === 0) {
        opts.debugLog?.('userList nothing to inject (all visible or filtered by section):', activeSidebarSection);
        return;
      }
      opts.debugLog?.('userList rendering sections:', [...grouped.keys()]);

      const isCardsView = Boolean(document.querySelector('.medialist.cards'));
      const orderIndex = new Map<string, number>();
      const pushOrderKey = (name: string) => {
        const key = name.trim().toLowerCase();
        if (key && !orderIndex.has(key)) {
          orderIndex.set(key, orderIndex.size);
        }
      };
      for (const name of getSidebarSectionOrder()) pushOrderKey(name);
      for (const name of sectionOrder) pushOrderKey(name);
      for (const name of grouped.keys()) pushOrderKey(name);

      const orderedNames = [...grouped.keys()].sort(
        (a, b) =>
          (orderIndex.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER) -
          (orderIndex.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER)
      );

      mutatingOwnDom = true;
      try {
        for (const sectionName of orderedNames) {
          const group = grouped.get(sectionName)!;
          const nativeWrap = existingWraps.get(sectionName.toLowerCase());
          const existingEntriesContainer = nativeWrap?.querySelector<HTMLElement>('.list-entries');

          if (existingEntriesContainer) {
            for (const entry of group.hits) {
              existingEntriesContainer.appendChild(buildEntryElement(entry, isCardsView));
            }
            continue;
          }

          const wrap = document.createElement('div');
          wrap.className = 'list-wrap';
          wrap.setAttribute(FUZZY_MARKER_ATTR, '1');
          applyScopeAttrs(wrap, domTemplate.wrapAttrs);

          const heading = createChildEl('h3', 'section-name', domTemplate.sectionNameAttrs, domTemplate.wrapAttrs);
          heading.textContent = sectionName;
          wrap.appendChild(heading);

          const sectionClass = group.isCustomList ? 'list-section custom-list' : 'list-section';
          const section = createChildEl('div', sectionClass, domTemplate.sectionAttrs, domTemplate.wrapAttrs);

          if (!isCardsView) {
            if (domTemplate.headClone) {
              section.appendChild(domTemplate.headClone.cloneNode(true));
            } else {
              const head = createChildEl('div', 'list-head row', domTemplate.sectionAttrs, []);
              const coverHead = document.createElement('div');
              coverHead.className = 'cover';
              head.appendChild(coverHead);

              const cols: Array<[string, string]> = [
                ['title', 'Title'],
                ['score', 'Score'],
                ['progress', type === 'MANGA' ? 'Chapters' : 'Progress']
              ];
              if (type === 'MANGA') {
                cols.push(['progress', 'Volumes']);
              }
              cols.push(['status', 'Status'], ['format', 'Type']);
              for (const [cls, label] of cols) {
                const col = document.createElement('div');
                col.className = cls;
                col.textContent = label;
                head.appendChild(col);
              }
              section.appendChild(head);
            }
          }

          const entriesWrap = createChildEl('div', 'list-entries', domTemplate.entriesAttrs, domTemplate.sectionAttrs);
          for (const entry of group.hits) {
            entriesWrap.appendChild(buildEntryElement(entry, isCardsView));
          }
          section.appendChild(entriesWrap);
          wrap.appendChild(section);

          const targetIdx = orderIndex.get(sectionName.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
          let anchorWrap: HTMLElement | null = null;
          for (const childWrap of listsRoot.querySelectorAll<HTMLElement>('.list-wrap')) {
            const childName = (childWrap.querySelector('.section-name')?.textContent || '').trim().toLowerCase();
            const childIdx = orderIndex.get(childName) ?? Number.MAX_SAFE_INTEGER;
            if (childIdx > targetIdx) {
              anchorWrap = childWrap;
              break;
            }
          }
          if (anchorWrap) {
            listsRoot.insertBefore(wrap, anchorWrap);
          } else {
            listsRoot.appendChild(wrap);
          }
        }
      } finally {
        mutatingOwnDom = false;
      }
    };

    const countVisibleNativeWithStrongMatch = (query: string): boolean => {
      const listsRoot = document.querySelector('.lists');
      if (!listsRoot) return false;
      const items = Array.from(
        listsRoot.querySelectorAll<HTMLElement>('.list-entries .entry, .list-entries .entry-card')
      ).filter((el) => !el.hasAttribute(FUZZY_MARKER_ATTR) && el.style.display !== 'none');
      if (items.length === 0) return false;

      const queryNorm = normalizeSearchText(query);
      const queryTokens = queryNorm ? queryNorm.split(' ').filter(Boolean) : [];
      const isTwoCharLatin = queryNorm.length === 2 && !CJK_CHAR_RE.test(queryNorm);
      const idLinkRe = new RegExp(`/${mediaPathKind}/(\\d+)`, 'i');

      for (const item of items) {
        let record: SearchCandidateRecord<MediaListEntryItem> | undefined;
        if (loadedCandidatesById && queryTokens.length > 0) {
          const href =
            item.querySelector<HTMLAnchorElement>(`a[href*="/${mediaPathKind}/"]`)?.getAttribute('href') || '';
          const m = href.match(idLinkRe);
          if (m) record = loadedCandidatesById.get(Number(m[1]));
        }

        if (isTwoCharLatin) {
          if (record) {
            if (hasExactAcronymMatch(queryNorm, record.strings)) return true;
          } else {
            const titleText = item.querySelector('.title a, .title, a')?.textContent || '';
            if (hasExactAcronymMatch(queryNorm, buildPreparedStrings([titleText]))) return true;
          }
          continue;
        }

        if (record && scoreCandidateStrings(queryNorm, queryTokens, record.strings) >= 0.85) {
          return true;
        }
        const titleText = item.querySelector('.title a, .title, a')?.textContent || '';
        if (fuzzyScoreStrings(query, [titleText]) >= 0.85) {
          return true;
        }
      }
      return false;
    };

    const clearMatches = () => {
      const hadDom = activeHits.length > 0 || Boolean(document.querySelector(`[${FUZZY_MARKER_ATTR}]`));
      currentQuery = '';
      activeHits = [];
      removeInjectedDom();
      if (hadDom) {
        opts.debugLog?.('userList cleared fuzzy matches');
      }
    };

    const evaluateQuery = async (rawQuery: string) => {
      if (rc.signal.aborted || !opts.isEnabled()) return;
      currentQuery = rawQuery;
      const norm = normalizeSearchText(rawQuery);
      if (!isQueryableNorm(norm)) {
        clearMatches();
        return;
      }

      if (countVisibleNativeWithStrongMatch(rawQuery)) {
        opts.debugLog?.('userList skipping (native list already has strong match for):', rawQuery);
        clearMatches();
        return;
      }

      const candidates = await loadCandidates();
      if (rc.signal.aborted || currentQuery !== rawQuery) return;
      const isTwoCharLatin = norm.length === 2 && !CJK_CHAR_RE.test(norm);
      const ranked = rankCandidates(rawQuery, candidates, {
        limit: 150,
        minScore: isTwoCharLatin ? 0.89 : 0.68,
        maxDrop: 0.1,
        maxDropMinStrong: 4,
        filter: isTwoCharLatin
          ? (raw) => {
              const rec = loadedCandidatesById?.get(raw.mediaId);
              return Boolean(rec && hasExactAcronymMatch(norm, rec.strings));
            }
          : undefined
      });
      activeHits = ranked.map((r) => r.raw);
      if (opts.debugLog) {
        const preview = ranked
          .slice(0, 5)
          .map((r) => `${formatEntryTitle(r.raw)} (text=${r.textScore.toFixed(3)}, score=${r.score.toFixed(3)})`);
        opts.debugLog('userList fuzzy matches for', rawQuery, '->', activeHits.length, preview);
      }
      renderMatchesIntoSections();
    };

    const debouncedEvaluate = rc.debounce((val: string) => {
      void evaluateQuery(val);
    }, 90);

    const handleFilterValueChange = (val: string) => {
      if (!isQueryableNorm(normalizeSearchText(val))) {
        clearMatches();
        return;
      }
      debouncedEvaluate(val);
    };

    const syncFromActiveInputs = () => {
      const inputs = getSearchInputs();
      const nonEmpty = inputs.find((inp) => isQueryableNorm(normalizeSearchText(inp.value)));
      if (!nonEmpty) {
        if (activeHits.length > 0 || currentQuery) {
          clearMatches();
        }
        return;
      }
      if (nonEmpty.value !== currentQuery) {
        debouncedEvaluate(nonEmpty.value);
      }
    };

    const debouncedClearSync = rc.debounce(syncFromActiveInputs, 15);
    const boundInputs = new WeakSet<HTMLInputElement>();

    const bindInputs = () => {
      if (mutatingOwnDom || rc.signal.aborted || !opts.isEnabled()) return;
      captureTemplateMetadata();
      const inputs = getSearchInputs();
      for (const input of inputs) {
        if (boundInputs.has(input)) continue;
        boundInputs.add(input);
        opts.debugLog?.('userList bound filter input');
        rc.listen(input, 'focus', () => {
          void loadCandidates();
        });
        rc.listen(input, 'input', () => handleFilterValueChange(input.value));
        rc.listen(input, 'change', () => handleFilterValueChange(input.value));
        rc.listen(input, 'keyup', () => handleFilterValueChange(input.value));
        rc.listen(input, 'search', () => handleFilterValueChange(input.value));
        if (isQueryableNorm(normalizeSearchText(input.value))) {
          debouncedEvaluate(input.value);
        }
      }
      if (activeHits.length > 0 && !document.querySelector(`[${FUZZY_MARKER_ATTR}]`)) {
        renderMatchesIntoSections();
      }
      if (activeHits.length > 0 || currentQuery) {
        syncFromActiveInputs();
      }
    };

    rc.listen(document, 'click', (ev: Event) => {
      const target = ev.target as Element | null;
      if (!target) return;
      if (
        target.closest('.el-input__clear, .el-icon-circle-close, .el-input__suffix, .filters button, .filters .clear')
      ) {
        queueMicrotask(syncFromActiveInputs);
        debouncedClearSync();
      }
    });

    rc.listen(rc.signal, 'abort', clearMatches);
    rc.ready(bindInputs);
    rc.onBodyMutation(bindInputs);
  });
}
