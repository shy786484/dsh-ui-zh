# 界面汉化 · dsh-ui-zh

[![CI](https://github.com/shy786484/dsh-ui-zh/actions/workflows/ci.yml/badge.svg)](https://github.com/shy786484/dsh-ui-zh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

为 **DeepSeek Harness（DSH）桌面端与 Web 端** 提供可逆的简体中文界面汉化。

已安装插件的名称、描述、README，以及 `/` 中的指令和技能都可以简体中文显示；不改任何已安装插件文件，也不改 profile 声明。关闭开关立即恢复官方原始显示。

> 已验证目标版本：**DSH 0.3.0-rc.2 与 0.3.0-rc.4**（`web` profile，DSH-X 桌面端与 Web 共用）。其他版本可能需要回归验证，见[兼容性](#兼容性)。

[English README](README.md) · [架构与注入点](docs/ARCHITECTURE.md) · [更新日志](CHANGELOG.md)

## 功能

| 开关（实际 UI 名称） | 作用 |
| --- | --- |
| `readme汉化` | 已安装插件 README 显示为简体中文：原文是中文不翻译；存在 `README.zh-CN.md / README.zh.md / README_ZH.md` 等中文文档时重定向到中文版；仅英文时按 Markdown 块翻译并保留结构、链接与代码块 |
| `自动生成插件描述` | 为已安装插件自动生成简短中文 AI 简介，作为独立的本地缓存通道 |
| `插件名称汉化` | 将插件名称与描述转为简体中文；对包名式/无标题插件也会生成可读中文名 |
| `指令/技能汉化` | 汉化 `/` 菜单中官方指令与技能的名称和描述；调用时仍插入原指令或原技能标识 |
| `权限审批弹窗翻译` | 出现权限审批弹窗时自动调用所选 DSH 模型，用简体中文大白话说明待批准操作：做什么、涉及哪些文件或路径、会不会改动或删除、隐私风险，并给出风险等级与允许或拒绝的建议；仅作展示参考，不会自动批准或拒绝 |
| 中文思考提示词 | 通过 DSH 系统提示词注入强制简体中文推理约束（head section + tail context） |

- **双层显示模式**：全局可选 `仅显示汉化` / `双语同时显示`，每个功能默认跟随全局，也可独立覆盖。
- **翻译引擎**：按提供方分组选择任意 DSH 已接入模型，默认官方 Flash；密钥完全由 DSH 管理。
- **本地持久化缓存**：设置保存在 `state.json`，译文保存在 `cache.json`，目录为 `$DSH_HOME/plugin-data/dsh-ui-zh/`。无遥测、无外部账号，只通过 DSH 的 `ctx.llm` 调用你所选模型。
- **手动微调**：支持搜索、按类型筛选、修改并保存译文、放弃修改、删除条目与清空缓存；手动保存的条目不会被后续模型结果覆盖。
- **可靠的失败提示**：未完成项回退原文显示；重试成功或缓存对账通过后，旧的失败记录自动清除。
- **完整还原**：关闭单项开关、关闭总开关或卸载插件都会撤销全部显示改写，不修改任何已安装插件包。
- **冷启动自动加载**：Host 通过 Cordis `inject` 等待 `webServer / systemPrompt / llm / pluginManager` 就绪后再执行，重启 DSH 后无需手动关闭再开启插件。

## 安装

1. 通过 DSH 插件管理器以**本地插件**方式安装本仓库：选择克隆后的本目录，或使用 [GitHub Releases](https://github.com/shy786484/dsh-ui-zh/releases) 中附带的 `dsh-ui-zh-1.1.0.tgz`。
2. 在 DSH `0.3.0-rc.2` / `0.3.0-rc.4` 上首次安装后请启用插件；之后重启 DSH 会自动加载。
3. 打开 **插件 → 已安装 → 界面汉化**。
4. 在插件详情页右上角点击 **汉化设置**，直接跳到设置面板。

仓库无构建步骤、无运行时 npm 依赖：浏览器端是 DSH `dsh.client` 加载的普通 ESM，Host 端入口是 `index.js`。如需自行打包：

```bash
npm pack
```

## 设置面板

| 分区 | 内容 |
| --- | --- |
| 01 显示与语言 | 总开关、全局显示模式、五项功能开关与各自模式覆盖（含权限审批弹窗翻译）、中文思考提示词 |
| 02 翻译引擎 | 按提供方分组的模型下拉、当前引擎、恢复默认官方 Flash |
| 03 翻译任务与还原 | 后台进度、立即翻译、清空缓存、折叠的失败详情、一键还原、数据目录 |
| 04 翻译缓存与手动微调 | 搜索/类型筛选、原文与缓存 ID、可编辑译文、保存/放弃/删除、分页与空状态 |

### 显示模式

| 功能 | 仅显示汉化 | 双语同时显示 |
| --- | --- | --- |
| readme | 仅中文译文 | 中文译文后附 `---` 与完整英文原文 |
| 自动生成描述 | `AI 简介：…` 替代基础描述 | 基础描述 + `· AI 简介：…` |
| 插件名称/描述 | 中文名 / 中文描述 | `中文名（原名）` / `中文译文 · 原文：English` |
| 指令/技能 | 仅显示中文名；选取时还原原标识 | 中文名 + 原标识别名；双语描述 |

README 本身已是中文，或已随包提供中文版文档时，无论显示模式如何都保持中文 / 重定向到中文文档，不重复翻译。

## 隐私

- 不读取、不记录、不保存模型 API 密钥；所有模型调用经 `ctx.llm` 路由到你已在 DSH 中配置的模型服务。
- 开启翻译会让所选模型处理插件名称、描述、README 片段与 `/` 菜单的名称/描述。若不希望发送这些内容，请关闭总开关或对应功能开关。
- 开启“权限审批弹窗翻译”时，待审批操作的工具名、参数/命令与审批原因会发送给所选模型以生成分析面板；审批分析只保存在内存中，不写入 `cache.json`，面板不会自动点击允许/拒绝，也不会改变审批结果。
- 设置与缓存只包含插件公开文本及其翻译，保存在本地；不发送遥测，也不向第三方服务上报。
- 不修改任何已安装插件的 `package.json`、README、locale 文件或 profile 配置；所有改写都发生在运行时/显示层，停用插件即撤销。

## 架构与还原

完整的注入点、Host API、缓存结构、错误对账与还原矩阵见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。概要：

- **Host**：`index.js` 注册 `/api/dsh-ui-zh/*`，经 `ctx.systemPrompt` 注入中文思考提示词，观察 `approval.request`（不改变审批结果）以关联待审批操作与工具调用参数，在 `$DSH_HOME/plugin-data/dsh-ui-zh/` 读写本地状态。
- **Client**：`client.js` 包装 `remote.pluginManager.listBundles` / `readBundleDetail`，拦截 `inputTriggers` 的 `/` 菜单源，观察审批弹窗并插入非阻塞 AI 分析面板，并通过 DSH slots 注册设置面板和详情页“汉化设置”快捷入口。停用/卸载时恢复全部原始方法、断开观察器、移除面板、撤销提示词与路由。
- **引擎**：`ctx.llm.listProviders()` / `listModels()` / `stream()`；默认官方 `deepseek-account` Flash。元数据与菜单使用 JSON 批量翻译，README 按块翻译且不拆断代码围栏。

## 开发与测试

要求：Node.js 22+（独立运行测试）；DSH `0.3.0-rc.2` 或 `0.3.0-rc.4`（完整集成测试及实际使用）。

```bash
npm run check
npm test
```

- `test/core.test.mjs`：设置与模式继承、README 三种分支、缓存/手动微调、错误对账与菜单数据层。
- `test/client.test.mjs`：在 VM 中加载 `client.js` 与假 React/DSH slots，验证 remote 包装、`onPick` 还原原标识、卸载恢复与槽位注册。
- `test/plugin.test.mjs`：Host 入口、HTTP API、提示词注入/撤销、owner 校验、Cordis `inject` 依赖列表。
- `test/cold-start.test.mjs`：从本机 DSH 安装加载真实 `@deepseek-ai/cordis`，验证服务未就绪时不执行 `apply`，全部就绪后恰好执行一次并注册路由与提示词；未安装 DSH 的环境会自动跳过。

在 DSH 环境内 `npm test` 运行全部 27 项测试；独立 Node 环境通过 26 项并跳过 1 项 DSH 专用 Cordis 集成测试。

## 兼容性

- **已验证**：DSH `0.3.0-rc.2` 与 `0.3.0-rc.4`，DSH-X 桌面端与 Web 共用的 `web` profile。
- **已知限制**：DSH `0.3.0-rc.2` / `0.3.0-rc.4` 没有公开的“覆盖已安装插件显示字段”的稳定 API，因此客户端使用运行时包装 `remote.pluginManager` 方法及 `inputTriggers` 的 `/` 源列表。它们已在验证版本工作且会在卸载时恢复，但未来 DSH 版本可能调整这些内部接口。
- DSH 官方 `zh-CN` 语言包已汉化的核心静态界面不会被重复翻译；其他第三方插件自行硬编码的页面/标签不在处理范围。
- 指令与技能汉化的是展示名称，实际调用标识仍保持原文。
- 翻译失败记录保存在内存中表示实时状态，并与缓存对账：在获得可用译文前，真实的未解决失败会继续显示。

## 许可证

[MIT](LICENSE) © 2026 dsh-ui-zh contributors
