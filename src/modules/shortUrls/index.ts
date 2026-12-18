import { defineModule } from '../../core/registry';

defineModule({
  id: 'removeTitle',
  key: 'linkShortenerEnabled',
  section: 'AniList Enhancements',
  layer: 'preload',
  requiresReload: true,
  legacy: ['linkShortenerEnabled', 'shortAniListUrlsEnabled', 'shortAniListUrls'],
  title: 'Short AniList URLs',
  help: 'Remove the title slug from AniList anime, manga, staff, and character URLs.',
  setup(ctx) {
    // Match only root entity URLs with a trailing slug; lookahead `(?=[?#]|$)` preserves sub-pages
    // such as `/anime/123/slug/characters` or `/reviews` intact.
    const SLUG_HREF = /^(?:https:\/\/anilist\.co)?\/(?:manga|anime|staff|character)\/\d{1,10}\/./;
    const strip = (s: string): string =>
      s.replace(/^((?:https:\/\/anilist\.co)?\/(?:manga|anime|staff|character)\/\d{1,10}\/)[^/?#]+\/?(?=[?#]|$)/, '$1');

    /** Strips the title slug from `location` via `ctx.silently` so SPA nav listeners do not re-fire. */
    function fixLocation(): void {
      if (
        !/anilist\.co\/(manga|anime|staff|character)\//.test(location.href) ||
        !/\/\d{1,10}\/./.test(location.href)
      )
        return;
      const cur = location.pathname + location.search + location.hash;
      const next = strip(cur.replace(/^https:\/\/anilist\.co/, ''));
      if (cur !== next) ctx.silently(() => history.replaceState(history.state, '', next));
    }

    /**
     * Rewrites slugged entity `<a href>` attributes under newly inserted DOM nodes.
     * @param nodes Inserted DOM nodes or root containers to scan.
     */
    function fixLinks(nodes: NodeList | Node[] | ArrayLike<Node>): void {
      for (const node of Array.from(nodes)) {
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        const links = el.matches('a[href]') ? [el] : el.querySelectorAll('a[href]');
        for (const a of links) {
          const href = a.getAttribute('href');
          if (href && SLUG_HREF.test(href)) {
            const next = strip(href);
            // Skip setAttribute when unchanged (e.g. sub-pages) to avoid needless mutation cycles.
            if (next !== href) a.setAttribute('href', next);
          }
        }
      }
    }

    fixLocation();
    ctx.onNav(fixLocation);
    ctx.onBodyMutation((muts) => {
      for (const m of muts) if (m.addedNodes.length) fixLinks(m.addedNodes);
    });
    ctx.ready(() => fixLinks([document.body]));
  }
});
