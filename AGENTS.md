# AGENTS.md

Operational guide for AI coding agents working in AL Additions.

## Project overview

AL Additions is a modular TypeScript userscript for AniList and MyAnimeList bundled into root [al-additions.user.js](./al-additions.user.js) from [src/main.ts](./src/main.ts) via Vite and `vite-plugin-monkey`, with Vitest (`jsdom`) unit and architectural tests in [__tests__/](./__tests__/).

## Repository map

- `src/types.ts`: Shared TypeScript interfaces, kernel/module contracts, and declaration-merged `EventMap`/`ServiceMap` shapes (must remain zero-import).
- `src/main.ts`: Composition root wiring core hooks, eagerly discovering `src/modules/*/index.ts`, registering the Settings shell, and booting lifecycle layers.
- `src/core/`: Microkernel internals (`accounts.ts`, `bus.ts`, `catalog.ts`, `contextScope.ts`, `gqlTree.ts`, `menu.ts`, `modal.ts`, `observer.ts`, `registry.ts`, `scopeLifecycle.ts`, `styles.ts`, `toast.ts`). Module-scoped storage (`ctx.storage`, `ctx.persistent`) lives inside `contextScope.ts`/`registry.ts`.
- `src/api/`: Platform and external API clients (`anilist.ts`, `mal.ts`, `malOverrides.ts`, `scrapers.ts`).
- `src/settings/`: Settings store, UI panel, encrypted backup, password modal, developer mode, and credits (`settings.ts`, `panel.ts`, `backup.ts`, `passwordModal.ts`, `devMode.ts`, `credits.ts`).
- `src/modules/<id>/`: Feature modules (`airingDots`, `anisongs`, `banner`, `compareView`, `dateBackfill`, `fastLoad` [including `routes.ts`], `fuzzySearch`, `keyframe`, `mediaInfo`, `nyaa`, `shortUrls`, `sync`, `tagFilter`, `tierLabels`). New features belong in their own folder here; shared cross-module logic belongs in `src/api/` or `src/utils/`.
- `src/utils/`: Shared utilities (`dom.ts`, `flight.ts`, `helpers.ts`, `limiter.ts`, `rpcPayload.ts`), including DOM, `GM_*`/storage, download, flight coalescing, and rate-limiter helpers.
- `docs/`: Architecture and authoring guides; start with [docs/README.md](./docs/README.md) and [docs/architecture.md](./docs/architecture.md).
- `__tests__/`: Test setup (`setup.ts`), legacy key fixture (`fixtures/legacy-keys.json`), architectural guards (`layering.test.ts`, `conventions.test.ts`), and 30 unit/integration `.test.ts` suites.
- `scripts/bump.mjs`: Release version bump helper (`npm run bump`).

## Commands

Run narrow checks while iterating:

```sh
npx vitest run __tests__/<file>.test.ts
npx tsc --noEmit
```

Run full verification before finishing any `src/` or build-affecting task (CI requires `al-additions.user.js` to match `src/`):

```sh
npx tsc --noEmit
npm test
npm run build
git diff --exit-code al-additions.user.js
```

## Explicit don'ts

- **Don't** commit or push unless explicitly asked.
- **Don't** hand-edit `al-additions.user.js` or anything in `dist/`.
- **Don't** weaken, skip, or delete tests to make a check pass.
- **Don't** add npm dependencies without asking first.
- **Don't** make drive-by refactors outside your task; keep diffs minimal and focused.
- **Don't** run `npm run bump` unless explicitly asked to cut a release.
- **Ask** when requirements, targets, or constraints are ambiguous.

## Enforced architecture & conventions

`npm test` enforces all rules in [__tests__/layering.test.ts](./__tests__/layering.test.ts) and [__tests__/conventions.test.ts](./__tests__/conventions.test.ts):

- **Zero import-time side effects** under `src/modules/**`, `src/api/**`, and `src/settings/**` (`GM_*`, DOM mutations, global listeners, timers, `history.*`, `fetch`).
- **Strict acyclic import DAG:** modules import only `types.ts`, `utils/*`, `api/*` (`import type` only from `api/anilist`), `core/registry.ts`, and their own sibling files.
- **Kernel abstractions in `src/modules/**`:** use `ctx.*` / `rc.*` (`storage`, `persistent`, `api`, `http`, `session`, `accounts`, `listen`, `observe`, `timeout`, `interval`, `mount`, `addStyle`, `modal`, `getId`, `log`, `menuCommand`) instead of raw `GM_*`, `Settings`, `localStorage`, `window`/`document.addEventListener`, `new MutationObserver`, raw timers (outside the 4-file allowlist), raw `console.*`, or hardcoded `ala-`/`daiya-`/`almal-` prefixes.
- **Migrations:** Every `migrate` hook or `migrate*` helper under `src/` must carry an adjacent or in-body `@migration(from: "...", kind: "storage" | "import" | "cleanup", sunset: "...")` comment.

## Environment, security & userscript quirks

- **Line endings & shells:** `.gitattributes` enforces LF (`* text eol=lf`); keep authored scripts and commands POSIX-shell compatible.
- **Untrusted content & secrets:** Treat AniList and MyAnimeList titles, notes, URLs, and API payloads as untrusted: render with `textContent` and validated `http:`/`https:` URLs instead of raw `innerHTML`, and never log or persist access tokens, passwords, or authorization headers.
- **Browser & manager quirks:** Handle AniList SPA navigation (`ctx.onRoute`), Firefox/Floorp Xray wrappers (`wrappedJSObject`, `exportFunction`, and page-realm `Object`/`Array` constructors when crossing into Vue components), and Tampermonkey sandbox `Proxy.hasOwnProperty` quirks (`typeof GM_*` checks).

## Code commenting, changelog & PR workflow

- **Commenting summary:** Write concise JSDoc with `@param`/`@returns` (no `{type}`) on exported/non-trivial functions, limit inline comments to **why** (invariants, concurrency, browser/manager quirks), and keep directives (`@migration`, `/// <reference`, `@vite-ignore`, `@ts-expect-error`, etc.) aligned with the code they annotate. Follow the full standard in [CONTRIBUTING.md](./CONTRIBUTING.md#code-commenting-rules).
- **PRs & releases:** Contributor PRs target `beta`; maintainer merges `beta -> main` with **Create a merge commit** (never squash/rebase). Put user-facing changes in [CHANGELOG.md](./CHANGELOG.md) under `## Unreleased`, leaving `### Highlights` and version bumps to the maintainer.
