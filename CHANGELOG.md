# Changelog

All notable changes to `dsh-ui-zh` are documented here. The project follows [Semantic Versioning](https://semver.org/).

## [1.1.0] — 2026-12-21

### Added

- **权限审批弹窗翻译** (permission approval popup analysis): when an approval popup appears, automatically asks the selected DSH model to explain the pending operation in plain Simplified Chinese — what it does, files/paths involved, whether it modifies or deletes anything, privacy risks, a risk level, and an allow/reject recommendation.
- Independent `approvalZh` feature switch with the existing master switch and per-feature display-mode inheritance (`仅显示汉化` / `双语同时显示`; bilingual mode also shows the original approval text in a collapsible section).
- Host approval observer wraps `approval.request` without changing its outcome, correlates the pending approval with the session's `tool/call` arguments, and exposes `POST /api/dsh-ui-zh/approval/analyze`. Analysis is kept in memory only and is never written to `cache.json`.
- Client DOM observer inserts a non-blocking AI analysis panel into the approval card with loading, error/retry, risk/recommendation badges, and a clear advisory-only notice. It never clicks allow/reject and stops Enter/Escape propagation from its own controls.
- Tests for approval settings, output validation, observer wrapping/matching, model payload/privacy, HTTP route, and client DOM injection/removal/retry/bilingual rendering.

### Changed

- Plugin version bumped to `1.1.0`; README, architecture and changelog updated for the approval feature.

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
[1.1.0]: https://github.com/shy786484/dsh-ui-zh/releases/tag/v1.1.0
