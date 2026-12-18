import { Core } from './observer';
import type { CleanupFn, CssSource } from '../types';

const styleRefCounts = new Map<string, number>();
// Generation token prevents a deferred Core.ready callback from clobbering a newer style with the same ID.
const styleGenerations = new Map<string, number>();

/**
 * Ensures a non-empty DOM/style ID has the `ala-` prefix without double-prefixing.
 * @param id Raw DOM or style element ID.
 * @returns Prefixed ID, or `''` when `id` is blank.
 */
export function prefixAlaId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('ala-') ? trimmed : `ala-${trimmed}`;
}

/**
 * Injects or updates a `<style>` element in `<head>` (or `<html>` before head/ready)
 * with ref-counted removal so shared style IDs stay mounted until the last caller disposes.
 * @param id Style element ID (normalized with the `ala-` prefix).
 * @param css CSS text or lazy factory returning CSS text.
 * @returns Idempotent cleanup that decrements the ref count and removes the element at zero.
 */
export function addStyle(id: string, css: CssSource): CleanupFn {
  const styleId = prefixAlaId(id) || 'ala-style';
  let disposed = false;
  let cancelReady: CleanupFn | null = null;
  styleRefCounts.set(styleId, (styleRefCounts.get(styleId) || 0) + 1);
  const myGen = (styleGenerations.get(styleId) || 0) + 1;
  styleGenerations.set(styleId, myGen);

  const mount = () => {
    if (disposed || styleGenerations.get(styleId) !== myGen) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const text = typeof css === 'function' ? css() : css;
    const existing = document.getElementById(styleId);
    if (existing) {
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    const s = document.createElement('style');
    s.id = styleId;
    s.textContent = text;
    parent.appendChild(s);
  };

  if (document.head) {
    mount();
  } else {
    cancelReady = Core.ready(mount);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    cancelReady?.();
    cancelReady = null;
    const nextCount = (styleRefCounts.get(styleId) || 1) - 1;
    if (nextCount <= 0) {
      styleRefCounts.delete(styleId);
      styleGenerations.delete(styleId);
      document.getElementById(styleId)?.remove();
    } else {
      styleRefCounts.set(styleId, nextCount);
    }
  };
}
