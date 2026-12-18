/** Inner SVG path/shape markup keyed by icon name for inline 24x24 Lucide-style icons. */
export const ICONS = {
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  resync: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
  list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
  sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  edit: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  chevron: '<polyline points="6 9 12 15 18 9"/>'
} as const;

/**
 * Builds an accessible, decorative inline SVG icon string.
 * @param name Key from `ICONS` selecting the path markup.
 * @param size Square pixel width and height (defaults to `18`).
 * @returns Inline `<svg>` markup string.
 */
export const icon = (name: keyof typeof ICONS, size = 18): string =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;

/**
 * Finds the outermost element (below `document.body`) whose trimmed text matches `text` exclusively.
 * @param text Exact trimmed text content to match.
 * @returns Matching element, or `null` if `document.body` is unattached or no match exists.
 */
export function findExactText(text: string): HTMLElement | null {
  if (!document.body) return null;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t: Node | null; (t = walker.nextNode()); ) {
    if (t.nodeValue?.trim() !== text || !t.parentElement) continue;
    let el: HTMLElement = t.parentElement;
    // Walk up past wrapper spans/icons so callers receive the clickable nav/tab item rather than an inner span.
    while (el.parentElement && el.parentElement !== document.body && el.parentElement.textContent?.trim() === text) {
      el = el.parentElement;
    }
    return el;
  }
  return null;
}
