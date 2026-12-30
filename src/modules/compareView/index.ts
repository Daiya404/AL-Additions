import { defineModule } from '../../core/registry';
import { COMPARE_CSS } from './styles';
import { createCompareState, isComparePage, resetCompareFilters } from './data';
import { cleanupCompareView, refreshActiveCompareFilter, setNativeEmptySuppressed, setupCompareView } from './dom';
import { createCompareRpcBlocker, loadAllEntriesViaMediaList } from './loader';

export {
  STATUSES,
  normalizeStatus,
  getEntryMediaId,
  getEntryData,
  compareEntries,
  type EntryData
} from './data';

defineModule({
  id: 'compareView',
  key: 'compareViewEnabled',
  section: 'AniList Enhancements',
  layer: 'preload',
  requiresReload: true,
  title: 'Compare View Improvements',
  help: 'Sort lists by title or scores, auto-load complete compare list, and filter by status with responsive mobile dropdown.',
  options: [
    {
      key: 'compareViewCovers',
      type: 'toggle',
      def: true,
      title: 'Show Cover Images',
      help: 'Display small anime/manga cover thumbnails to the left of each title in Compare View.'
    }
  ],
  debug: {
    label: 'Compare View',
    title: 'Compare View Debug',
    help: 'Log list comparison data loading, score diffs, sorting, and filtering passes.'
  },
  setup(ctx) {
    ctx.addStyle(COMPARE_CSS);
    ctx.ownUi('#ala-compare-sidebar');

    const showCovers = ctx.get<boolean>('compareViewCovers');
    const state = createCompareState();
    // Registered at preload so AniList's paginated compareWithAuthList query is intercepted before firing.
    ctx.hooks.blockRpc(createCompareRpcBlocker(state));

    ctx.services.onAvailable('fuzzySearch:matchMedia', (svc) => {
      state.fuzzyMatcher = svc;
      state.fuzzySession = null;
      if (state.activeQuery.trim()) {
        refreshActiveCompareFilter(state);
      }
      return () => {
        if (state.fuzzyMatcher === svc) {
          state.fuzzyMatcher = null;
          state.fuzzySession = null;
          if (!state.disposed && state.activeQuery.trim()) {
            refreshActiveCompareFilter(state);
          }
        }
      };
    });

    ctx.onRoute(
      () => isComparePage(),
      (rc) => {
        if (state.disposed) return;
        state.currentRoute = rc.pathname;
        resetCompareFilters(state);
        cleanupCompareView(state);
        // Suppress AniList's premature "no entries in common" flash while full lists are still loading.
        setNativeEmptySuppressed(true);

        const checkView = rc.debounce(() => {
          if (state.disposed || state.isMutatingDOM || !isComparePage()) return;
          if (state.isCompareLoaded) return;

          const compareRoot = document.querySelector<HTMLElement>('.compare:not(#ala-compare-table)');
          if (!compareRoot) return;

          const header = compareRoot.querySelector<HTMLElement>('.entry.header');
          const entries = Array.from(compareRoot.querySelectorAll<HTMLElement>('.entry:not(.header)'));

          // Re-run setup when Vue mounts .compare or appends fallback rows before full load completes.
          if (!compareRoot.dataset.alaCompareInit || (!state.isCompareLoaded && entries.length !== state.lastProcessedCount)) {
            state.lastProcessedCount = entries.length;
            setupCompareView(rc, state, compareRoot, header, entries, (root, sidebar) => {
              void loadAllEntriesViaMediaList(ctx, rc, state, root, sidebar, showCovers);
            });
          }
        }, 60);

        rc.ready(checkView);
        rc.onBodyMutation(() => {
          if (!state.disposed && !state.isMutatingDOM) {
            checkView();
          }
        });
        return () => {
          state.currentRoute = '';
          cleanupCompareView(state);
        };
      }
    );
    ctx.onCleanup(() => {
      state.disposed = true;
      state.currentRoute = '';
      cleanupCompareView(state);
    });
  }
});
