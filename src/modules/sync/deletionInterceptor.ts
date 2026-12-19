import { log } from '../../api/mal';
import { stores, addPendingDelete, removePendingDelete } from './state';
import { SyncMediaType, typeLabel } from './types';
import { getOverride } from '../../api/malOverrides';
import type { FeatureContext } from '../../types';

// Staged media metadata captured from click/request before Element UI tears down the modal.
let activeCandidate: { mediaId: number; type: SyncMediaType; title: string; malId?: number } | null = null;
let activeRouteMedia: { id: number; type: SyncMediaType } | null = null;

// Element UI keeps closed dialogs mounted in the DOM with display:none; walk ancestors to skip hidden ones.
function isDialogVisible(el: Element | null): boolean {
  let cur: Element | null = el;
  while (cur && cur !== document.documentElement) {
    if (cur instanceof HTMLElement) {
      if (cur.hidden) return false;
      if (cur.style.display === 'none' || cur.style.visibility === 'hidden') return false;
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      }
    }
    cur = cur.parentElement;
  }
  return true;
}

function findVisibleDialogBody(root: Element): Element | null {
  const ownWrapper = root.closest('.el-dialog, .el-dialog__wrapper');
  if (ownWrapper) {
    const body =
      ownWrapper.querySelector('.el-dialog__body') ||
      (ownWrapper.matches('.el-dialog__body') ? ownWrapper : null);
    return body && isDialogVisible(body) ? body : null;
  }
  for (const wrapper of Array.from(document.querySelectorAll('.el-dialog__wrapper'))) {
    if (!isDialogVisible(wrapper)) continue;
    const body = wrapper.querySelector('.el-dialog__body');
    if (body && isDialogVisible(body)) return body;
  }
  for (const body of Array.from(document.querySelectorAll('.el-dialog__body'))) {
    if (isDialogVisible(body)) return body;
  }
  return null;
}

/**
 * Extracts media identity from the currently visible AniList list-editor dialog
 * using Vue `__vue__` bindings, cover URLs, title links, or the active media route.
 * @param root Element inside or containing the dialog; defaults to `document.body`.
 * @returns Media metadata, or `null` when no visible dialog exists or the entry is AniList-Only (`malId === 0`).
 */
export function extractDialogMedia(root: Element = document.body): { mediaId: number; type: SyncMediaType; title: string; malId?: number } | null {
  const dialog = findVisibleDialogBody(root);
  if (!dialog) return null;

  const titleEl = dialog.querySelector('.title, .header .title');
  const title = titleEl?.textContent?.trim() || '';

  let type: SyncMediaType = 'ANIME';
  if (dialog.querySelector('.input-wrap.manga, .form.manga, .manga')) {
    type = 'MANGA';
  } else if (dialog.querySelector('.input-wrap.anime, .form.anime, .anime')) {
    type = 'ANIME';
  }

  let mediaId = 0;
  // AniList's Vue 2 list editor mounts mediaId/media on the dialog or its parent wrapper.
  const vue = (dialog as any).__vue__ || (dialog.parentElement as any)?.__vue__;
  if (vue?.mediaId) mediaId = Number(vue.mediaId);
  else if (vue?.media?.id) mediaId = Number(vue.media.id);

  if (!mediaId) {
    const el = dialog.querySelector<HTMLElement>('.header[data-src], .header[style*="media/"], .cover img, img[src*="/media/"]');
    const src = el?.getAttribute('src') || el?.getAttribute('data-src') || el?.style.backgroundImage || '';
    const m = src.match(/\/media\/(anime|manga)\/[^\/]+\/(?:bx)?(\d+)/i);
    if (m) {
      type = m[1].toUpperCase() as SyncMediaType;
      mediaId = Number(m[2]);
    }
  }

  if (!mediaId && title) {
    const dialogRoot = dialog.closest('.el-dialog, .el-dialog__wrapper') || dialog;
    const link = Array.from(dialogRoot.querySelectorAll<HTMLAnchorElement>('a[href*="/anime/"], a[href*="/manga/"]')).find(
      (a) => a.textContent?.trim() === title
    );
    if (link) {
      const m = link.getAttribute('href')?.match(/^\/(anime|manga)\/(\d+)/);
      if (m) {
        type = m[1].toUpperCase() as SyncMediaType;
        mediaId = Number(m[2]);
      }
    }
  }

  if (!mediaId && activeRouteMedia) {
    mediaId = activeRouteMedia.id;
    type = activeRouteMedia.type;
  }

  if (!mediaId) return null;

  // Never queue MAL deletions for entries explicitly marked AniList-Only.
  const override = getOverride(mediaId);
  if (override && override.malId === 0) {
    return null;
  }

  const malId = override?.malId || stores[type].ids.data[mediaId]?.m || undefined;
  return { mediaId, type, title: title || `Media #${mediaId}`, malId };
}

/**
 * Attaches GraphQL fetch and capture-phase DOM listeners on `anilist.co` to record
 * Exact Match deletions only after AniList confirms `DeleteMediaListEntry.deleted === true`.
 * @param ctx Feature context providing route, fetch hook, listener, and cleanup bindings.
 */
export function initDeletionInterceptor(ctx: FeatureContext<true>): void {
  if (typeof window === 'undefined' || location.hostname !== 'anilist.co') return;

  ctx.onRoute(/^\/(anime|manga)\/(\d+)(?:\/|$)/, (rc) => {
    activeRouteMedia = {
      id: Number(rc.match![2]),
      type: rc.match![1].toUpperCase() as SyncMediaType
    };
    return () => {
      activeRouteMedia = null;
    };
  });

  ctx.hooks.onGqlFetch((ev) => {
    const queryStr = ev.query || ev.operationName || '';
    if (!queryStr) return;

    if (queryStr.includes('DeleteMediaListEntry')) {
      if (ev.phase === 'request') {
        ctx.log.debug('DeleteMediaListEntry request intercepted for variables:', ev.variables);
        if (ctx.get('syncMode') === 'exact' && !activeCandidate) {
          const candidate = extractDialogMedia(document.body);
          if (candidate) activeCandidate = candidate;
        }
        return;
      }

      if (ev.phase === 'response') {
        // Require HTTP OK, zero GraphQL errors, and deleted === true (AniList can return HTTP 200 with errors).
        const confirmed =
          ev.ok === true &&
          !ev.errors?.length &&
          ev.data?.DeleteMediaListEntry?.deleted === true;

        if (!confirmed) {
          ctx.log.debug('DeleteMediaListEntry response not confirmed, clearing candidate:', ev.status, ev.data);
          activeCandidate = null;
          return;
        }

        if (ctx.get('syncMode') === 'exact') {
          const candidate = activeCandidate || extractDialogMedia(document.body);
          if (candidate) {
            addPendingDelete({
              mediaId: candidate.mediaId,
              malId: candidate.malId,
              type: candidate.type,
              title: candidate.title,
              deletedAt: Date.now()
            });
            ctx.log.debug('Queued pending deletion for exact match:', candidate);
            activeCandidate = null;
            log(`${typeLabel(candidate.type)}: queued "${candidate.title}" for deletion on MAL (Exact Match).`, 'info');
          }
        } else {
          activeCandidate = null;
        }
        return;
      }
      return;
    }

    // Re-adding or saving an entry cancels any earlier queued deletion for that media.
    if (
      ev.phase === 'response' &&
      queryStr.includes('SaveMediaListEntry') &&
      ev.variables?.mediaId &&
      ev.ok === true &&
      !ev.errors?.length &&
      Boolean(ev.data?.SaveMediaListEntry)
    ) {
      const mediaId = Number(ev.variables.mediaId);
      ctx.log.debug('SaveMediaListEntry intercepted, un-queuing any pending deletion for mediaId:', mediaId);
      removePendingDelete(mediaId, 'ANIME');
      removePendingDelete(mediaId, 'MANGA');
    }
  });

  ctx.listen(
    document,
    'keydown',
    (e) => {
      if ((e as KeyboardEvent).key === 'Escape') {
        activeCandidate = null;
      }
    },
    true
  );

  // Capture clicks before Element UI stops propagation or closes the modal DOM.
  ctx.listen(
    document,
    'click',
    (e) => {
      if (ctx.get('syncMode') !== 'exact') return;
      const target = e.target as HTMLElement;
      if (!target) return;

      // Backdrop or close-button clicks dismiss the dialog without deleting.
      if (
        target.classList.contains('el-message-box__wrapper') ||
        target.classList.contains('el-dialog__wrapper') ||
        target.closest('.el-message-box__headerbtn, .el-dialog__headerbtn, .el-message-box__close, .el-dialog__close')
      ) {
        activeCandidate = null;
        return;
      }

      const deleteBtn = target.closest('.delete-btn, .delete, button, [role="button"]') || target;
      const btnText = (deleteBtn.textContent || '').trim().toLowerCase();

      const isDeleteClick =
        target.classList.contains('delete-btn') ||
        target.classList.contains('delete') ||
        btnText === 'delete' ||
        btnText.includes('delete list entry');

      if (isDeleteClick) {
        const candidate = extractDialogMedia(target);
        if (candidate) {
          activeCandidate = candidate;
        }
        return;
      }

      const inWarningBox = !!target.closest('.el-message-box, .el-message-box__wrapper');
      const isOkClick =
        btnText === 'ok' ||
        target.classList.contains('el-button--primary') ||
        !!target.closest('.el-message-box__btns .el-button--primary');

      if (isOkClick && inWarningBox) {
        if (!activeCandidate) {
          const candidate = extractDialogMedia(document.body);
          if (candidate) activeCandidate = candidate;
        }
        return;
      }

      if (btnText === 'cancel' && inWarningBox) {
        activeCandidate = null;
        return;
      }

      if (btnText === 'save' || target.classList.contains('save-btn')) {
        const candidate = extractDialogMedia(target);
        if (candidate) {
          removePendingDelete(candidate.mediaId, candidate.type);
        }
      }
    },
    true
  );

  ctx.onCleanup(() => {
    activeCandidate = null;
    activeRouteMedia = null;
  });
}
