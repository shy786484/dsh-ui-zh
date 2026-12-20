# Architecture, injection points & restore paths

Target: **DSH 0.3.0-rc.2 and 0.3.0-rc.4** (`web` profile; the DSH-X desktop shell uses the same Web client and Host APIs).

`dsh-ui-zh` consists of one Host ESM entry (`index.js` + `lib/`) and one browser client module (`client.js`). It has no build step and no runtime npm dependencies.

```
Host (index.js)
  ├─ Cordis inject: webServer, systemPrompt, llm, pluginManager
  ├─ HTTP routes:    /api/dsh-ui-zh/*  (same-origin, auth: required, owner-only)
  ├─ Prompt bridge:  systemPrompt.section + systemPrompt.context
  ├─ Approval bridge: observe approval.request (outcome unchanged) + correlate tool/call args
  └─ Local state:    $DSH_HOME/plugin-data/dsh-ui-zh/{state.json,cache.json}

Web/Desktop client (client.js)
  ├─ ctx.remote.pluginManager.listBundles / readBundleDetail wrappers
  ├─ ctx.inputTriggers "/" sources (command, skill): candidates() + onPick()
  ├─ DOM observer:   [data-approval-key] approval cards -> non-blocking AI analysis panel
  └─ ctx.slots:
       plugins.bundle.config  -> ConfigView (key: dsh-ui-zh)
       plugins.detail.actions -> QuickJumpAction (id: dsh-ui-zh-settings-jump)
```

## 1. Startup and dependency order

`index.js` exports `name`, `inject`, `apply`:

```js
export const name = 'dsh-ui-zh'
export const inject = ['webServer', 'systemPrompt', 'llm', 'pluginManager']
```

Cordis delays `apply()` until every required service exists. This matters on cold starts: without the declaration, the plugin ran before `webServer`/`systemPrompt` were registered, so no HTTP routes were mounted and the Chinese-thinking prompt was skipped until a manual reload. The four services also guarantee that startup warm-up sees the model directory and installed-plugin list.

The client module is declared in `package.json` under `dsh.client` (`platform: web`, `immediately: true`). Its own `inject` array is `['slots', 'remote', 'remote.pluginManager', 'inputTriggers']`. After the first successful `/state` call, a 3-second poll notices new host boot IDs or settings revisions and emits `connection/reset` so already-rendered views refresh.

## 2. Feature injection points

### 2.1 readme 汉化

- **Host data**: `readDetail(name, language, options)` calls the original `ctx.pluginManager.readBundleDetail(...)`.
- **Client hook**: `client.js` wraps `ctx.remote.pluginManager.readBundleDetail`; when the feature is enabled, the wrapper calls `POST /api/dsh-ui-zh/read-detail`, otherwise the original method is invoked directly. Any HTTP/API failure falls back to the original method.
- **Three branches** (`lib/text.js`, `lib/resolver.js`, `lib/translator.js`):
  1. **Already Chinese**: `isChinese(markdown)` strips code/HTML/URLs and checks Han characters vs Latin prose; result returned unchanged.
  2. **English README with a bundled Chinese sibling**: `findChineseReadme()` resolves the bundle directory (profile `node_modules` or DSH installation `node_modules`) and looks for common names such as `README.zh-CN.md`, `readme.zh-cn.md`, `README.zh.md`, `README.zh_CN.md`, `README.zh-Hans.md`, `README_ZH.md`, etc. in the package root and `docs/`. A directory scan with a case-insensitive `zh/cn/chs/hans` filter covers other spellings. If the candidate is actually Chinese, the API returns `{ status:'found', origin:'readme', path:<Chinese relative path>, markdown:<Chinese content> }` — a page redirect to that file.
  3. **English only**: `translateReadme()` splits Markdown into blocks (`splitMarkdown` never breaks inside fenced code blocks), follows the effective display mode, and caches each chunk. `仅显示汉化` returns the Chinese Markdown; `双语同时显示` returns Chinese translation, then `---`, then the original English document.
- **Restore**: disabling the feature makes the wrapper call the original method; the cache stays for the next enable. No README file is written.

### 2.2 自动生成插件描述

- Warm-up builds `summaryContextFor(bundle)` from the original title and description and asks the model for a one-sentence Chinese summary (≤ ~60 Chinese characters). Cache entries use `kind: 'summary'`.
- `localizeBundles()` adds the summary as a separate channel into a **copy** of `meta.description`:
  - `仅显示汉化`: `AI 简介：<summary>` replaces the base description;
  - `双语同时显示`: base description (determined by 插件名称汉化 or the original) plus ` · AI 简介：<summary>`.
- Off: no summary contribution is added.

### 2.3 插件名称汉化

- **Names**: `titleContextFor(bundle)` supplies package name + original title + original description; the model produces a concise readable Chinese name (for example `Better Sidebar → 更佳侧边栏`, package slugs such as `dsh-pet → 桌面宠物`). Cache kind: `title`, keyed by hash of the context.
- **Descriptions**: source English description → cache kind `description`.
- Existing localized metadata with genuine Chinese text is preserved in Chinese-only mode and paired with its English source in bilingual mode. A `zh` value that is actually still English is detected with `isChineseForUi()` and translated.
- **Display**: `localizeBundles()` changes only `meta.title` / `meta.description` on returned copies and retains all other metadata fields. The official DSH plugin list/detail renders the result.
- **Client hook**: the `remote.pluginManager.listBundles` wrapper; it requests `POST /api/dsh-ui-zh/list-bundles` when either `nameZh` or `autoDesc` is active and otherwise invokes the original method.

### 2.4 指令 / 技能汉化

- `POST /api/dsh-ui-zh/menu` receives the current candidates from the client (`name`, optional `label`, `description`), decides language with `isChineseForUi` (mixed `中文 / English` descriptions count as not fully localized), batch-translates names and descriptions, and caches them under `command`, `command-description`, `skill-name`, `skill-description`. It returns translated strings + native-language flags; the client composes the final display according to the effective mode.
- **Client hook**: `setupInputTriggers()` wraps `trigger === '/'` sources named `command` and `skill` inside `ctx.inputTriggers.live.sources`, and wraps `registerSource` to catch later sources.
  - `candidates()` wrapper:
    - `双语同时显示`: keeps `name` as the callable identifier and sets `label = 中文名` (DSH's input-trigger menu renders the differing `name` as a trailing alias); description becomes `中文描述 · 原文：English`.
    - `仅显示汉化`: changes the display `name` to the Chinese label and drops `label` so no English alias is shown. The original identifier is recorded on a non-enumerable Symbol and in a per-source map so `onPick` can restore it.
  - `onPick()` wrapper: replaces the candidate with its original `name` before calling the official handler. Selecting a Chinese display name therefore inserts the original `/command` or skill reference into the composer.
  - Chinese query support: when `request.query` contains Han characters, the wrapper calls the official source with an empty query and filters locally by displayed name/description.
  - A small in-memory response cache avoids a request on every keystroke; it is cleared on revision/state changes, manual edits and teardown.
- **Restore**: disabling the feature makes `/menu` return `enabled: false` and lets `candidates()` return the official objects; unloading restores original `candidates`/`onPick` methods and clears timers.

### 2.5 强制中文思考提示词

- `index.js → syncPrompt(active)` registers:
  - `systemPrompt.section({ name: 'dsh-ui-zh.zh-thinking-head', order: -90, text })`
  - `systemPrompt.context({ name: 'dsh-ui-zh.zh-thinking-tail', order: 140, text })`
- The text requires Simplified Chinese for all internal reasoning and replies, including while reading English material, code and errors; only direct quotes, identifiers, commands, paths and proper nouns may stay in English.
- `saveSettings()` compares the requested prompt state and immediately registers or disposes both contributions. Disabling the prompt or master switch cancels them before the next model call; unload does the same.

### 2.6 权限审批弹窗翻译

- **Host observer** (`lib/approval.js`): `index.js` uses optional `ctx.inject(['approval'], ...)` to wrap `approval.request` without changing its arguments or outcome. Each request records `toolName`, `callId`, `reason`, `displayReason`, and asynchronously reads the session's `tool/call` event with the same `callId` to recover the tool arguments/command. Records live in memory only (TTL 10 min, max 30, settled records kept briefly for matching) and the wrapper is restored on unload.
- **Analysis endpoint**: `POST /api/dsh-ui-zh/approval/analyze` accepts the approval card text (and optional `callId`), matches it against pending records, and calls `analyzeApproval()` in the translator service. The prompt includes only the tool name, approval reason/displayReason, command, parsed arguments/argsRaw and approval text — never session IDs, unrelated conversation, or credentials. The selected DSH model (same engine selection as translation) returns a strict JSON object: `summary`, `whatItDoes`, `files`, `willModify`, `willDelete`, `modificationSummary`, `privacyRisks`, `riskLevel` (`low|medium|high`), `recommendation` (`allow|reject`), `recommendationReason`, `caveats`. Invalid/incomplete output throws and the UI offers retry instead of fabricating a conclusion.
- **Memory-only cache**: analysis results are cached in memory by `callId` or a hash of the approval payload for 10 minutes (max 30 entries) and are never written to `cache.json`; manual cache editing does not apply to approval analyses.
- **Client panel** (`client.js`): a `MutationObserver` watches for `[data-approval-key]` approval cards. When `approvalZh` is active it inserts a `.duiz-approval-panel` after `[data-approval-scroll]` and before the action row, shows loading, then renders the plain-language summary, what it does, files/paths, modify/delete tags, privacy risks, recommendation reason and caveats, with risk/recommendation badges and an explicit “AI 建议仅供参考，不会自动批准或拒绝” notice. It never clicks approval buttons; keydown Enter/Escape inside the panel is stopped so approval shortcuts are not triggered. Bilingual mode adds a collapsible original approval text section. Turning the feature/master switch off aborts pending requests and removes all panels; unload disconnects the observer and removes the injected style.
- **Restore**: disabling `approvalZh` removes the panel and stops new model calls; the original approval card and its allow/reject behavior remain untouched. Uninstall restores `approval.request`, disconnects the observer, removes panels/styles and clears in-memory analyses.

## 3. Translation engine, errors, and cache

### Engine

- `lib/llm.js` enumerates `ctx.llm.listProviders()` and concurrently queries `listModels(provider)` with per-provider timeout; the directory is briefly cached and invalidated on `llm/adapters-updated` / `llm/models-updated`.
- Default: the official Flash model — first `deepseek-account` model whose id contains `flash`, then any `deepseek*` Flash, then `agentDefaultModel.currentSelection()`, then the first available model. A manual choice is stored in `settings.engine` and falls back to the default if it disappears.
- Calls use `ctx.llm.stream({ provider, model, system, messages, temperature, maxTokens, signal })`. No credentials are read or stored by this plugin.
- JSON-array batches handle metadata and menu translations; output must parse to an array of the same length. Parse failures split batches in halves; model/network errors are recorded rather than retried blindly. Markdown README translation uses a dedicated structured prompt per chunk.
- **Error lifecycle**: each error carries the cache key `id = makeCacheKey(kind, source)`. Duplicate failures replace each other. A successful model write, manual cache update, cache deletion, or discovery of a usable cached translation removes the error; `getState()` reconciles against the cache before reporting. Starting a new warm-up clears only warm-up kinds (`title`, `description`, `summary`), leaving unrelated unresolved README/menu errors intact. `progress.failed` counts unresolved warm-up failures, so stale historical failures cannot contradict completed progress.

### Local files

Directory: `$DSH_HOME/plugin-data/dsh-ui-zh/` (overridable via plugin config `dataDir`). Writes are atomic via temp file + replace.

```jsonc
// state.json
{
  "settingsRevision": 1,
  "settings": {
    "masterEnabled": true,
    "globalMode": "zh",                 // 'zh' | 'bilingual'
    "features": {
      "readmeZh":       { "enabled": true, "mode": "inherit" },  // 'inherit' | 'zh' | 'bilingual'
      "autoDesc":       { "enabled": true, "mode": "inherit" },
      "nameZh":         { "enabled": true, "mode": "inherit" },
      "commandSkillZh": { "enabled": true, "mode": "inherit" },
      "approvalZh":     { "enabled": true, "mode": "inherit" }
    },
    "promptZh": { "enabled": true },
    "engine": null                         // null = automatic official Flash; or { "provider", "model" }
  }
}

// cache.json
{
  "version": 1,
  "entries": {
    "<kind>:<sha256(source)>": {
      "id": "<kind>:<sha256(source)>",
      "kind": "title",                    // readme | title | description | summary | command | command-description | skill-name | skill-description
      "source": "…",                      // chunk/original text, or context for title/summary
      "translation": "…",
      "manual": false,                    // manual edits are never overwritten by model output
      "engine": { "provider": "deepseek-account", "model": "deepseek-flash" },
      "status": "ready",
      "createdAt": "…", "updatedAt": "…"
    }
  }
}
```

- Cache key depends only on kind + source; switching models does not invalidate existing entries. Delete an entry / clear cache or change the source to force retranslation.
- Warm-up runs on load, on settings changes, after clearing cache, and on demand (`POST /warm`). It covers enabled shipped bundles plus installed profile plugins. READMEs and menu entries are translated lazily on first display and cached.
- Manual edits are available in section 04 of the settings panel. `PATCH`-like actions are implemented as `POST /cache/update` (`manual=true`), `/cache/delete`, `/cache/clear`.

### HTTP API

Same-origin, `auth: 'required'`, owner-only (non-owner principals receive 403):

| Method & path (under `/api/dsh-ui-zh`) | Purpose |
| --- | --- |
| `GET /health`, `GET /state` | Plugin version, settings, effective modes/flags, engine directory, progress, errors, stats |
| `POST /settings` | Validate and persist a settings patch; reconfigure prompt; refresh warm-up |
| `POST /list-bundles` | Warm up if needed and return localized plugin list copies |
| `POST /read-detail` | Apply the three-branch README logic for a bundle |
| `POST /menu` | Translate `/` command/skill candidate names and descriptions |
| `GET /cache/list`, `POST /cache/update`, `/cache/delete`, `/cache/clear` | Cache management |
| `POST /warm` | Trigger warm-up (`wait` optional) |
| `POST /approval/analyze` | Analyze a pending approval popup (plain-language explanation, risk level, allow/reject recommendation); memory-only cache |

## 4. Restore matrix

| Action | Immediate effect | Persistence / cleanup |
| --- | --- | --- |
| Disable `readme汉化` | Next detail request uses the original `readBundleDetail`; original content returns | Cache retained for re-enable |
| Disable `自动生成插件描述` | `listBundles` stops adding/replacing with the AI summary | Summary cache retained |
| Disable `插件名称汉化` | Original names/descriptions and original localized objects are returned untouched | Translation cache retained |
| Disable `指令/技能汉化` | Original candidates/descriptions; `onPick` unchanged | Menu response cache cleared |
| Disable `权限审批弹窗翻译` | Pending analysis requests aborted; AI panel removed; original approval card and buttons unchanged | In-memory approval analyses cleared on unload; no persistent cache |
| Disable Chinese-thinking prompt | section/context disposers run immediately | Re-enable registers again |
| Master switch off / “一键还原（关闭全部）” | All display features revert to originals; stored sub-switches, engine, and cache kept | Re-enable master restores prior settings |
| Delete a cache entry / clear cache | Entry removed; next display falls back to original and retranslates when requested | No residual translation for that key |
| Uninstall / disable plugin | Host HTTP routes & prompt sections disposed; client wrappers/sources/timers restored | Data directory is left intact for reinstall; delete it manually to remove everything |

**No installed plugin files or profile manifests are modified by the translation features.** Everything above is runtime wrapping, API responses, and plugin-owned local data.

## 5. Known constraints

1. Runtime wrapping relies on `ctx.remote.pluginManager` methods and the internal `ctx.inputTriggers.live.sources` array; these are verified on DSH `0.3.0-rc.2` and `0.3.0-rc.4` but are not stable public API guarantees.
2. Core static UI strings already localized by DSH's official `zh-CN` locale are not retranslated; third-party plugins' own hard-coded UI labels are outside scope.
3. Existing localized metadata with real Chinese is kept; only English content or untranslated fields are translated.
4. Command/skill invocation identifiers stay original by design to keep them executable and model/tool compatible.
5. `test/cold-start.test.mjs` requires a locally installed DSH Cordis package (`DSH_INSTALL_DIR`) and is skipped otherwise.
6. Approval popup integration relies on DSH's `approval.request` service and the `[data-approval-key]` / `[data-approval-scroll]` DOM attributes of the approval card (verified on DSH 0.3.0-rc.4); a future DSH UI refactor could change these hooks.
