# Contributing

Thanks for your interest in AL Additions.

## Bug reports

- Check existing issues first.
- Include your browser and userscript manager versions.
- Describe the page, steps to reproduce, expected result, and actual result.
- Remove access tokens, authorization codes, and personal data from logs.

## Feature requests

- Explain the use case, where it should appear, and whether it needs a Settings toggle.

## Pull requests

- Open PRs against `beta` (maintainer merges `beta -> main` with a merge commit; reference issues with `#N`, `Fixes #N`, or `Added #N`).
- Use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `docs: ...`).
- Keep changes focused; if changing shared APIs, settings, or permissions, explain why it is needed and add migrations when stored user data changes.
- Never hand-edit `al-additions.user.js` or `dist/`; if a merge or rebase conflicts on `al-additions.user.js`, run `npm run build` instead.
- Test on the affected AniList/MyAnimeList pages and run `npx tsc --noEmit`, `npm test`, and `npm run build`.
- Never log or expose tokens, passwords, or credentialed backups, and render untrusted site data safely.
- Check [Developer Documentation](./docs/README.md) when adding or modifying modules.

## Changelog

- Add user-facing entries under `## Unreleased` in [CHANGELOG.md](./CHANGELOG.md) using `### Added`, `### Changed`, `### Fixed`, and `### Upgrade notes`.
- Leave `### Highlights` and version bumps to the maintainer.

## AI assistance

- AI coding tools are permitted and disclosure is optional.
- You are fully responsible for understanding, reviewing, and testing every line you submit, including edge cases, security, and adherence to project conventions.

## Code commenting rules

- Add concise JSDoc on exported or non-obvious functions with `@param` and `@returns` tags (without repeating TypeScript types in `{...}`).
- Use inline comments to explain **why** (invariants, concurrency, browser/userscript quirks), not **what**.
- Avoid narrating obvious code, section banners, dead commented-out code, or `/*!` legal comments in `src/` (standard comments are stripped by `npm run build`).
- Keep `@migration(...)` and compiler/test pragmas (`@ts-expect-error`, `@vite-ignore`, `/// <reference ... />`) with the code they annotate, and delete them when removing that code.

## License

By contributing, you agree that your contributions are provided under the project's GPL-3.0-or-later license.
