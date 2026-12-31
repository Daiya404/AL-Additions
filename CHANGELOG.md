# Changelog

All notable changes to AL Additions are listed here, newest first.

Each version groups changes under **Added**, **Changed** and **Fixed**. Larger releases also include **Highlights** and **Upgrade notes**.

---

## Unreleased

### Fixed

- **AniList Fast Load:** fixed **Skip Off-Screen List & Feed Rows** leaving anime/manga lists stretched after zooming in Firefox-based browsers, dropping hovered **Relations** cards out of their row, clipping search hover popups, and misplacing review vote badges.

---

## 0.11.0

### Added

- **Extended List Sort Options:** adds a new toggle under **AniList Enhancements** that puts an ascending/descending button (shown as sort bars) beside the user anime/manga list **Sort** dropdown, so every built-in AniList sort works in both directions without duplicate dropdown entries. Composes cleanly with **Fuzzy Search** and category subroutes (excluding `/compare`).
- **AniList Fast Load:**
  - Split into 7 plain-English sub-switches (**Cache Site API Requests**, **Cache User List Loads**, **Preload Next Pages**, **Start Page Requests Earlier**, **Lazy Media Loading**, **Skip Off-Screen List & Feed Rows**, and **Batch Page-Change Watchers**). Dependent options lock live in Settings via reusable `dependsOn` / `dependsOnAny` sibling locking without clearing saved values.
  - Added transient-error stale fallback and `rpcRoutes:v1` route learning/hover prefetch (auth headers stripped, sharing the `12/min` prefetch budget) for background Worker RPC loads.
- **Compare View:**
  - Added a **Lists** filter section (**Both lists**, **Only yours**, and **Only theirs**; only **Both lists** is enabled by default) above **Status** so you can inspect entries present on only one user's list without affecting the default shared-only view. Missing-side cells show muted `Not on list` status and `—` score (always sorted below real entries, including `0`-scored shared rows), status counts update dynamically for the selected **Lists** buckets, **Select all** / **Clear all** stay scoped to **Status**, and one-sided options disable automatically if full-list loading falls back to AniList's native compare query.
  - Added a title search input at the top of the **Filter** card (matching across `userPreferred`, `romaji`, `english`, and `native` titles, with a clear `×` button and a `· Search` indicator on the collapsed mobile badge). When **Fuzzy Search → User Anime/Manga Lists** is enabled, Compare View reuses it via an internal service contract with `/animelist` parity (typos, acronyms, CJK, and catalog synonyms when no strong substring match exists).

### Changed

- **AniList Fast Load:**
  - Enabled all 7 sub-switches by default (turning on **Lazy Media Loading**, **Skip Off-Screen List & Feed Rows**, **Batch Page-Change Watchers**, and **Start Page Requests Earlier**), decoupled **Cache User List Loads** from `fetch` caching, and updated **Start Page Requests Earlier** to work whenever either cache option is enabled.
  - Raised fresh cache TTL to **3 min** for slow-changing pages (`User`, favorites, stats, anime/manga/character/staff/studio, and pure `followers`/`following` lists), raised stale error fallback to **10 min**, and increased the Worker RPC cache cap from `32` to `64`.
  - Exempted hero cover posters (`.cover-wrap img.cover`, `fetchPriority="high"`), profile avatars, and the nav logo from lazy loading, and expanded off-screen row skipping to search results, favorites grids, relations, characters/staff, recommendations, and reviews.
- **List Score & Progress Editor:** starts fetching media metadata and viewer score format in parallel immediately on route entry (instead of waiting for hydration timers or `.sidebar > .data`) and mounts the panel as soon as the sidebar appears without postponing on busy DOM updates.

### Fixed

- **Extended List Sort Options:** prevented list rows from briefly bouncing taller when changing or reversing the sort order.
- **MyAnimeList & Nyaa Links:** raised the title's MAL/Nyaa and edit-mapping icons so they line up better with the title text.

---

## 0.10.3

### Fixed

- **Fuzzy Search (User Lists):** fixed AniList's **Random List Entry** button doing nothing when a misspelled title returns 0 native matches. Pools the active sections' fuzzy-augmented `filteredEntries` for Vue's `filteredListEntries()` (respecting active section and non-title filters, restoring cleanly on route exit), with a capture-phase click fallback on `.filters .random-btn` when running without the Vue hook.

---

## 0.10.2

### Fixed

- **Fuzzy Search (User Lists):** replaced static DOM row injection on Vue-backed AniList user lists with native `<list-section>` `filteredEntries` augmentation (keeping the DOM fallback when Vue is unavailable). Fuzzy matches now follow any active built-in or custom sort mode, respect non-title filters (such as format and country), support normalized Vuex `listEntry` IDs and Firefox/Floorp Xray wrappers, and cleanly restore native filtering when clearing the search or leaving the page.
- **List Category Subroutes:** kept **Fuzzy Search**, **AniList → MyAnimeList Sync**, and **Airing Progress Indicator** active when navigating to list category subroutes (`/user/{username}/animelist/{category}`, `/user/{username}/mangalist/{category}`, and ownerless `/(anime|manga)list/{category}` pages), while continuing to exclude `/compare`.

---

## 0.10.1

### Fixed

- **Tampermonkey (`GM_*` APIs):** guarded `GM_*` function lookups against a `TypeError` thrown by Tampermonkey's sandbox `Proxy.hasOwnProperty` on Chromium and Firefox, fixing **Anime Opening & Ending Songs**, userscript manager menu commands (such as **Backfill Missing Media Dates** and sync actions), and other `GM_*` calls (`GM_xmlhttpRequest`, `GM_registerMenuCommand`, `GM_download`, and storage listeners/helpers).

---

## 0.10.0

### Highlights

- **Fuzzy Search:** Typo-tolerant, prefix, and acronym search across AniList browse & quick search, user anime/manga lists, and character/staff search, powered by a local IndexedDB catalog.
- **Missing Date Backfill:** A new tool (opened from your userscript manager menu) that scans your AniList activity history to recover missing start and completion dates on anime and manga entries.
- **Live Settings & Modular Lifecycle:** Features that do not hook page startup now apply immediately when you press **Save** without reloading the page. Browser `alert()` and `confirm()` popups have been replaced with themed in-page dialogs.

### Added

- **Fuzzy Search:**
  - Added under **AniList Enhancements** with three independent sub-options (all off by default): **Anime & Manga Search**, **User Anime/Manga Lists**, and **Characters & Staff Search**.
  - Supports typo tolerance, partial/prefix matching, acronyms, synonyms, and CJK titles while respecting active Browse search filters (genres, tags, year, season, format, status, origin, source, streaming site, and adult content).
  - Maintains a local IndexedDB catalog (`ala_catalog_v1`) that passively learns from AniList traffic, indexes top entries in the background, and falls back to live word-probe queries when needed.
- **Missing Date Backfill:**
  - Added under **AniList Enhancements**, with a **Backfill Missing Media Dates** command in your userscript manager menu.
  - Supports **Fast Scan** (targeted batches of 10 titles missing dates) and **Full Feed Scan** (walks your account activity feed), with Pause/Resume, title filtering, **Select All** / **Unselect All** / **Confirmed Only** selection helpers, and optional assumed start dates derived from finish dates.
  - Configurable **Media Scope** (Anime only, Manga only, or Both), **Activity Scan Order** (Oldest first or Newest first), **Also fix incomplete dates**, and **Extra pacing delay (ms)**.
- **Compare View:** added a **Show Cover Images** option (enabled by default) to show small cover thumbnails beside each title, along with a dedicated loading indicator box while the full comparison list is fetched.
- **Manual Mappings & Sync Audit:** now has its own enable toggle (**Manual Mappings & Sync Audit**), which automatically enables when you save or import mappings.
- **Settings & Diagnostics:**
  - Feature cards now display status notes for unmet dependencies, host restrictions, standalone script conflicts, and runtime errors.
  - **Developer Mode** now uses structured per-module and per-subsystem debug toggles (Core & Observer, Settings & Backup, AniList API, MyAnimeList API, Fast Load + Web Worker RPC, Sync, Compare View, Media Info, Tier Labels, Date Backfill, and Fuzzy Search).

### Changed

- **Settings:** section dropdowns now start collapsed by default; live-reloadable modules apply immediately on **Save** without a page reload, while startup modules prompt **Save and reload**.
- **Dialogs:** replaced native browser `alert()` and `confirm()` popups across Settings, Sync, Manual Mappings, and Song Search Providers with themed in-page modals.
- **AniList Fast Load:**
  - Removed obsolete DOM micro-optimisation experiments (`fastInnerText`, selector probe memoisation, and standalone Tier Labels DOM workarounds).
  - Moved learned routes, user maps, and worker templates from `localStorage` to userscript storage (cleaning up legacy `alfl:*` `localStorage` entries).
  - Scoped GraphQL cache keys by field selection and auth context so partial queries and `MediaListCollection` queries with extra fields do not collide, and routed fetch/Web Worker hooks through shared core hooks so other modules coexist cleanly.
- **Sync:**
  - Exact Match deletion tracking now hooks AniList's GraphQL layer (covering both `fetch` and Web Worker requests) and only queues a deletion after `DeleteMediaListEntry` succeeds.
  - When retrying MAL HTTP 400 rejections, capping episode/chapter/volume counts to MAL's total is now attempted before dropping start/finish dates.
  - Sync state and caches moved to module-scoped storage with automatic migration from older keys.
- **Banner Downloader:** added a blob-fetch download fallback if `GM_download` stalls or errors before falling back to opening the image in a new tab, and watches banner style/class updates dynamically.
- **Browse Tag Rank Filter:** ignores excluded tags/genres (`excludeGenres`/`excludeTags`) and updates the search URL without forcing an initial page reload.
- **Userscript permissions:** added `GM_addValueChangeListener`, `GM_listValues`, and `GM_removeValueChangeListener`; removed the unused `api.animethemes.moe` `@connect` entry.

### Fixed

- **List Score & Progress Editor:** no longer overwrites a `REPEATING` status or re-completes an unchanged entry when editing only the score, and allows decreasing progress even if the current count exceeds the media's total.
- **Tier Labels:** fixed 3-smiley (`POINT_3`) format detection in Compare View, improved CSS color parsing/previews in the tier editor, and ensured tier badges are cleanly removed when the module is disabled.
- **Sync & Audit:**
  - Orphaned MAL Entries audit now tracks anime and manga IDs separately and displays API fetch errors instead of falsely reporting no orphans.
  - Exact Match verifies entry removal on AniList before deleting during incremental syncs, protects AniList-Only (ignored) entries' MAL IDs from orphan auto-deletion, and skips orphan auto-deletion when lookups or updates encountered errors or conflicts.
- **Backups:** rejects whitespace-only passwords, validates backup payloads more strictly, prevents concurrent imports, and automatically enables **Manual Mappings & Sync Audit** when importing a backup that contains overrides.
- **MyAnimeList & Nyaa Links:** improved Unicode title tokenization for Nyaa searches and dynamically updates the edit icon and tooltip when Manual Mappings is toggled or edited.

### Upgrade notes

- Your userscript manager may ask you to approve the new `GM_addValueChangeListener`, `GM_listValues`, and `GM_removeValueChangeListener` permissions.
- **Fuzzy Search** and **Missing Date Backfill** start disabled by default — turn them on in **AniList → Settings → AL Additions**.
- **Manual Mappings & Sync Audit** now has its own feature toggle; existing saved overrides are preserved and will enable it automatically.
- **Developer Mode** debug options were restructured into per-module channels; check **Advanced → Developer Mode** if you previously used custom debug switches.

---

## 0.9.1

### Highlights

- **Anime OP/ED songs now use AnimeThemes' new GraphQL API.** The old JSON API is deprecated, so the module has been moved to the new service. Theme data, credits and links come from the same source, now through a more reliable connection.
- **Multi-version themes in one card.** An OP or ED with several versions (v1, v2, v3, …) now appears as a single card with a row per version. Click a row to play that version's video directly beneath it.
- **Cleaner lists for long-running shows.** Themes that share the same number are merged into one card with readable language and release labels (such as `Japanese v1`, `English` or `English - 4Kids`). Openings and Endings each show 5 items at first, with a **Show all** button for the rest.

### Added

- **Anime OP/ED songs:** a combined card for themes with two or more versions, with clickable version rows that show each version's episodes and notes.
- **Anime OP/ED songs:** themes with the same type and number (for example, a Japanese version and an English dub of OP1) are now combined into one card instead of appearing as duplicate entries. Each version gets a readable label, and a different song title is shown when a version uses one (such as an English dub title).
- **Anime OP/ED songs:** Openings and Endings each show the first 5 items, with a **Show all (N)** / **Show less** button that expands the rest with a smooth animation. Any video playing in a section you collapse is paused.
- **Anime OP/ED songs:** direct links to Spotify, YouTube, YouTube Music and Apple Music when AnimeThemes provides them for a song. If no direct link exists, the usual search link is used.
- **Anime OP/ED songs:** smooth open and close animations for the video player, matching the Settings panel. Switching between versions opens and closes in sync. Animations are turned off if your system is set to reduce motion.

### Changed

- **Anime OP/ED songs:** theme requests now go to `rs.animethemes.moe` (GraphQL) instead of `api.animethemes.moe`, and the script's network permissions are updated to match.
- **Anime OP/ED songs:** performer credits now list only performers and featured artists. Composers, lyricists and arrangers are no longer shown as artists. Credits are ordered by relevance, repeated unit or member credits are merged, and featured artists display as `Main feat. Featured`. Search links still use the clean artist name.
- **Anime OP/ED songs:** when you collapse a section, the page now follows the button smoothly on narrow and mobile layouts instead of jumping to the bottom, and stays still on desktop when a taller column keeps the page height unchanged. It stops following as soon as you scroll yourself.
- **Anime OP/ED songs:** versions are sorted in order, and episode lists are sorted numerically with repeated episodes removed. Both ranges (`1-12`) and lists (`1, 3, 5`) are now labelled "eps".
- **Anime OP/ED songs:** when several videos are available, web videos are preferred over Blu-ray rips.
- **Anime OP/ED songs:** custom and search-based providers (such as YouTube Theme, YouTube JP, AniPlaylist and your own presets) always use their configured search templates.
- **Anime OP/ED songs:** the theme cache has been reset, so themes are fetched again on your first visit to each anime page.

### Fixed

- **Anime OP/ED songs:** the video player now reserves a 16:9 area, so the page no longer jumps while the video loads.
- **Anime OP/ED songs:** clicking versions in quick succession no longer breaks the player while it is still closing.

### Upgrade notes

- Your userscript manager may ask you to approve the new `rs.animethemes.moe` network permission. Accept it for OP/ED themes to keep working.
- No settings changes are needed. Your saved search providers and presets are kept.

---

## 0.9.0

### Highlights

- **No more AniList connection step.** AL Additions now uses the AniList account you're already logged into in your browser. There is no "Connect AniList" button or authorization tab anymore. If you're logged in, everything just works. If not, you'll see a "Log in to AniList" prompt.
- **Faster, smarter data loading.** Recently loaded AniList data is now reused instead of requested again. Features load faster and you're less likely to hit AniList's rate limits. Syncs always fetch fresh data, so results stay accurate.

### Added

- **Compare View:** a clear message when you and the other user have nothing in common.
- **Developer Mode:** an **Export Raw JSON** option for troubleshooting. It is unencrypted and includes your MAL credentials, so keep that file private.

### Changed

- **Compare View:** both lists are now loaded in full and the comparison table is built for you, instead of scrolling the page to load more entries. Sorting and status filters apply to the whole list, and the sidebar shows a loading indicator.
- **Sync:** now runs only on AniList pages, since it relies on your AniList login. MyAnimeList's site is still used to connect your MAL account.
- **Sync panel:** shows what's needed next, either "Log in to AniList" or "Connect MyAnimeList".
- **Settings:** Connected Accounts now lists only MyAnimeList.
- **Backups:** AniList login details are no longer included. Older backups that contain them still import fine; those values are ignored.
- **Tier Labels:** "Show on Average & Mean scores" is now **"Show on Weighted Score"** and only affects the Weighted Score. It is off by default.

### Fixed

- **Updates:** update checks now correctly come from GitHub instead of Greasy Fork, as intended since 0.6.2. This was missing in 0.8.2.
- **Compare View:** if the full list can't be loaded, it falls back to AniList's original table instead of breaking.
- **Fast Load:** improved reliability when switching between users' lists, and it no longer prefetches lists on compare pages.
- **Media Info:** shows a clearer message if your AniList session can't be verified, and rechecks automatically after you log in.

### Upgrade notes

- You don't need to reconnect AniList. Just make sure you're logged in to AniList in the same browser. Any previously stored AniList token is removed automatically.
- If you had "Show on Average & Mean scores" on for Tier Labels, check Settings. The renamed Weighted Score option starts off.

---

## 0.8.2

### Added

- **Sync Overrides:** an **Import / Export** tab in the Manual Mappings window, with a raw JSON editor, validation, one-click copy to clipboard, and the choice to replace or merge mappings.
- **Anime Themes & Songs:** customizable search shortcut icons next to each OP/ED song, with links to YouTube, Spotify, Apple Music, AniPlaylist and more.
- **Anime Themes & Songs:** a template-based search link system supporting details such as `{title}`, `{artist}`, `{anime}`, native Japanese titles, release year, season and theme codes like `{theme}`.
- **Anime Themes & Songs:** a settings window for reordering active shortcuts, creating custom presets, and importing or exporting them as JSON.

### Changed

- **Title Matching:** titles are now scored using whole-word checks and token similarity, so a base franchise title no longer outranks a specific sequel or sub-arc.

### Fixed

- **Title Matching:** punctuation such as semicolons, slashes and hyphens is now handled properly, so titles like **Steins;Gate** and **Fate/stay night** match consistently across sources.
- **Sync Overrides:** long titles no longer cause sideways scrolling in the Overrides and Sync Audit windows. Titles are shortened with an ellipsis, and the full title shows on hover.

---

## 0.8.1

### Changed

- **Compare View:** the automatic list loading limit is raised to 100 pages (about 3,000 entries).

### Fixed

- **Compare View:** the status filter now hides rows correctly. A styling conflict had been preventing it, and the related classes are now cleaned up properly when leaving the page.

---

## 0.8.0

### Highlights

- **Rebuilt from the ground up.** The script was reorganized from a single hand-maintained file into a modular TypeScript project built with Vite. The release file is generated from it, and development now includes type-checking, automated checks and version-bump tooling.
- **AniList Fast Load is now built in.** Includes lazy media loading, off-screen row optimization, batched page updates, request caching and de-duplication, stale-cache fallback, and prefetching around navigation. Genre and tag data is cached for 24 hours. Media-list data is cached briefly in memory and cleared whenever you make a change.
- **AniList Tier Labels is now built in.** Adds configurable score-tier badges to lists, cards, browse and comparison views. Tier ranges, labels and colors can be edited in Settings, and AniList's different scoring formats are detected automatically.
- **Features are now off by default.** On a clean install, turn on the features you want in Settings. See the upgrade notes below.

### Added

**Compare View**

- Sorting by title, your score, or the other user's score, in ascending or descending order.
- Status filters for both users, with live counts and a compact dropdown on narrow and mobile screens.
- Automatic full-list loading, so comparisons and filters include entries beyond the first rows shown.

**AniList → MyAnimeList sync**

- Separate automatic-sync toggles and intervals for anime and manga.
- **Update Only** and **Exact Match (Mirror)** sync modes. Update Only leaves MAL entries alone when you remove them from AniList. Exact Match can remove the matching MAL entries. In Exact Match, removals are queued with protection against accidental re-adds, and automatic deletion has a safety limit.
- **Manual Mappings & Sync Audit:**
  - Set custom MAL ID mappings.
  - Mark entries as **AniList-Only (Ignored)**.
  - Review unmatched AniList titles and MAL entries missing from AniList.
  - Delete orphaned MAL entries after confirmation.
  - Live AniList previews and shortcuts to media pages, batch refresh of outdated info, and filtering of audit results.
- Account connect and disconnect controls, with connection status shown in Settings.

**Settings, backup and diagnostics**

- Settings are now grouped into collapsible sections, with controls for all built-in modules.
- Settings export and import using a compressed `.settings` backup, with optional password encryption. Credentials are kept separate from normal backups and can be included in a password-protected backup.
- **Developer Mode** with separate console logging for Fast Load, Sync, Compare View, Media Info, Tier Labels and the core page observer.
- Automatic migration of recognized older settings, including Tier Labels settings, and support for importing older JSON, text and GZIP backups.

### Changed

- **Compare View:** improved column hover highlighting for different background brightness, and fixed score-format handling on comparison pages.
- **Sync:** account changes, settings migration and resets are handled more carefully. Matching stays conservative, so uncertain matches are never guessed.
- **Page updates:** improved navigation detection and batched updates, and the script now ignores its own interface changes, reducing unnecessary work.
- **Anime OP/ED songs:** empty theme searches are now remembered for 12 hours instead of seven days, and interface repairs are debounced.
- **Manga matching:** title length is now considered and the minimum match threshold is higher, reducing wrong MangaUpdates matches.
- **Script info:** standardized source, homepage, support, download and update links, and added the permissions needed by the new features.

### Fixed

- **Media Info:** shows a Connect AniList prompt when logged out, updates an entry's status when progress reaches the total, stops endlessly retrying after repeated failures, and no longer clips large episode or chapter numbers against the stepper buttons.
- **Nyaa search:** the search tab now opens directly from your click, so browsers no longer block it while the MAL ID is looked up.
- **Airing Progress Indicator:** failed update requests no longer cause unhandled errors.
- **Settings:** number inputs are clamped and rounded, imported settings are validated more thoroughly, and stale rate-limit countdowns are fixed.
- **Short AniList URLs:** the title is removed only when it is the last part of the address, so sub-pages like `/characters` keep working.
- **Tier Labels:** badges refresh when AniList re-renders a page or a score changes, and page scans are throttled.

### Existing features retained

Browse Tag Rank Filter, Short AniList URLs, Anime/Manga Banner Downloader, MyAnimeList and Nyaa links, Keyframe Staff List links, List Score & Progress Editor, Airing Progress Indicator, Anime OP/ED songs, and one-way AniList → MAL sync.

### Upgrade notes

- Because features now default to off, an update may disable features for users who have never saved their Settings. If you've already configured Settings, your choices are kept and newly added options start off. Check Settings after updating and re-enable anything you want.
- If the standalone Fast Load or Tier Labels script is installed, AL Additions detects it and pauses its own version. Your saved preference is kept.
- In **Exact Match (Mirror)** mode, removing an entry from AniList may delete it from MAL. Use **Update Only** if you don't want that.
- Keep encrypted backups and credentials private.

---

## 0.7.2

### Changed

- **Credits:** rewritten so every contributor links to their profile and each borrowed feature links to the original script or repository.
- **Credits:** MALSync is credited as inspiration for the sync and for the episode/chapter and score embedding, not as copied code.
- **Credits:** added a note that everything not credited, such as the Keyframe Staff List button and the List Score & Progress Editor, is original work.
- **Script info:** `@homepageURL` now points to the GitHub repository.

### Fixed

- **Credits:** Anisongs is now credited to Morimasa, the Banner Downloader to trevor229 (previously listed as DJ-TrainR3k), and MatiX221 is listed under the correct name.

---

## 0.7.1

### Changed

- Full code review. No functional bugs were found in the sync, rate limiting, caching or feature modules, so none of that code was changed.

### Fixed

- **Settings:** the AniList Fast Load row now stacks vertically on narrow screens, so the button no longer squeezes the text.
- **Settings:** the Fast Load link now has a descriptive accessible label for screen readers.
- **Code:** fixed a misplaced comment above the credits list.

---

## 0.7.0

### Added

- **Settings:** a "Get it" button that opens the Greasy Fork page for AniList Fast Load, the companion performance script. The row is hidden automatically if Fast Load is already installed.
- Added the `unsafeWindow` permission, used only to detect Fast Load. The button is a plain link that opens in a new tab and makes no network requests.

---

## 0.6.2

### Changed

- **Releases:** GitHub is now the source of truth, and Greasy Fork syncs from this repository.
- **Updates:** update links now point to the GitHub raw file (Greasy Fork replaces them with its own on its hosted copy).

### Fixed

- **README:** installation instructions corrected.

---

## 0.6.1

- Initial version tracked in this repository.
- See the userscript source and Greasy Fork release history for the full earlier history.
