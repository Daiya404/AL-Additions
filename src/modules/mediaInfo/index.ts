import { defineModule } from '../../core/registry';
import { externalReleased } from '../../api/scrapers';
import { tryOr, safe } from '../../utils/helpers';
import type { CleanupFn, MediaRoute, RouteContext } from '../../types';

defineModule({
  id: 'mediaInfo',
  key: 'mediaInfoEnabled',
  section: 'AniList Enhancements',
  layer: 'feature',
  requiresReload: false,
  legacy: ['mediaInfoEnabled', 'mediaListEditorEnabled'],
  title: 'List Score & Progress Editor',
  help: 'Show your score and episode/chapter progress controls on anime and manga pages.',
  debug: {
    label: 'Media Info',
    title: 'Media Info Debug',
    help: 'Log media info sidebar updates, progress steppers, and save requests.'
  },
  setup(ctx) {
    const ID = ctx.getId('panel');
    ctx.ownUi(`#${ID}`);
    ctx.addStyle(`
      #${ID}{box-sizing:border-box;width:100%;max-width:100%;margin:0 0 12px;padding:14px 15px 15px;border-radius:3px;background:rgb(var(--color-foreground));color:rgb(var(--color-text));font-size:1.3rem;line-height:1.4;overflow:hidden}
      #${ID} *{box-sizing:border-box}
      #${ID} :focus-visible{outline:2px solid rgb(var(--color-blue));outline-offset:2px}
      #${ID} .ala-mi-fields{display:grid;grid-template-columns:minmax(54px,1fr) minmax(0,2fr);gap:10px}
      #${ID} .ala-mi-field{display:flex;flex-direction:column;gap:6px;min-width:0}
      #${ID} .ala-mi-label{color:rgb(var(--color-text-lighter));font-size:1.2rem}
      #${ID} .ala-mi-box{display:flex;align-items:stretch;height:38px;border-radius:3px;background:rgb(var(--color-background));box-shadow:inset 0 0 0 1px transparent;overflow:hidden;transition:box-shadow .15s}
      #${ID} .ala-mi-box:hover{box-shadow:inset 0 0 0 1px rgba(var(--color-blue),.4)}
      #${ID} .ala-mi-box:focus-within{box-shadow:inset 0 0 0 1px rgb(var(--color-blue))}
      #${ID} input{flex:1 1 auto;width:100%;min-width:0;height:100%;margin:0;padding:0 2px;border:0;outline:none;background:transparent;color:rgb(var(--color-text));font:inherit;font-size:1.45rem;text-align:center;-moz-appearance:textfield}
      #${ID} .ala-mi-progress-input[data-digits="4"],#${ID} .ala-mi-progress-input[data-digits="5"]{font-size:1.25rem}
      #${ID} input::placeholder{color:rgb(var(--color-text-lighter))}
      #${ID} input:focus::placeholder{color:transparent}
      #${ID} input::-webkit-outer-spin-button,#${ID} input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
      #${ID} .ala-mi-step{flex:0 0 26px;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;color:rgb(var(--color-text-lighter));font:inherit;font-size:1.7rem;line-height:1;cursor:pointer;transition:color .15s}
      #${ID} .ala-mi-step:hover{color:rgb(var(--color-blue))}
      #${ID} .ala-mi-step:active{color:rgb(var(--color-text))}
      #${ID} .ala-mi-sub{min-height:16px;overflow:hidden;color:rgb(var(--color-text-lighter));font-size:1.15rem;white-space:nowrap;text-overflow:ellipsis}
      #${ID} .ala-mi-sub b{color:rgb(var(--color-text));font-weight:inherit}
      #${ID} .ala-mi-bar{position:relative;height:3px;margin:13px 0 14px;border-radius:2px;background:rgb(var(--color-background));overflow:hidden}
      #${ID} .ala-mi-bar[hidden]{display:none}
      #${ID} .ala-mi-aired,#${ID} .ala-mi-done{position:absolute;top:0;bottom:0;left:0;width:0;border-radius:2px;transition:width .2s ease}
      #${ID} .ala-mi-aired{background:rgba(var(--color-blue),.3)}
      #${ID} .ala-mi-done{background:rgb(var(--color-blue))}
      #${ID} .ala-mi-save{display:block;width:100%;height:36px;padding:0;border:0;border-radius:4px;background:rgb(var(--color-blue));color:rgb(var(--color-white,255,255,255));font:inherit;font-size:1.4rem;cursor:pointer;transition:filter .15s,opacity .15s,background .2s,color .2s}
      #${ID} .ala-mi-save:hover:not(:disabled){filter:brightness(1.1)}
      #${ID} .ala-mi-save:disabled{opacity:.45;cursor:default}
      #${ID} .ala-mi-save.is-saving,#${ID} .ala-mi-save.is-saving:disabled{opacity:.7;cursor:wait}
      #${ID} .ala-mi-save.is-saved,#${ID} .ala-mi-save.is-saved:disabled{background:rgb(var(--color-green,76,175,80));color:rgb(var(--color-white,255,255,255));opacity:1;cursor:default}
      @media (pointer:coarse){#${ID} .ala-mi-box{height:42px}#${ID} .ala-mi-step{flex:0 0 34px}#${ID} input{font-size:15px}#${ID} .ala-mi-save{height:40px}}
      @media (prefers-reduced-motion:reduce){#${ID} .ala-mi-aired,#${ID} .ala-mi-done,#${ID} .ala-mi-save{transition:none}}`
    );

    /**
     * Extracts a positive total episode or chapter count from AniList metadata.
     * @param info AniList media object.
     * @param type Media type (`'ANIME'` or `'MANGA'`).
     * @returns Positive total count, or `null` if unknown.
     */
    const maxOf = (info: any, type: string): number | null => {
      const n = Math.floor(Number(type === 'ANIME' ? info?.episodes : info?.chapters));
      return n > 0 ? n : null;
    };

    /**
     * Computes released episode count for anime (`nextAiringEpisode - 1`, `0` if unreleased, or total if finished).
     * @param info AniList media object.
     * @returns Released episode count, or `null` when unavailable.
     */
    function airedEpisodes(info: any): number | null {
      const next = Number(info?.nextAiringEpisode?.episode);
      if (Number.isFinite(next) && next > 0) return Math.max(0, Math.floor(next) - 1);
      if (info?.status === 'NOT_YET_RELEASED') return 0;
      return info?.status === 'FINISHED' ? maxOf(info, 'ANIME') : null;
    }

    /**
     * Locates `.sidebar > .data` so the panel inserts right above AniList's sidebar metadata card.
     * @returns Insertion parent and sibling anchor, or `null` if the sidebar is not mounted yet.
     */
    function findSpot(): { parent: HTMLElement; before: HTMLElement } | null {
      const el = document.querySelector<HTMLElement>('.sidebar > .data');
      return el?.parentElement && el.parentElement !== document.body ? { parent: el.parentElement, before: el } : null;
    }

    const scoreStep = (f: string | null): string => (f === 'POINT_10_DECIMAL' ? '0.1' : '1');
    const scoreMax = (f: string | null): number => ({ POINT_100: 100, POINT_5: 5, POINT_3: 3 }[f || ''] || 10);
    const formatScore = (raw: any, f: string | null): string => {
      const n = Number(raw);
      return !Number.isFinite(n) || n <= 0 ? '' : f === 'POINT_10_DECIMAL' ? n.toFixed(1) : String(n);
    };
    const today = () => {
      const d = new Date();
      return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
    };
    const scoreFormat = async (rc: RouteContext | null = currentRc): Promise<string | null> =>
      (await tryOr(() => (rc?.api ?? ctx.api).viewer()))?.scoreFormat || null;

    let currentRoute: MediaRoute | null = null;
    let currentRc: RouteContext | null = null;
    let disposed = false;
    let shown: string | null = null;
    // Monotonic generation counter to discard stale async fetches after navigation or disposal.
    let gen = 0;
    // Single-flight render lock; `rerender` coalesces forced refresh requests during an active render.
    let rendering = false;
    let rerender = false;
    let saving = false;
    let routeAt = Date.now();
    let cancelSchedule: CleanupFn | null = null;
    // Holds fetched media/viewer data if the API finishes before `.sidebar > .data` mounts.
    let readyData: { key: string; info: any; fmt: string } | null = null;
    // Caps consecutive failed metadata fetches per route key to avoid hammering the API.
    let retry = { key: null as string | null, at: 0, count: 0 };
    const MAX_FAILURES = 3;
    const panel = (): HTMLElement | null => document.getElementById(ID);
    const schedule = (ms = 300): void => {
      cancelSchedule?.();
      const rc = currentRc;
      if (disposed || !rc || rc.signal.aborted) {
        cancelSchedule = null;
        return;
      }
      cancelSchedule = rc.timeout(() => {
        cancelSchedule = null;
        render();
      }, ms);
    };
    const ensureMountPoll = (ms = 250): void => {
      // Do not reset an active poll timer on body mutations, or busy Vue renders delay mounting.
      if (cancelSchedule) return;
      schedule(ms);
    };

    function renderConnect(
      key: string,
      reason: 'none' | 'rejected' = 'none',
      rc: RouteContext | null = currentRc
    ): void {
      const spot = findSpot();
      if (!spot) return void schedule(800);
      const box = document.createElement('div');
      box.id = ID;
      box.dataset.mode = 'connect';
      const msg =
        reason === 'rejected'
          ? "Couldn't verify your AniList session. Log in to AniList to edit your score and progress."
          : 'Log in to AniList to edit your score and progress here.';
      box.innerHTML = `<div style="margin-bottom:10px;color:rgb(var(--color-text-lighter))">${msg}</div><a class="ala-mi-save" href="/login" style="display:inline-block;text-decoration:none;color:#fff;text-align:center;">Log in to AniList</a>`;
      panel()?.remove();
      spot.parent.insertBefore(box, spot.before);
      shown = key;

      // Re-check auth shortly after initial render in case session state hydrates asynchronously.
      if (reason === 'none' && rc && !rc.signal.aborted) {
        rc.timeout(() => {
          if (!rc.signal.aborted && panel()?.dataset.mode === 'connect' && ctx.api.hasAuth()) render(true);
        }, 3000);
      }
    }

    /**
     * Steps progress input by `delta`.
     * Caps increments (`delta > 0`) at `limit`, while still allowing decrements (`delta < 0`)
     * when current progress exceeds an estimated `limit` (e.g. scraped chapter count).
     * @param delta Signed integer step to apply.
     * @param input Progress `<input>` element to update.
     * @param limit Upper cap for increments, or `null` when unbounded.
     */
    function changeProgress(delta: number, input: HTMLInputElement, limit: number | null): void {
      const next = Number(input.value) + delta;
      if (!Number.isInteger(next) || next < 0 || (delta > 0 && limit !== null && next > limit)) return;
      input.value = String(next);
    }

    /**
     * Validates and persists score/progress edits to AniList.
     * @param media Active media route metadata.
     * @param info Cached AniList media object (mutated with the saved `mediaListEntry` on success).
     * @param scoreInput Score `<input>` element.
     * @param progressInput Progress `<input>` element.
     * @param fallbackFmt Fallback score format when viewer lookup fails. Defaults to `null`.
     * @param rc Optional route context for fetching viewer score format. Defaults to `currentRc`.
     * @returns Saved entry, `false` on API failure, or `null` if validation or re-entrancy aborted.
     */
    async function save(
      media: MediaRoute,
      info: any,
      scoreInput: HTMLInputElement,
      progressInput: HTMLInputElement,
      fallbackFmt: string | null = null,
      rc: RouteContext | null = currentRc
    ): Promise<any | false | null> {
      if (saving) return null;
      const fmt = (await scoreFormat(rc)) ?? fallbackFmt;
      const max = maxOf(info, media.type);
      const scoreText = scoreInput.value.trim();
      const score = scoreText === '' ? 0 : Number(scoreText);
      if (!Number.isFinite(score) || score < 0 || score > scoreMax(fmt)) {
        scoreInput.focus();
        return null;
      }
      const progressText = progressInput.value.trim();
      // Reject blank progress explicitly instead of letting Number("") coerce to 0.
      if (progressText === '') {
        progressInput.focus();
        return null;
      }
      let progress = Number(progressText);
      if (!Number.isInteger(progress) || progress < 0) {
        progressInput.focus();
        return null;
      }
      if (max !== null) progress = Math.min(progress, max);
      progressInput.value = String(progress);
      const prev = info.mediaListEntry || {};
      const prevProgress = Number.isFinite(Number(prev.progress)) ? Number(prev.progress) : 0;
      const progressChanged = progress !== prevProgress;
      // Only auto-complete (and stamp completedAt) when progress actually reaches `max`,
      // never on score-only edits, REPEATING rewatches, or entries that already have a completion year.
      const finishNow =
        progressChanged &&
        max !== null &&
        progress >= max &&
        prev.status !== 'REPEATING' &&
        (prev.status !== 'COMPLETED' || !prev.completedAt?.year);
      const isStarting = (!prev.status || prev.status === 'PLANNING') && progress > 0;
      const status = finishNow ? 'COMPLETED' : isStarting ? 'CURRENT' : undefined;
      saving = true;
      ctx.log.debug('Saving media progress/score:', { mediaId: media.id, score, progress, status });
      try {
        // Use ctx.api (not rc.api) so an in-flight save survives SPA navigation away from this page.
        const entry = await ctx.api.media.save(media.id, media.type, {
          score,
          progress,
          status,
          completedAt: finishNow ? today() : undefined
        });
        if (!entry) throw new Error('AniList did not return the updated entry');
        info.mediaListEntry = entry;
        ctx.log.debug('Save successful:', entry);
        return entry;
      } catch (e) {
        ctx.log.warn('Media list save failed:', e);
        return false;
      } finally {
        saving = false;
      }
    }

    async function render(force = false): Promise<void> {
      const route = currentRoute;
      const rc = currentRc;
      if (disposed || !route || !rc || rc.signal.aborted) {
        shown = null;
        panel()?.remove();
        return;
      }
      const key = `${route.type}:${route.id}`;
      if (rendering) {
        if (force) rerender = true;
        return;
      }
      if (!force && shown === key && panel()) return;
      if (saving && !force) {
        rerender = true;
        schedule(200);
        return;
      }
      if (force) readyData = null;
      if (!force && retry.key === key && (retry.count >= MAX_FAILURES || Date.now() < retry.at)) return;

      if (!ctx.api.hasAuth()) {
        if (!findSpot()) {
          if (Date.now() - routeAt < 15000) ensureMountPoll(250);
          return;
        }
        return renderConnect(key, 'none', rc);
      }

      const g = gen;
      const stale = (): boolean => disposed || g !== gen || rc.signal.aborted || currentRoute?.id !== route.id;
      cancelSchedule?.();
      cancelSchedule = null;
      rendering = true;
      ctx.log.debug('Rendering media info panel for:', key);
      try {
        let info: any = null;
        let fmt: string | null = null;
        if (!force && readyData?.key === key) {
          info = readyData.info;
          fmt = readyData.fmt;
        } else {
          try {
            // Fetch media metadata and viewer score format in parallel before waiting for sidebar DOM.
            const [fetchedInfo, viewerInfo] = await Promise.all([
              rc.api.media.get(route.id, route.type, { throwAuth: true }),
              tryOr(() => rc.api.viewer())
            ]);
            if (stale()) return;
            info = fetchedInfo;
            fmt = viewerInfo?.scoreFormat || null;
          } catch (e: any) {
            if (stale()) return;
            if (e?.auth) return renderConnect(key, 'rejected', rc);
            info = null;
          }
        }

        if (stale()) return;
        if (!info || !fmt) {
          readyData = null;
          if (!ctx.api.hasAuth()) return renderConnect(key, 'none', rc);
          retry = { key, at: Date.now() + 15000, count: retry.key === key ? retry.count + 1 : 1 };
          if (retry.count < MAX_FAILURES) schedule(15500);
          return;
        }
        readyData = { key, info, fmt };
        const spot = findSpot();
        if (!spot) {
          if (Date.now() - routeAt < 15000) ensureMountPoll(250);
          return;
        }
        readyData = null;

        const entry = info.mediaListEntry || { score: 0, progress: 0 };
        const max = maxOf(info, route.type);
        const anime = route.type === 'ANIME';
        const progress = Number.isFinite(Number(entry.progress)) ? Number(entry.progress) : 0;
        const label = anime ? 'Episode' : 'Chapter';
        const word = anime ? 'aired' : 'released';
        const scoreTop = scoreMax(fmt);
        let released = anime ? airedEpisodes(info) : null;
        let lookupPending = !anime;

        const box = document.createElement('div');
        box.id = ID;
        box.innerHTML = `
          <div class="ala-mi-fields">
            <div class="ala-mi-field">
              <span class="ala-mi-label">Score</span>
              <div class="ala-mi-box"><input class="ala-mi-score-input" type="number" min="0" max="${scoreTop}" step="${scoreStep(fmt)}" value="${formatScore(entry.score, fmt)}" placeholder="—" inputmode="decimal" aria-label="Score"></div>
              <span class="ala-mi-sub">out of ${scoreTop}</span>
            </div>
            <div class="ala-mi-field">
              <span class="ala-mi-label">${label}</span>
              <div class="ala-mi-box">
                <button class="ala-mi-step ala-mi-minus" type="button" aria-label="Decrease">−</button>
                <input class="ala-mi-progress-input" type="number" min="0"${max !== null ? ` max="${max}"` : ''} step="1" value="${progress}" inputmode="numeric" aria-label="${label} progress">
                <button class="ala-mi-step ala-mi-plus" type="button" aria-label="Increase">+</button>
              </div>
              <span class="ala-mi-sub ala-mi-prog-sub"></span>
            </div>
          </div>
          <div class="ala-mi-bar"><div class="ala-mi-aired"></div><div class="ala-mi-done"></div></div>
          <button class="ala-mi-save" type="button" disabled>Save</button>`;

        const scoreInput = box.querySelector<HTMLInputElement>('.ala-mi-score-input')!;
        const progressInput = box.querySelector<HTMLInputElement>('.ala-mi-progress-input')!;
        const saveBtn = box.querySelector<HTMLButtonElement>('.ala-mi-save')!;
        const sub = box.querySelector<HTMLElement>('.ala-mi-prog-sub')!;
        const bar = box.querySelector<HTMLElement>('.ala-mi-bar')!;
        const doneFill = box.querySelector<HTMLElement>('.ala-mi-done')!;
        const airedFill = box.querySelector<HTMLElement>('.ala-mi-aired')!;
        // Prefer known total count (max) over estimated released count for progress caps and bar scaling.
        const limit = (): number | null => (max !== null ? max : released);
        let startScore = scoreInput.value.trim();
        let startProgress = progressInput.value;
        let cancelSavedTimer: CleanupFn | null = null;
        let cancelFailedTimer: CleanupFn | null = null;

        function clearSavedState(): void {
          if (cancelSavedTimer) {
            cancelSavedTimer();
            cancelSavedTimer = null;
          }
          if (cancelFailedTimer) {
            cancelFailedTimer();
            cancelFailedTimer = null;
          }
          saveBtn.classList.remove('is-saved', 'is-saving');
          if (saveBtn.textContent === 'Saved' || saveBtn.textContent === 'Saving...' || saveBtn.textContent === 'Failed') {
            saveBtn.textContent = 'Save';
          }
        }

        function paint(): void {
          const digits = String(progressInput.value || '').trim().length;
          progressInput.dataset.digits = digits >= 4 ? String(digits) : '';
          const typed = Number(progressInput.value);
          const watched = Number.isFinite(typed) && typed > 0 ? typed : 0;
          sub.innerHTML =
            `of <b>${max !== null ? max : '—'}</b>` +
            (released != null ? ` · <b>${released}</b> ${word}` : lookupPending ? ' · …' : '');
          const total = limit();
          bar.hidden = !(total && total > 0);
          if (total && total > 0) {
            doneFill.style.width = Math.min(100, (watched / total) * 100) + '%';
            airedFill.style.width = released != null ? Math.min(100, (released / total) * 100) + '%' : '0%';
          }
          const isDirty = scoreInput.value.trim() !== startScore || progressInput.value !== startProgress;
          if (cancelSavedTimer && isDirty) {
            clearSavedState();
          }
          saveBtn.disabled = saving || Boolean(cancelSavedTimer) || !isDirty;
        }

        saveBtn.addEventListener('click', async () => {
          if (saving || saveBtn.disabled) return;
          clearSavedState();
          saveBtn.textContent = 'Saving...';
          saveBtn.classList.add('is-saving');
          saveBtn.disabled = true;

          let res: any | false | null = null;
          try {
            res = await save(route, info, scoreInput, progressInput, fmt, rc);
          } finally {
            saveBtn.classList.remove('is-saving');
          }

          // If the user navigated mid-save, render the new route's panel once save finishes.
          if (!box.isConnected) {
            if (!disposed && currentRoute && currentRc && !currentRc.signal.aborted && (rerender || !panel())) {
              rerender = false;
              safe(() => render(true), 'media info refresh');
            }
            return;
          }

          if (res && res !== false) {
            scoreInput.value = formatScore(res.score, fmt);
            const nextProg = Number(res.progress);
            progressInput.value = Number.isFinite(nextProg) ? String(nextProg) : progressInput.value;
            startScore = scoreInput.value.trim();
            startProgress = progressInput.value;
            saveBtn.classList.add('is-saved');
            saveBtn.textContent = 'Saved';
            saveBtn.disabled = true;
            cancelSavedTimer = rc.timeout(() => {
              cancelSavedTimer = null;
              if (rc.signal.aborted || !box.isConnected) return;
              saveBtn.classList.remove('is-saved');
              saveBtn.textContent = 'Save';
              paint();
            }, 1800);
            paint();
          } else if (res === false) {
            saveBtn.textContent = 'Failed';
            saveBtn.disabled = false;
            cancelFailedTimer = rc.timeout(() => {
              cancelFailedTimer = null;
              if (!rc.signal.aborted && box.isConnected && saveBtn.textContent === 'Failed') {
                saveBtn.textContent = 'Save';
                paint();
              }
            }, 2000);
          } else {
            saveBtn.textContent = 'Save';
            paint();
          }
        });

        for (const input of [scoreInput, progressInput]) {
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') saveBtn.click();
          });
          input.addEventListener('input', paint);
          input.addEventListener('focus', () => {
            if (input.value) {
              input.select();
            } else if (input.placeholder) {
              input.dataset.placeholder = input.placeholder;
              input.placeholder = '';
            }
          });
          input.addEventListener('blur', () => {
            if (!input.value && input.dataset.placeholder) {
              input.placeholder = input.dataset.placeholder;
            }
          });
        }
        box.querySelector('.ala-mi-minus')?.addEventListener('click', () => {
          changeProgress(-1, progressInput, limit());
          paint();
        });
        box.querySelector('.ala-mi-plus')?.addEventListener('click', () => {
          changeProgress(1, progressInput, limit());
          paint();
        });

        panel()?.remove();
        spot.parent.insertBefore(box, spot.before);
        shown = key;
        paint();

        if (!anime) {
          externalReleased(info, { http: ctx.http, signal: rc.signal }).then(
            (n) => {
              if (stale() || !box.isConnected) return;
              released = n;
              lookupPending = false;
              paint();
            },
            () => {
              if (stale() || !box.isConnected) return;
              lookupPending = false;
              paint();
            }
          );
        }
      } finally {
        rendering = false;
        if (rerender) {
          rerender = false;
          safe(() => render(true), 'media info refresh');
        }
      }
    }

    ctx.onRoute(/^\/(anime|manga)\/(\d+)(?:\/|$)/, (rc) => {
      const kind = rc.match![1] as 'anime' | 'manga';
      const r: MediaRoute = {
        kind,
        type: kind.toUpperCase() as 'ANIME' | 'MANGA',
        id: Number(rc.match![2])
      };
      currentRoute = r;
      currentRc = rc;
      gen++;
      shown = null;
      readyData = null;
      rerender = false;
      routeAt = Date.now();
      retry = { key: null, at: 0, count: 0 };
      panel()?.remove();

      // Start fetching immediately on route entry instead of waiting for hydration timers.
      void render();
      rc.listen(window, 'load', () => {
        if (!panel() && !rendering && !saving) void render();
      }, { once: true });
      rc.listen(window, 'focus', () => {
        if (panel()?.dataset.mode === 'connect' && ctx.api.hasAuth()) render(true);
      });
      rc.onBodyMutation(() => {
        if (currentRoute !== r || panel() || rendering || saving) return;
        if (retry.key === `${r.type}:${r.id}` && retry.count >= MAX_FAILURES) return;
        if (readyData?.key === `${r.type}:${r.id}`) {
          if (findSpot()) void render();
          return;
        }
        if (findSpot()) {
          void render();
        } else if (Date.now() - routeAt < 15000) {
          ensureMountPoll(250);
        }
      });
      return () => {
        cancelSchedule?.();
        cancelSchedule = null;
        if (currentRoute === r) {
          currentRoute = null;
          currentRc = null;
        }
        rerender = false;
        readyData = null;
        gen++;
        shown = null;
        panel()?.remove();
      };
    });
    ctx.onCleanup(() => {
      disposed = true;
      currentRoute = null;
      currentRc = null;
      rerender = false;
      readyData = null;
      gen++;
      cancelSchedule?.();
      cancelSchedule = null;
      panel()?.remove();
    });
  }
});