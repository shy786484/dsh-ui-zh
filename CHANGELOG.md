# Changelog

All notable changes to `dsh-ui-zh` are documented here. The project follows [Semantic Versioning](https://semver.org/).

## [1.0.0] — 2026-12-16

Initial public release for DSH `0.3.0-rc.2`.

### Added

- Reversible Simplified Chinese localization for the DSH desktop and Web interface:
  - plugin README localization with three branches (already Chinese / redirect to bundled Chinese sibling / translate English-only README);
  - automatic Chinese AI plugin summaries;
  - plugin name and description localization, including readable Chinese names for package-slug titles;
  - `/` command and skill display-name and description localization with original invocation identifiers preserved.
- Chinese-thinking prompt injection through `ctx.systemPrompt` (head section + tail context).
- Global and per-feature display modes (`仅显示汉化` / `双语同时显示`, per-feature default inherits global).
- Model selection across all DSH-connected providers, defaulting to the official Flash model.
- Local persisted cache and manual translation editing.
- Reversible runtime wrappers for plugin metadata, README rendering, and input-trigger menu candidates.
- Polished settings panel with section navigation, status overview, quick-jump action in the plugin detail header, collapsed error summary, and cache editor states.
- Host HTTP API under `/api/dsh-ui-zh/*` with owner authorization.
- Test suite covering core data logic, client injection harness, Host API and real Cordis cold-start integration.

### Fixed

- Stale “translation incomplete” warnings: failures are now keyed by cache entry and reconciled with the cache; successful writes, manual edits or cache hits remove resolved errors while unresolved failures remain visible.
- Plugin not loading automatically after a DSH restart: the Host now declares its Cordis dependencies (`webServer`, `systemPrompt`, `llm`, `pluginManager`) so `apply()` waits for services before registering routes and prompt sections.

[1.0.0]: https://github.com/shy786484/dsh-ui-zh/releases/tag/v1.0.0
