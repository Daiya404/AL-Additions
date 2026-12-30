# AL Additions

AL Additions is a userscript that adds practical tools to [AniList](https://anilist.co/): list editing, airing indicators, OP/ED themes, quick links, score-tier labels, fuzzy search, extended list sorting, date backfill, compare-view improvements, performance optimisations, and a one-way **AniList → MyAnimeList sync**.

| Project detail | Information                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **Version**    | 0.11.0 ([changelog](./CHANGELOG.md))                                                                                            |
| **License**    | [GPL-3.0-or-later](./LICENSE)                                                                                                   |
| **Author**     | [Daiya](https://github.com/Daiya404)                                                                                            |
| **Install**    | [GitHub userscript](https://raw.githubusercontent.com/Daiya404/AL-Additions/main/al-additions.user.js)                          |
| **Requires**   | A userscript manager such as [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/) |

> **First setup:** Most enhancement modules are disabled by default on a clean install. After installing, open **AniList → Settings → AL Additions** and enable the features you want.

---

## Contents

- [AL Additions](#al-additions)
  - [Contents](#contents)
  - [Why this exists](#why-this-exists)
  - [Features](#features)
    - [Feature notes](#feature-notes)
  - [Installation](#installation)
  - [Settings](#settings)
    - [Notable settings](#notable-settings)
    - [Defaults and upgrades](#defaults-and-upgrades)
  - [AniList → MyAnimeList sync](#anilist--myanimelist-sync)
    - [Connect your accounts](#connect-your-accounts)
    - [Using the sync panel](#using-the-sync-panel)
    - [Automatic sync](#automatic-sync)
    - [Sync modes — read before choosing](#sync-modes--read-before-choosing)
    - [Manual mappings and audit](#manual-mappings-and-audit)
    - [How matching and updates work](#how-matching-and-updates-work)
    - [Disconnecting and resetting](#disconnecting-and-resetting)
  - [Backup and account security](#backup-and-account-security)
  - [Privacy and permissions](#privacy-and-permissions)
  - [Troubleshooting](#troubleshooting)
    - [Reporting bugs or requesting features](#reporting-bugs-or-requesting-features)
  - [Development](#development)
  - [Credits](#credits)
  - [License](#license)

## Why this exists

I wanted these features without making AniList feel unnecessarily slow. Some began as separate userscripts; AL Additions brings them together, fixes and extends them, and shares core navigation and DOM-observation work. The project combines day-to-day AniList improvements with optional performance tools and cautious AniList-to-MAL syncing.

**AI disclosure:** AI tools, including Claude and ChatGPT, assisted substantially with the code. I direct the project, test it, and maintain it.

---

## Features

Each feature can be enabled or disabled in **AniList Settings → AL Additions → Settings**. Most features are off by default; check the setting before expecting them to appear.

| Feature                           | What it does                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AniList → MAL Sync**            | One-way anime and manga list sync, with manual or scheduled runs, cautious matching, configurable sync behaviour, an on-page progress panel, and activity logs.     |
| **Manual Mappings & Sync Audit**  | Override a title's MAL ID, intentionally skip a title, and find MAL entries that may be missing from your AniList library.                                          |
| **Fuzzy Search**                  | Typo-tolerant, prefix, and acronym search across AniList browse & quick search, user anime/manga lists, and character/staff search.                                 |
| **Extended List Sort Options**    | Adds an ascending/descending toggle button beside the list sort dropdown for every built-in AniList sort option.                                                    |
| **Missing Date Backfill**         | Queries your AniList activity logs to recover missing start and completion dates on anime and manga entries.                                                        |
| **AniList Fast Load**             | Optional performance optimisation using lazy media handling, off-screen row skipping, request caching/deduplication, observer batching, and navigation prefetching. |
| **AniList Tier Labels**           | Custom score-tier badges and colours on supported list, card, browse, and compare ratings.                                                                          |
| **Compare View Improvements**     | Sort comparison entries, load the full comparison list, display optional cover thumbnails, search titles, and filter by list presence and status.                   |
| **Browse Tag Rank Filter**        | Applies a configurable minimum tag-rank percentage when you search with a tag or genre.                                                                             |
| **Short AniList URLs**            | Removes title slugs from anime, manga, staff, and character URLs.                                                                                                   |
| **Anime/Manga Banner Downloader** | Adds a banner download button to anime and manga pages; profile banners are optional.                                                                               |
| **MyAnimeList & Nyaa Links**      | Opens the MAL page from a title link; Ctrl/Cmd-click on desktop or long-press on mobile searches Nyaa.                                                              |
| **Keyframe Staff List Links**     | Opens the matching staff or studio page on Keyframe Staff List.                                                                                                     |
| **List Score & Progress Editor**  | Edits your score and episode/chapter progress from the anime or manga page sidebar.                                                                                 |
| **Airing Progress Indicator**     | Shows an orange dot for airing shows in your Watching list when your progress is behind the aired episode count.                                                    |
| **Anime Opening & Ending Songs**  | Lists OP/ED themes on anime pages and lets you play a theme video inline.                                                                                           |
| **Backup & Restore**              | Export and import settings; some backup options can include credentials, with separate security precautions.                                                        |
| **Developer Mode**                | Enables optional diagnostics and per-module/per-channel console debug logging, plus raw JSON export.                                                                |

### Feature notes

**Fuzzy Search** is disabled by default. Enable it under **AniList Enhancements** and choose which search scopes to enable (**Anime & Manga Search**, **User Anime/Manga Lists**, and **Characters & Staff Search** — all start off). It builds a local IndexedDB catalog (`ala_catalog_v1`) from passive AniList traffic and background seeding of top entries, supplemented by a live word-probe query when needed. It handles typos, partial words, acronyms, CJK titles, and synonyms while respecting active Browse search filters as well as user-list filters and sorting. Enabling **User Anime/Manga Lists** also enables fuzzy matching in Compare View's title search.

**Extended List Sort Options** is disabled by default. Enable it under **AniList Enhancements** to add an ascending/descending direction button beside the sort dropdown on user anime and manga lists. It unlocks the reverse sort direction for every built-in AniList sort option (Title, Score, Progress, Last Updated, Last Added, Start Date, Completed Date, Release Date, Weighted Score, and Popularity) and triggers AniList's extra list metadata fetch automatically when needed.

**Missing Date Backfill** is disabled by default. Enable it under **AniList Enhancements**, then run **Backfill Missing Media Dates** from your userscript manager menu. You can choose between **Fast Scan** (queries batches of 10 titles missing dates) and **Full Feed Scan** (walks your account activity feed), pause/resume at any time, filter results by title, and review or apply recovered start and completion dates. Optionally, completed entries with no earlier progress logs can propose an assumed start date matching their completion date (unselected by default).

**AniList Fast Load** is disabled by default. Enable it under **AniList Enhancements** (requires a page reload). Once enabled, you can toggle each optimisation independently (all start enabled): **Cache Site API Requests**, **Cache User List Loads**, **Preload Next Pages**, **Start Page Requests Earlier**, **Lazy Media Loading**, **Skip Off-Screen List & Feed Rows**, and **Batch Page-Change Watchers**. It reduces repeated work through lazy media handling, skipping off-screen rows, coalesced observer work, GraphQL caching, in-flight request deduplication, stale-data fallback, and navigation prefetching. It is intended to improve performance, not replace AniList's core features.

**AniList Tier Labels** is disabled by default. Enable it under **AniList Enhancements** (requires a page reload). You can customise tier labels, score ranges, and colours (with a visual editor and JSON import/export); choose whether score text matches its tier colour; and choose whether badges appear beside the Weighted Score. It supports list, card, browse, and compare views where compatible rating elements are present.

**Standalone-script compatibility:** if the standalone AniList Fast Load or AniList Tier Labels userscript is detected, AL Additions pauses the corresponding built-in module to avoid duplicate execution. The built-in setting is retained and can take effect after the standalone script is removed. Do not deliberately run both versions of the same feature at once.

**Compare View Improvements** (requires a page reload when toggled) adds sorting by title, your score, or the other user's score; loading of the complete comparison list; optional cover thumbnails (**Show Cover Images**); title search (with fuzzy matching when Fuzzy Search's **User Anime/Manga Lists** option is enabled); list-presence filtering (**Both lists** by default, **Only yours**, and **Only theirs**); status filtering; and a collapsible filter dropdown on mobile. If the full list cannot be loaded, it falls back to AniList's native table (with **Only yours** / **Only theirs** disabled). The native view is restored when you leave the comparison page.

**Browse Tag Rank Filter** applies on anime and manga search pages after a tag or genre has been selected (ignoring excluded tags/genres). The minimum rank can be set from 1 to 100 (default 50).

**MyAnimeList & Nyaa Links:** Nyaa results are sorted by seeders and can highlight release groups you specify. The default groups are SubsPlease and ToonsHub; edit them in settings. When **Manual Mappings & Sync Audit** is also enabled, an edit icon appears next to the link for quick per-title MAL mapping.

**List Score & Progress Editor:** supports AniList's 100-point, 10-point, 10-point decimal, 5-star, and 3-smiley score formats. The +/− controls change the form only; nothing is saved until you press **Save**. Saving the final episode or chapter marks a non-repeating entry completed without overwriting an existing completion date. For manga and novels, released chapter counts are looked up from MangaUpdates or NovelUpdates.

**Airing Progress Indicator** checks entries in the Watching section of your anime list and caches results to reduce requests.

**Anime Opening & Ending Songs:** theme data comes from [AnimeThemes](https://animethemes.moe/) (via its GraphQL API) and is cached. Themes with the same type and number are merged into a single card with a row per version or language (for example `Japanese v1`, `English`, `English - 4Kids`) showing its episodes and notes; clicking a row opens that version's video inline directly beneath it. Openings and Endings each show the first 5 items, with a **Show all** / **Show less** button for long-running shows. Performer and featuring credits are shown, and direct provider links (Spotify, YouTube, YouTube Music, Apple Music) are used when AnimeThemes provides them, otherwise a search link is used. Search providers, custom templates, and shortcut order can be configured in the settings (including JSON import/export).

---

## Installation

1. Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/).
2. Open the [AL Additions userscript](https://raw.githubusercontent.com/Daiya404/AL-Additions/main/al-additions.user.js) and accept the install prompt.
3. Open AniList and go to **Settings → AL Additions → Settings**.
4. Enable the features you want and review their options.

Use either GitHub or another distribution source, not two copies of the script at once. The userscript's download and update metadata points to the GitHub-hosted file.

---

## Settings

- **Desktop:** open AniList Settings and choose **AL Additions → Settings** in the sidebar.
- **Mobile or narrow screens:** open AniList Settings and use the floating **AL Additions** button.

The panel groups features into collapsible sections. Change the settings you want, then press **Save** (live modules apply immediately) or **Save and reload** (shown when a startup module requires a page reload). **Reset to defaults** resets the controls in the panel; press Save to apply the reset. Feature-specific options appear when the relevant feature is enabled.

### Notable settings

| Setting                     | Default              | Notes                                                                                              |
| --------------------------- | -------------------- | -------------------------------------------------------------------------------------------------- |
| Minimum Tag Rank            | 50                   | Range 1–100 (requires reload).                                                                     |
| User Profile Banners        | Off                  | Enables banner downloading on user profiles; anime/manga banners are supported regardless.         |
| Nyaa Search Providers       | SubsPlease, ToonsHub | Comma-separated release-group names.                                                               |
| Fuzzy Search Scopes         | All Off              | Separate toggles for Anime & Manga Search, User Anime/Manga Lists, and Characters & Staff Search.  |
| Extended List Sort Options  | Off                  | Adds ascending/descending toggle beside list sort dropdown.                                        |
| Date Backfill Scope / Order | Anime only / Oldest  | Choose Anime, Manga, or Both; Oldest or Newest first; partial date backfill; pacing delay (ms).    |
| Compare View Cover Images   | On                   | Displays small cover thumbnails beside titles in Compare View (Compare View requires reload).      |
| Auto-Sync Anime             | Off                  | Configure its interval separately.                                                                 |
| Auto-Sync Manga             | Off                  | Configure its interval separately.                                                                 |
| Auto-Sync interval          | 6 hours per list     | Range 1–720 hours. Anime and manga have independent intervals.                                     |
| Decimal Score Conversion    | Round                | MAL accepts whole-number scores: Ceil always rounds up, Round rounds normally, Floor rounds down.  |
| Sync Mode                   | Update Only          | Exact Match (Mirror) can delete MAL entries removed from AniList.                                  |
| Fast Load & Sub-Options     | Off (Sub-options On) | Optional performance module with 7 individual optimisation toggles (requires reload).              |
| Tier Labels                 | Off                  | Custom score tiers and colours; **Color score value** On, **Show on Weighted Score** Off (reload). |
| Developer Mode              | Off                  | Enables per-module and per-subsystem console debug switches, plus raw JSON export.                 |

### Defaults and upgrades

Most enhancement modules are disabled by default on a clean installation. After an update, check your settings and re-enable anything you want to use. Existing saved preferences are generally retained, while newly added settings use their configured defaults.

Version 0.10.0 adds `GM_addValueChangeListener`, `GM_listValues`, and `GM_removeValueChangeListener` permissions (your userscript manager may prompt on update). **Fuzzy Search** and **Missing Date Backfill** start disabled by default, **Manual Mappings & Sync Audit** now has its own toggle (auto-enabled if you already have saved overrides), and **Developer Mode** debug switches have been reorganised into per-module/per-channel toggles. Version 0.10.1 fixes a Tampermonkey sandbox `Proxy.hasOwnProperty` error affecting `GM_*` API lookups, and version 0.10.2 fixes user-list fuzzy search sorting/filtering integration and list category subroute support. As of version 0.11.0, **Extended List Sort Options** also starts disabled by default.

---

## AniList → MyAnimeList sync

The sync is **one-way**: AniList is the source and the script writes changes to MyAnimeList. It does not sync MAL edits back to AniList.

### Connect your accounts

The sync panel appears on your own supported anime or manga list pages, not on another user's list. AniList authentication uses your active browser session, so log in to AniList in the same browser first. Connect MyAnimeList from the panel. If the normal MAL authorization flow does not complete, use the manual authorization-code option. Check both connection states before starting a sync.

### Using the sync panel

| Control           | Action                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Sync**          | Syncs the list currently being viewed, or both list types when not on a specific list page.                          |
| **Full resync**   | Rechecks the library and clears cached match/suppression decisions. Use it after correcting mappings or MAL entries. |
| **Stop**          | Requests that a running sync stop after its current request finishes.                                                |
| **Logs / status** | Shows account connection states, recent sync activity, progress, last-run times, and skipped or failed entries.      |

The first sync may ask you to confirm decimal-score conversion because MAL only accepts whole-number scores.

### Automatic sync

Automatic sync can be configured independently for anime and manga. It runs at the chosen interval while an AniList tab is open and both accounts are connected. Failed runs may be retried after a delay. If a run fails or encounters a rate limit, check its status and logs before repeatedly retrying.

### Sync modes — read before choosing

| Mode                      | Behaviour                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update Only (default)** | Adds and updates MAL entries. If an entry is removed from AniList, an existing MAL entry is left alone.                                                 |
| **Exact Match (Mirror)**  | Aims to mirror the AniList library and can delete entries from MAL when they are removed from AniList. Only choose this if you want deletions mirrored. |

> **Important:** If you do not want AniList removals to trigger deletions on MAL, choose **Update Only**. Check the mode before enabling automatic sync.

### Manual mappings and audit

Enable **Manual Mappings & Sync Audit** in **External Links, Downloads & Mappings** (it also turns on automatically when you save or import overrides) and open **Customize** to:

- Assign a specific MAL ID when the automatic mapping is wrong or missing.
- Mark a title as **AniList-Only** so it is intentionally ignored by sync.
- Search, filter, and import/export saved overrides and ignored entries as JSON.
- Scan your AniList and MAL lists for MAL entries that are not represented in your AniList library.
- Delete a selected orphaned entry from MAL after confirming the action.

Use the audit before deleting entries, and verify your lists after the first sync. Matching can be ambiguous, so check an entry before treating it as confirmed. Sync changes MAL; it does not write back to AniList.

### How matching and updates work

- **Conservative matching:** uses available AniList/MAL IDs and existing MAL-list titles first, then searches when needed. Uncertain matches are skipped and logged rather than guessed.
- **Minimal writes:** reads the MAL list and submits only fields that differ.
- **Incremental sync:** normal runs focus on AniList entries changed since the last successful run; a full comparison runs periodically and when you request Full resync.
- **Scores:** unscored AniList entries do not erase a MAL score. Decimal scores are converted using the selected rounding rule.
- **Dates and notes:** start/finish dates are only sent when complete; notes are trimmed to fit MAL's comments field.
- **Rate limits:** requests are paced, cooldowns are respected, and repeated MAL failures pause writes temporarily. A lock prevents two tabs from syncing at once.
- **Account changes:** when the connected account pair changes, account-specific sync state is reset.
- **Caching:** API requests are cached and deduplicated where safe, and compatible AniList Fast Load cache data may be reused.

The sync is designed to be cautious, but verify your lists after the first run, especially if the two libraries differ substantially.

### Disconnecting and resetting

Use the account controls in Settings to disconnect MAL (AniList follows your browser session). The userscript manager's menu also provides sync commands to disconnect MAL or reset stored sync data. Resetting data removes saved sync state and credentials for the relevant service; reconnect when needed.

---

## Backup and account security

The settings panel includes a **Backup & Restore** section.

| Option                              | What it does                                                                                                                                                                |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Export Settings**                 | Downloads an `al-additions.settings` backup of settings without account credentials. You can optionally encrypt it with a password (AES-GCM with PBKDF2) or leave it blank. |
| **Export with Credentials**         | A separate protected export (**Export with Secrets**) that includes connected account credentials and requires confirmation and a password. Store it securely.              |
| **Import Settings**                 | Restores recognised settings (and credentials if included) from current or legacy backup files, then reloads the page. Existing settings not in the backup are kept.        |
| **Developer Mode: Export Raw JSON** | Exports raw, unminified JSON settings data without encryption. It may include MyAnimeList credentials; do not share it or attach it to public issue reports.                |

Keep backups somewhere private. A password-encrypted backup is only as safe as the password you choose and protect. Import only files you trust, and consider exporting your current settings before importing another one.

---

## Privacy and permissions

AL Additions runs on `anilist.co` and `myanimelist.net`. It contacts services needed for enabled features:

| Service                                        | Used for                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `graphql.anilist.co`                           | AniList media/list data, sync, score editor, and related lookups. |
| `myanimelist.net`, `api.myanimelist.net`       | MAL account connection, list reading, and sync updates.           |
| `rs.animethemes.moe`                           | OP/ED theme data (GraphQL API).                                   |
| `api.mangaupdates.com`, `www.mangaupdates.com` | Latest chapter counts for manga.                                  |
| `www.novelupdates.com`                         | Latest chapter counts for novels.                                 |
| `s4.anilist.co`                                | AniList-hosted images, such as banners.                           |

Settings, tokens, and caches are stored by your userscript manager (and a local IndexedDB store `ala_catalog_v1` in your browser when Fuzzy Search is enabled). The script does not include analytics or tracking. Regular settings exports exclude credentials; credential exports are separate and password-protected, while Developer Mode's raw JSON export is unencrypted and may include credentials.

The MAL connection uses OAuth with PKCE and a public client ID, so no client secret is embedded in the script. As with any userscript, install only software you trust and review the source before granting permissions.

---

## Troubleshooting

| Problem                                               | What to check                                                                                                                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The sync panel does not appear**                    | It appears on your own supported anime or manga list page. Confirm sync is enabled, wait for AniList's sidebar to finish loading, then reload the page.                |
| **Sync does not run**                                 | Confirm you're logged in to AniList in the same browser and that MAL is connected. Check the panel status and logs.                                                    |
| **A title is skipped or has no confident MAL match**  | Correct the MAL entry, add a manual mapping, mark the title AniList-Only, or run Full resync as appropriate.                                                           |
| **A value is not accepted by MAL**                    | Check the log for the entry and field. Some rejected values may be suppressed to avoid repeated write attempts until the AniList entry changes or you run Full resync. |
| **The API limit is reached**                          | The sync should honour the cooldown and continue when possible. Check the log before retrying.                                                                         |
| **Fast Load or Tier Labels does not run**             | Check that the feature is enabled. If the corresponding standalone userscript is installed, AL Additions pauses its built-in counterpart to avoid duplicate execution. |
| **OP/ED themes do not load**                          | Make sure your userscript manager allowed the `rs.animethemes.moe` permission, then reload the page.                                                                   |
| **Fuzzy Search returns few local matches**            | Ensure the specific search scope (Anime & Manga, User Lists, or Characters & Staff) is turned on in Settings. The local catalog seeds gradually while browsing.        |
| **A feature stopped working after an AniList update** | AniList sometimes changes its page layout. Please [open an issue](https://github.com/Daiya404/AL-Additions/issues) with the affected page and what happened.           |

### Reporting bugs or requesting features

Use [GitHub Issues](https://github.com/Daiya404/AL-Additions/issues). Please include your browser and userscript-manager versions, the affected site/page, what you expected, what happened, and relevant sync-log or console lines.

**Never include access tokens, authorization codes, backup files containing credentials, raw JSON exports, or other secrets.** See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

---

## Development

The project is maintained as a modular TypeScript codebase and uses Vite with `vite-plugin-monkey` to build the distributable userscript. The source is organised into API, core, module, settings, and utility areas, with type-checking and CI checks.

For a release:

1. Add release notes to [`CHANGELOG.md`](./CHANGELOG.md) and update the version references in `README.md`.
2. Run `npm run bump <version>` (for example `patch`, `minor`, `major`, or an explicit semver like `0.11.0`) to run type-checking and tests, update `package.json`, and rebuild `al-additions.user.js` with the updated `@version`.
3. Push to `main`; the userscript metadata points updates to the GitHub-hosted script.

Keep the userscript metadata (`@match`, `@grant`, `@connect`, `@license`, `@homepageURL`, `@downloadURL`, and `@updateURL`) consistent when publishing.

---

## Credits

AL Additions combines and builds on work by other authors. MALSync is an inspiration for the sync and episode/chapter and score embedding; its code is not copied. Features not credited below, including the Keyframe Staff List button and List Score & Progress Editor, are original work by Daiya.

| Who                                                            | Contribution                                                                                                                                                                                                                                                 | Original work                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Daiya](https://github.com/Daiya404)                           | Combining, fixing, extending, and maintaining AL Additions; original features including the Keyframe Staff List button, List Score & Progress Editor, and AniList Fast Load.                                                                                 | [AL-Additions](https://github.com/Daiya404/AL-Additions); [AniList Fast Load](https://github.com/Daiya404/AL-Fast-Load)                                                                                                                                               |
| [Plennhar](https://greasyfork.org/en/users/1323916-plennhar)   | Browse Tag Rank Filter; Airing Progress Indicator.                                                                                                                                                                                                           | [Minimum tag percentage](https://greasyfork.org/en/scripts/559539-anilist-browse-set-default-minimum-tag-percentage-to-50); [Airing dots](https://greasyfork.org/en/scripts/563899-anilist-color-airing-dots-on-anime-lists-orange-if-the-user-is-behind-on-episodes) |
| [Morimasa](https://greasyfork.org/en/users/61126-morimasa)     | Anime OP/ED songs.                                                                                                                                                                                                                                           | [Anisongs](https://greasyfork.org/en/scripts/374785-anisongs)                                                                                                                                                                                                         |
| [Samu](https://greasyfork.org/en/users/17840-samu)             | Nyaa search link.                                                                                                                                                                                                                                            | [Find on Nyaa](https://greasyfork.org/en/scripts/379776-find-on-nyaa)                                                                                                                                                                                                 |
| [trevor229](https://greasyfork.org/en/users/158806-trevor229)  | Banner Downloader.                                                                                                                                                                                                                                           | [AniList Banner Downloader](https://greasyfork.org/en/scripts/370470-anilist-banner-downloader)                                                                                                                                                                       |
| [meatloaf1](https://greasyfork.org/en/users/1630083-meatloaf1) | Short AniList URLs.                                                                                                                                                                                                                                          | [Remove AniList titles from URL](https://greasyfork.org/en/scripts/589540-remove-anilist-titles-from-url)                                                                                                                                                             |
| [MALSync](https://github.com/MALSync)                          | Inspiration for sync and episode/chapter and score embedding.                                                                                                                                                                                                | [MALSync](https://github.com/MALSync/MALSync)                                                                                                                                                                                                                         |
| [MatiX221](https://github.com/MatiX221)                        | Fuzzy Search, Extended List Sort Options, Missing Date Backfill, Developer Mode, API-limit fix idea, modularisation, general fixes, Fast Load and Tier Labels integration/improvements, Compare View improvements, manual sync mappings, and backup/restore. | [MatiX221/AL-Additions](https://github.com/MatiX221/AL-Additions)                                                                                                                                                                                                     |
| [ercarp](https://greasyfork.org/en/users/1434372-ercarp)       | AniList Tier Labels.                                                                                                                                                                                                                                         | [AniList Tier Labels](https://greasyfork.org/en/scripts/526694-anilist-tier-labels)                                                                                                                                                                                   |
| Claude & ChatGPT                                               | AI assistance throughout consolidation, implementation, and fixes.                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                     |

Theme data is provided by [AnimeThemes](https://animethemes.moe/). Chapter data comes from [MangaUpdates](https://www.mangaupdates.com/) and [NovelUpdates](https://www.novelupdates.com/).

---

## License

Released under the [GPL-3.0-or-later](./LICENSE) license.
