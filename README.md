# 界面汉化 · dsh-ui-zh

[![CI](https://github.com/shy786484/dsh-ui-zh/actions/workflows/ci.yml/badge.svg)](https://github.com/shy786484/dsh-ui-zh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A **reversible Simplified Chinese localization layer** for the DeepSeek Harness (DSH) desktop and Web interface.

Installed plugin names, descriptions, READMEs, and `/` commands and skills can be shown in Simplified Chinese without editing any installed plugin or the profile manifest. Turn a switch off and the original display returns immediately.

> Verified targets: **DSH 0.3.0-rc.2 and 0.3.0-rc.4** (`web` profile; shared by the DSH-X desktop shell and Web). Other versions may work but should be re-tested — see [Compatibility](#compatibility).

[中文说明](README.zh-CN.md) · [架构与注入点](docs/ARCHITECTURE.md) · [更新日志](CHANGELOG.md)

## Features

| Switch (actual UI label) | What it does |
| --- | --- |
| `readme汉化` | Shows plugin READMEs in Simplified Chinese: Chinese READMEs stay untouched; if a Chinese sibling such as `README.zh-CN.md` / `README.zh.md` / `README_ZH.md` exists, the page redirects to it; English-only READMEs are translated in Markdown-preserving chunks. |
| `自动生成插件描述` | Generates a short Chinese AI introduction for every installed plugin as a separate, cached description channel. |
| `插件名称汉化` | Localizes installed plugin names and descriptions, including readable Chinese names for technical package-slug titles. |
| `指令/技能汉化` | Localizes the display names and descriptions of `/` commands and skills. Invocation tokens stay original, so selecting `请求代码审查 requesting-code-review` still inserts the working command or skill reference. |
| `权限审批弹窗翻译` | When a permission approval popup appears, automatically asks the selected DSH model to explain the pending operation in plain Chinese: what it does, which files or paths it touches, whether it modifies or deletes anything, privacy risks, a risk level, and an allow/reject recommendation. The panel is advisory only and never auto-approves or rejects. |
| Chinese-thinking prompt | Injects a mandatory Simplified Chinese reasoning instruction into the DSH system prompt (head section and tail context). |

- **Two display modes**: `仅显示汉化` (Chinese only) and `双语同时显示` (Chinese with the original text). Configure a global mode and override it per feature; every feature defaults to **inherit global**.
- **Model choice**: pick any model route already connected to DSH, grouped by provider. The default is the official Flash model. Credentials stay inside DSH.
- **Local persistent cache**: settings live in `state.json`, translations in `cache.json` under `$DSH_HOME/plugin-data/dsh-ui-zh/`. No telemetry, no external accounts, and no network requests other than model calls made through DSH's own LLM service.
- **Manual fine-tuning**: search and filter cached translations, edit and save a translation (manually edited entries are never overwritten by later model output), discard edits, delete entries, clear the cache.
- **Honest failure state**: unfinished items fall back to original text; retry or cache reconciliation clears stale errors automatically.
- **Complete restoration**: turning off an individual switch, turning off the master switch, or uninstalling removes all display overrides. No installed plugin file is modified.

## Installation

1. Install the plugin as a **local DSH plugin** through DSH's plugin manager (point it at a cloned copy of this repository, or at the `dsh-ui-zh-1.1.0.tgz` asset from a [GitHub Release](https://github.com/shy786484/dsh-ui-zh/releases)).
2. Restart or reload if your DSH version asks for it. On DSH `0.3.0-rc.2` / `0.3.0-rc.4` the Host waits for its Cordis dependencies (`webServer`, `systemPrompt`, `llm`, `pluginManager`) and loads automatically after a DSH restart.
3. Open **Plugins → Installed → 界面汉化**.
4. Click **汉化设置** in the plugin detail header to jump directly to the settings panel.

The repository has no build step and no runtime npm dependencies. The browser client is plain ESM loaded through DSH's `dsh.client` entry; the Host entry is `index.js`.

To build a distributable tarball yourself:

```bash
npm pack
```

## Configuration at a glance

The settings panel is organized into four sections:

| Section | Contents |
| --- | --- |
| 01 显示与语言 | Master switch, global display mode, per-feature switches and mode overrides (including approval popup analysis), Chinese-thinking prompt |
| 02 翻译引擎 | Provider-grouped model selector, current engine, restore default official Flash |
| 03 翻译任务与还原 | Background progress, retry (`立即翻译`), clear cache, collapsed failure details, one-click restore, local data directory |
| 04 翻译缓存与手动微调 | Search / type filter, cached entries with original text and cache ID, editable translation, save / discard / delete, pagination and empty states |

### Per-feature display modes

| Feature | 仅显示汉化 | 双语同时显示 |
| --- | --- | --- |
| readme | Translated README only | Translation followed by `---` and the full English original |
| Generated description | `AI 简介：…` replaces the base description | Base description followed by `· AI 简介：…` |
| Plugin names | Chinese title / translated description | `中文名（原名）` / `中文译文 · 原文：English` |
| `/` commands & skills | Chinese display name; original identifier is restored on pick | Chinese label + original identifier alias; bilingual description |

For already Chinese READMEs or bundled Chinese README variants, the page stays on / redirects to the Chinese document regardless of mode.

## Privacy

- The plugin does **not** read, log, or store model API keys. Model calls use `ctx.llm` and the routes you configured in DSH.
- Enabling translation sends plugin titles, descriptions, README chunks, and `/` menu labels/descriptions to the model route you selected. If you do not want that, turn off the master switch or individual features.
- When `权限审批弹窗翻译` is enabled, the pending approval's tool name, arguments/command, and approval reason are sent to the selected model to produce the advisory panel. Approval analysis is kept in memory only (not written to `cache.json`), and the panel never clicks allow/reject or changes the approval outcome.
- Settings and cache contain only public plugin text and translations and are stored locally. No analytics or telemetry are sent anywhere.
- The plugin does not modify installed plugin packages, their README/locale files, or your profile files. Everything is a runtime or display-layer wrapper that can be removed by disabling the plugin.

## Architecture & restoration

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for injection points, Host API routes, the cache schema, model selection, error reconciliation, and the full restore matrix. In short:

- **Host**: `index.js` registers `/api/dsh-ui-zh/*`, injects the Chinese-thinking sections via `systemPrompt`, observes `approval.request` (without changing its outcome) to correlate pending approvals with tool-call arguments, and reads/writes local state under `$DSH_HOME/plugin-data/dsh-ui-zh/`.
- **Client**: `client.js` wraps `remote.pluginManager.listBundles` / `readBundleDetail`, hooks `inputTriggers` `/` sources for the menu, observes approval cards to insert a non-blocking AI analysis panel, and registers a settings panel plus a `汉化设置` quick-jump action through DSH slots. All wrappers, observers, panels and prompt sections are restored when the plugin stops.
- **Engine**: `ctx.llm.listProviders()` / `listModels()` / `stream()`; default `deepseek-account` Flash. Batch JSON translation is used for metadata and menu labels; READMEs are chunked outside code fences.

## Development

Requirements: Node.js 22+ for the standalone tests; DSH `0.3.0-rc.2` or `0.3.0-rc.4` for full integration tests and live usage.

```bash
npm run check
npm test
```

- `test/core.test.mjs` covers settings and mode inheritance, README handling, caching/manual edits, error reconciliation and the menu/data layer.
- `test/client.test.mjs` loads `client.js` in a VM with mocked React/DSH slots and verifies remote/input-trigger wrappers, `onPick` restoration, cleanup and registration.
- `test/plugin.test.mjs` covers the Host entry, HTTP API, prompt injection/detach, owner authorization and the exported Cordis `inject` list.
- `test/cold-start.test.mjs` loads the real `@deepseek-ai/cordis` from a local DSH installation (via `DSH_INSTALL_DIR`) and asserts that the plugin is deferred until required services exist. It is skipped automatically when DSH is not installed.

When running inside DSH, `npm test` executes all 27 tests; standalone runs pass 26 tests and skip the DSH-specific Cordis integration test.

## Compatibility

- **Verified**: DSH `0.3.0-rc.2` and `0.3.0-rc.4`, `web` profile shared by the DSH-X desktop shell and Web.
- **Known limitation**: DSH `0.3.0-rc.2` / `0.3.0-rc.4` expose no stable public API for overriding installed plugin display fields, so the client uses runtime-hooked `remote.pluginManager` methods and the `inputTriggers` `/` source list. These work on the verified versions and are restored on unload, but a future DSH release could change them.
- Core static interface text already translated by DSH's own `zh-CN` locale is not retranslated. Hard-coded labels or pages injected by other third-party plugins are out of scope.
- Command/skill display names are localized; the callable identifiers remain original on purpose.
- Errors are kept in memory as live status and are reconciled against the cache; unresolved failures stay visible until a usable translation exists.

## License

[MIT](LICENSE) © 2026 dsh-ui-zh contributors
