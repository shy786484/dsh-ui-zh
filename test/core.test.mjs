import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultSettings, mergeSettings, featureEnabled, resolveMode, effectiveSummary,
} from '../lib/constants.js'
import {
  isChinese, sha256, cacheKey, splitMarkdown, needsTranslation,
} from '../lib/text.js'
import { createStore } from '../lib/store.js'
import { createTranslator, inspectLocalized, summaryContextFor, isInstalledBundle } from '../lib/translator.js'
import {
  makeWorld, withWorld, makeFakeLlm, makeBundles, ENGLISH_README, CHINESE_README,
  NATIVE_CHINESE_README, ONLY_CHINESE_SIBLING, silentLogger,
} from './helpers.mjs'

const bilingualReadme = (original, translated) => translated + '\n\n---\n\n**英文原文（English original）**\n\n' + original

test('设置默认值：五项功能默认开启且模式跟随全局；总开关与单项开关、双层显示模式正确解析', () => {
  const s = defaultSettings()
  assert.equal(s.masterEnabled, true)
  assert.equal(s.globalMode, 'zh')
  assert.equal(s.engine, null)
  for (const key of ['readmeZh', 'autoDesc', 'nameZh', 'commandSkillZh', 'approvalZh']) {
    assert.deepEqual(s.features[key], { enabled: true, mode: 'inherit' })
    assert.equal(resolveMode(s, key), 'zh')
  }
  assert.equal(featureEnabled(s, 'promptZh'), true)
  const bilingual = mergeSettings(s, { globalMode: 'bilingual' })
  assert.equal(resolveMode(bilingual, 'nameZh'), 'bilingual')
  const overridden = mergeSettings(bilingual, { features: { nameZh: { mode: 'zh' }, readmeZh: { mode: 'bilingual' } } })
  assert.equal(resolveMode(overridden, 'nameZh'), 'zh')
  assert.equal(resolveMode(overridden, 'readmeZh'), 'bilingual')
  assert.equal(resolveMode(overridden, 'autoDesc'), 'bilingual')
  const zhGlobal = mergeSettings(s, { globalMode: 'zh', features: { readmeZh: { mode: 'bilingual' } } })
  assert.equal(resolveMode(zhGlobal, 'nameZh'), 'zh')
  assert.equal(resolveMode(zhGlobal, 'readmeZh'), 'bilingual')
  assert.equal(featureEnabled(mergeSettings(s, { masterEnabled: false }), 'nameZh'), false)
  assert.equal(featureEnabled(mergeSettings(s, { masterEnabled: false }), 'promptZh'), false)
  const summary = effectiveSummary(mergeSettings(s, { features: { autoDesc: { mode: 'bilingual', enabled: false } } }))
  assert.equal(summary.features.autoDesc, false)
  assert.equal(summary.flags.autoDesc, false)
  assert.equal(summary.modes.autoDesc, 'bilingual')
  assert.throws(() => mergeSettings(s, { globalMode: 'en' }), /globalMode/)
  assert.throws(() => mergeSettings(s, { features: { nope: { enabled: true } } }), /未知汉化功能/)
  assert.throws(() => mergeSettings(s, { unknown: 1 }), /未知设置项/)
  assert.throws(() => mergeSettings(s, { engine: { provider: '', model: 'x' } }), /engine/)
})

test('中文检测与 Markdown 分块：中文不译、英文需译、代码围栏不被拆分、双语拼接含原文与译文', () => {
  assert.equal(isChinese(NATIVE_CHINESE_README), true)
  assert.equal(isChinese(CHINESE_README), true)
  assert.equal(isChinese(ENGLISH_README), false)
  assert.equal(isChinese('OK'), false)
  assert.equal(needsTranslation('简体中文已经存在'), false)
  assert.equal(needsTranslation('Plain English label'), true)
  const doc = [
    '# Title', '', 'An English paragraph explaining the feature in enough words.', '',
    '```js', ...Array.from({ length: 60 }, (_, i) => `const line${i} = "value-${i}";`), '```', '',
    '## Second part', '', 'Another English paragraph with more details and links [docs](https://example.com).', '',
  ].join('\n')
  const chunks = splitMarkdown(doc, 400)
  assert.ok(chunks.length >= 2)
  for (const chunk of chunks) {
    const fences = (chunk.match(/^```/gm) ?? []).length
    assert.equal(fences % 2, 0, '每个分块内的代码围栏必须成对闭合')
  }
  assert.ok(chunks.some((c) => c.includes('const line59')))
  const bi = bilingualReadme('英文原文', '中文译文')
  assert.ok(bi.includes('中文译文'))
  assert.ok(bi.indexOf('中文译文') < bi.indexOf('英文原文'))
  assert.ok(bi.includes('英文原文'))
  assert.equal(cacheKey('title', 'Alpha Tool'), 'title:' + sha256('Alpha Tool'))
})

test('翻译引擎：默认选择 DSH 官方 Flash；手动选择备用服务；显式选择失效时回退默认', async () => {
  await withWorld({}, async (w) => {
    const state = await w.translator.getState()
    assert.equal(state.engine.provider, 'deepseek-account')
    assert.equal(state.engine.model, 'deepseek-flash')
    assert.equal(state.engine.isDefault, true)
    assert.equal(state.providers.length, 2)
    await w.translator.awaitWarm(15000)
    assert.ok(w.llm.calls.every((c) => c.provider === 'deepseek-account' && c.model === 'deepseek-flash'))
    const callsBefore = w.llm.calls.length
    await w.translator.saveSettings({ engine: { provider: 'alt-provider', model: 'alt-chat' } })
    await w.translator.awaitWarm(15000)
    await w.translator.cacheClear()
    await w.translator.awaitWarm(15000)
    const recent = w.llm.calls.slice(callsBefore)
    assert.ok(recent.length > 0, '清空缓存后应重新翻译')
    assert.ok(recent.every((c) => c.provider === 'alt-provider' && c.model === 'alt-chat'))
    const engines = { providers: [{ id: 'alt-provider', models: [{ id: 'alt-chat' }] }], models: [{ provider: 'alt-provider', id: 'alt-chat' }], defaultEngine: { provider: 'deepseek-account', model: 'deepseek-flash', isDefault: true } }
    const fallback = w.translator._resolveEngine(engines, { engine: { provider: 'gone', model: 'gone-model' } })
    assert.equal(fallback.provider, 'deepseek-account')
    assert.equal(fallback.model, 'deepseek-flash')
    assert.equal(inspectLocalized({ en: 'Beta', 'zh-CN': '贝塔' }).alreadyZh, true)
  })
})

test('readme 三种情况与显示模式：中文原位不动、中文版重定向、纯英文翻译；双语包含原文；关闭开关恢复', async () => {
  await withWorld({}, async (w) => {
    // 1. 英文 README -> 翻译，保持 path/origin；不调用模型翻译插件元数据之外的无关 bundle
    const en = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.equal(en.status, 'found')
    assert.equal(en.origin, 'readme')
    assert.equal(en.path, 'README.md')
    assert.ok(en.markdown.startsWith('【中文译文】'))
    assert.ok(!en.markdown.includes('Alpha Tool helps developers'))
    const readmeCalls = w.llm.calls.filter((c) => c.system.includes('Markdown 文档片段'))
    assert.ok(readmeCalls.length >= 1)
    assert.ok(w.entry('readme', splitMarkdown(ENGLISH_README, 2600)[0]))

    // 2. 英文主 README + README.zh-CN.md -> 重定向到中文文档，不翻译该 README
    w.llm.calls.length = 0
    const beta = await w.translator.readDetail('fixture-beta', 'zh-CN', {})
    assert.equal(beta.status, 'found')
    assert.equal(beta.path, 'README.zh-CN.md')
    assert.equal(beta.markdown, CHINESE_README)
    assert.equal(w.llm.calls.filter((c) => c.user.includes('Alpha Tool helps') || c.user.includes('贝塔')).length, 0)

    // 3. 原本就是中文 -> 原样返回、不产生 readme 缓存
    const native = await w.translator.readDetail('fixture-native', 'zh-CN', {})
    assert.equal(native.markdown, NATIVE_CHINESE_README)
    assert.equal(native.path, 'README.md')

    // 仅存在 README.zh.md（官方 readBundleDetail 返回 none）-> 依然找到并重定向
    const zeta = await w.translator.readDetail('fixture-zeta', 'zh-CN', {})
    assert.equal(zeta.status, 'found')
    assert.equal(zeta.path, 'README.zh.md')
    assert.equal(zeta.markdown, ONLY_CHINESE_SIBLING)

    // 未安装/未选中的官方可选包不改写
    const optional = await w.translator.readDetail('fixture-optional', 'zh-CN', {})
    assert.equal(optional.status, 'found')
    assert.equal(optional.markdown, ENGLISH_README)

    // 4. 双语同时显示：英文原文 + 中文译文同时出现
    await w.translator.saveSettings({ globalMode: 'bilingual' })
    const bi = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(bi.markdown.indexOf('Alpha Tool helps developers') >= 0)
    assert.ok(bi.markdown.indexOf('【中文译文】') >= 0)
    assert.ok(bi.markdown.indexOf('英文原文') >= 0)
    // 重定向情况在双语模式下仍直接使用中文版本文档
    const betaBi = await w.translator.readDetail('fixture-beta', 'zh-CN', {})
    assert.equal(betaBi.markdown, CHINESE_README)

    // 5. 单项覆盖：全局双语时 readme 单独设为仅中文
    await w.translator.saveSettings({ features: { readmeZh: { mode: 'zh' } } })
    const zh = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(zh.markdown.startsWith('【中文译文】'))
    assert.ok(!zh.markdown.includes('Alpha Tool helps developers'))

    // 6. 关闭 readme 开关：恢复原文（重定向也不再发生）
    await w.translator.saveSettings({ features: { readmeZh: { enabled: false } } })
    assert.deepEqual(await w.translator.readDetail('fixture-alpha', 'zh-CN', {}), {
      status: 'found', origin: 'readme', path: 'README.md', markdown: ENGLISH_README,
    })
    assert.deepEqual(await w.translator.readDetail('fixture-beta', 'zh-CN', {}), {
      status: 'found', origin: 'readme', path: 'README.md', markdown: ENGLISH_README,
    })
    assert.deepEqual(await w.translator.readDetail('fixture-zeta', 'zh-CN', {}), { status: 'none' })
    assert.deepEqual(await w.translator.readDetail('fixture-native', 'zh-CN', {}), {
      status: 'found', origin: 'readme', path: 'README.md', markdown: NATIVE_CHINESE_README,
    })
  })
})

test('四项开关独立生效、互不影响；总开关关闭后 listBundles 与原文逐字段完全一致', async () => {
  await withWorld({}, async (w) => {
    const original = makeBundles()
    const pretty = await w.translator.listBundles({}, { wait: true })
    const find = (arr, name) => arr.find((b) => b.name === name)
    const alpha = find(pretty, 'fixture-alpha')
    assert.equal(alpha.meta.title, '名〈Alpha Tool〉')
    // 默认 autoDesc 模式为 zh，仅显示生成的中文简介（独立描述层）
    assert.match(alpha.meta.description, /^AI 简介：简介〈/)
    assert.equal(find(pretty, 'fixture-optional').meta.title, 'Optional Package')
    assert.equal(find(pretty, 'fixture-beta').meta.title.en, 'Beta Plugin')
    // 原生中文条目的名称保持原样；开启“自动生成插件描述”后其描述层独立生成 AI 简介
    assert.equal(find(pretty, 'fixture-native').meta.title, '原生中文插件')
    assert.equal(find(pretty, 'fixture-native').meta.description, 'AI 简介：简介〈原生中文插件〉')
    // 已安装但禁用的 zeta 也会生成简介
    assert.equal(find(pretty, 'fixture-zeta').meta.title, 'Zeta 工具')
    assert.match(find(pretty, 'fixture-zeta').meta.description, /^AI 简介：/)

    // 仅关闭自动生成描述 -> 标题译文保留；描述恢复为“名称汉化”的译文，而不是原文
    await w.translator.saveSettings({ features: { autoDesc: { enabled: false } } })
    const noSummary = await w.translator.listBundles({}, { wait: true })
    const alpha2 = find(noSummary, 'fixture-alpha')
    assert.equal(alpha2.meta.title, '名〈Alpha Tool〉')
    assert.equal(alpha2.meta.description, '译〈Alpha does English work.〉')
    await w.translator.cacheClear()
    w.llm.calls.length = 0
    await w.translator.awaitWarm(15000)
    assert.equal(w.llm.calls.filter((c) => c.system.includes('简介')).length, 0, '关闭自动生成描述后不再调用摘要生成')

    // 仅关闭名称汉化（autoDesc 重新开启） -> 名称与基础描述恢复原文，但 AI 简介仍独立生成并附加
    await w.translator.saveSettings({ features: { autoDesc: { enabled: true }, nameZh: { enabled: false } } })
    const noName = await w.translator.listBundles({}, { wait: true })
    const alpha3 = find(noName, 'fixture-alpha')
    assert.equal(alpha3.meta.title, 'Alpha Tool')
    assert.equal(alpha3.meta.description, 'AI 简介：简介〈Alpha Tool〉')
    assert.deepEqual(find(noName, 'fixture-beta').meta.title, original.find((b) => b.name === 'fixture-beta').meta.title)
    assert.equal(find(noName, 'fixture-beta').meta.description, 'AI 简介：简介〈贝塔插件〉')
    const menu = await w.translator.translateMenu('command', [{ name: 'compact', label: 'Compact', description: 'Compact the conversation.' }])
    assert.equal(menu.enabled, true)
    assert.equal(menu.items[0].zhName, '译〈Compact〉')

    // 仅关闭指令/技能汉化 -> tab 列表仍翻译，菜单关闭
    await w.translator.saveSettings({ features: { nameZh: { enabled: true }, commandSkillZh: { enabled: false } } })
    const noMenu = await w.translator.listBundles({}, { wait: true })
    assert.equal(find(noMenu, 'fixture-alpha').meta.title, '名〈Alpha Tool〉')
    const menuOff = await w.translator.translateMenu('command', [{ name: 'compact', label: 'Compact', description: 'Compact the conversation.' }])
    assert.equal(menuOff.enabled, false)
    // README 仍然可用
    const readmeStill = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(readmeStill.markdown.startsWith('【中文译文】'))

    // 仅关闭 readme -> 列表、菜单仍翻译，README 恢复英文
    await w.translator.saveSettings({ features: { commandSkillZh: { enabled: true }, readmeZh: { enabled: false } } })
    const readmeOff = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.equal(readmeOff.markdown, ENGLISH_README)
    const listStill = await w.translator.listBundles({}, { wait: true })
    assert.equal(find(listStill, 'fixture-alpha').meta.title, '名〈Alpha Tool〉')
    const menuStill = await w.translator.translateMenu('command', [{ name: 'compact', label: 'Compact', description: 'Compact the conversation.' }])
    assert.equal(menuStill.enabled, true)

    // 总开关关闭 -> 不论单项如何设置，所有出厂数据原样返回
    await w.translator.saveSettings({ masterEnabled: false, features: { readmeZh: { enabled: true }, autoDesc: { enabled: true }, nameZh: { enabled: true }, commandSkillZh: { enabled: true } } })
    const allOff = await w.translator.listBundles({}, { wait: true })
    assert.deepEqual(allOff, original)
    assert.deepEqual(await w.translator.readDetail('fixture-alpha', 'zh-CN', {}), w.docs['fixture-alpha'])
    assert.equal((await w.translator.translateMenu('command', [{ name: 'compact', description: 'Compact.' }])).enabled, false)
    const st = await w.translator.getState()
    assert.equal(st.effective.masterEnabled, false)
    assert.equal(Object.values(st.effective.features).every((v) => v === false), true)
  })
})

test('插件名称/描述的双语与仅中文：全局模式与单项覆盖在数据层均生效（含已有 zh 字段的插件）', async () => {
  await withWorld({}, async (w) => {
    const original = makeBundles()
    // 全局双语、全部跟随
    await w.translator.saveSettings({ globalMode: 'bilingual', features: { autoDesc: { mode: 'zh' } } })
    w.llm.calls.length = 0
    const bi = await w.translator.listBundles({}, { wait: true })
    const find = (arr, name) => arr.find((b) => b.name === name)
    const alpha = find(bi, 'fixture-alpha')
    assert.equal(alpha.meta.title, '名〈Alpha Tool〉（Alpha Tool）')
    // autoDesc 单项显式设为仅中文：独立描述层只展示 AI 简介
    assert.equal(alpha.meta.description, 'AI 简介：简介〈Alpha Tool〉')
    const beta = find(bi, 'fixture-beta')
    assert.equal(beta.meta.title, '贝塔插件（Beta Plugin）', '已有 zh 字段的插件在双语模式下也同时显示英文原名，不调用翻译')
    assert.equal(beta.meta.description, 'AI 简介：简介〈贝塔插件〉')
    assert.equal(w.llm.calls.filter((c) => c.user.includes('Beta') && !c.system.includes('简介')).length, 0)

    // 全局双语，单项 nameZh=zh -> 名称与描述仅中文（无原文），autoDesc 继承双语 -> 描述前缀中文译文 + AI 简介；其他项如 readme 继承双语
    await w.translator.saveSettings({ features: { autoDesc: { mode: 'inherit' }, nameZh: { mode: 'zh' } } })
    const mixed = await w.translator.listBundles({}, { wait: true })
    const alphaMix = find(mixed, 'fixture-alpha')
    assert.equal(alphaMix.meta.title, '名〈Alpha Tool〉')
    assert.match(alphaMix.meta.description, /^译〈Alpha does English work\.〉 · AI 简介：简介〈/)
    assert.ok(!alphaMix.meta.description.includes('原文：'))
    const readmeMix = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(readmeMix.markdown.includes('英文原文'), 'readme 继承全局双语')

    // 全局仅中文，单项 readmeZh=bilingual、autoDesc=bilingual、nameZh=bilingual；autoDesc 左侧描述跟随 nameZh 的单语
    await w.translator.saveSettings({ globalMode: 'zh', features: { readmeZh: { mode: 'bilingual' }, autoDesc: { mode: 'bilingual' }, nameZh: { mode: 'bilingual' } } })
    const mixed2 = await w.translator.listBundles({}, { wait: true })
    const alphaMix2 = find(mixed2, 'fixture-alpha')
    assert.equal(alphaMix2.meta.title, '名〈Alpha Tool〉（Alpha Tool）')
    assert.match(alphaMix2.meta.description, /^译〈Alpha does English work\.〉 · 原文：Alpha does English work\. · AI 简介：/)
    const readmeMix2 = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(readmeMix2.markdown.includes('英文原文'))
    const betaMix2 = find(mixed2, 'fixture-beta')
    assert.equal(betaMix2.meta.title, '贝塔插件（Beta Plugin）')

    // 仅中文全局：恢复纯中文输出；关闭 autoDesc 后已有 zh 字段的插件保持原始多语言对象，不调用翻译
    await w.translator.saveSettings({ features: { readmeZh: { mode: 'inherit' }, autoDesc: { mode: 'inherit', enabled: false }, nameZh: { mode: 'inherit' } } })
    const zh = await w.translator.listBundles({}, { wait: true })
    const alphaZh = find(zh, 'fixture-alpha')
    assert.equal(alphaZh.meta.title, '名〈Alpha Tool〉')
    assert.equal(alphaZh.meta.description, '译〈Alpha does English work.〉')
    const betaZh = find(zh, 'fixture-beta')
    assert.equal(betaZh.meta.title.en, 'Beta Plugin')
    assert.equal(betaZh.meta.description['zh-CN'], '贝塔中文描述。')
    // 已启用的官方随附插件属于目标集合；未安装且未启用的可选包不处理
    assert.equal(find(zh, 'fixture-official').meta.title, '名〈Official Fixture〉')
    assert.equal(find(zh, 'fixture-optional').meta.title, 'Optional Package')
  })
})

test('菜单翻译：指令与技能都产出中文名称/描述，原生中文直接识别，已中文的原生字段不改写也不调用模型', async () => {
  await withWorld({}, async (w) => {
    const commands = await w.translator.translateMenu('command', [
      { name: 'compact', label: '压缩', description: '压缩当前对话上下文' },
      { name: 'review', label: 'Review', description: 'Review the current patch.' },
      { name: 'plain', description: 'Do something useful.' },
      { name: 'empty', description: '' },
    ])
    assert.equal(commands.enabled, true)
    assert.equal(commands.items[0].zhName, '压缩')
    assert.equal(commands.items[0].nameNativeChinese, true)
    assert.equal(commands.items[0].zhDescription, '压缩当前对话上下文')
    assert.equal(commands.items[0].descNativeChinese, true)
    assert.equal(commands.items[1].zhName, '译〈Review〉')
    assert.equal(commands.items[1].zhDescription, '译〈Review the current patch.〉')
    assert.equal(commands.items[2].zhName, '译〈plain〉')
    assert.equal(commands.items[3].zhDescription, null)
    const skills = await w.translator.translateMenu('skill', [
      { name: 'android-dev', description: 'Build Android apps with the emulator tools.' },
      { name: '中文技能', description: '已经是中文的技能描述。' },
    ])
    assert.equal(skills.enabled, true)
    assert.equal(skills.items[0].zhName, '译〈android-dev〉')
    assert.equal(skills.items[0].zhDescription, '译〈Build Android apps with the emulator tools.〉')
    assert.equal(skills.items[1].nameNativeChinese, true)
    assert.equal(skills.items[1].descNativeChinese, true)
    assert.ok(w.entry('command', 'Review'))
    assert.ok(w.entry('command-description', 'Review the current patch.'))
    assert.ok(w.entry('skill-name', 'android-dev'))
    assert.ok(w.entry('skill-description', 'Build Android apps with the emulator tools.'))
    // 桌面端与 Web 端共用 Host 数据；空输入安全
    assert.deepEqual((await w.translator.translateMenu('command', [])).items, [])
    // 关闭总开关后菜单立即关闭
    await w.translator.saveSettings({ masterEnabled: false })
    assert.equal((await w.translator.translateMenu('skill', [{ name: 'x', description: 'Y' }])).enabled, false)
  })
})

test('缓存持久化、手动微调、删除与重启恢复：设置/缓存写入本地，手动译文覆盖模型结果且重启后仍生效', async () => {
  await withWorld({}, async (w) => {
    await w.translator.listBundles({}, { wait: true })
    await w.translator.saveSettings({})
    assert.equal(fs.existsSync(w.store.stateFile), true)
    const readme = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(readme.markdown.startsWith('【中文译文】'))
    const titleEntry = w.titleEntry('fixture-alpha')
    assert.ok(titleEntry)
    assert.equal(titleEntry.translation, '名〈Alpha Tool〉')
    assert.equal(fs.existsSync(w.store.cacheFile), true)
    const saved = JSON.parse(fs.readFileSync(w.store.cacheFile, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.entries[titleEntry.id].translation, '名〈Alpha Tool〉')

    // 手动微调：PUT 缓存 -> 持久化 manual 标记 -> listBundles 立即使用微调译文
    const updated = await w.translator.cacheUpdate(titleEntry.id, '阿尔法工具')
    assert.equal(updated.entry.manual, true)
    // 再次触发模型补齐时，手动微调条目不被模型返回覆盖
    await w.translator._ensureTexts('title', ['Alpha Tool'])
    assert.equal(w.titleEntry('fixture-alpha').translation, '阿尔法工具')
    assert.equal(w.titleEntry('fixture-alpha').manual, true)
    const afterEdit = await w.translator.listBundles({}, { wait: true })
    assert.equal(afterEdit.find((b) => b.name === 'fixture-alpha').meta.title, '阿尔法工具')
    assert.equal((await w.translator.getState()).stats.manualEntries, 1)

    // 手动微调 README 片段：重新读取时整篇文档使用手动译文
    const chunks = splitMarkdown(ENGLISH_README, 2600)
    const readmeEntry = w.entry('readme', chunks[0])
    assert.ok(readmeEntry)
    await w.translator.cacheUpdate(readmeEntry.id, '# 阿尔法工具\n\n这是人工微调的说明文档。')
    const editedReadme = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(editedReadme.markdown.includes('这是人工微调的说明文档。'))

    // 清空后的后台重译绝不能覆盖手动微调（模型返回覆盖保护）
    await w.translator.cacheClear()
    await w.translator.awaitWarm(15000)
    // 微调条目已清除 -> 模型重新生成
    const regenerated = await w.translator.listBundles({}, { wait: true })
    assert.equal(regenerated.find((b) => b.name === 'fixture-alpha').meta.title, '名〈Alpha Tool〉')
    const newTitle = w.titleEntry('fixture-alpha')
    await w.translator.cacheUpdate(newTitle.id, '人工标题')
    await w.translator.cacheDelete(newTitle.id)
    assert.equal(w.titleEntry('fixture-alpha'), undefined)
    // 删除后下一次列表请求重新生成
    const again = await w.translator.listBundles({}, { wait: true })
    assert.equal(again.find((b) => b.name === 'fixture-alpha').meta.title, '名〈Alpha Tool〉')

    // 关闭插件后保留缓存和设置；重新创建 store/translator 模拟 DSH 重启
    await w.translator.saveSettings({ engine: { provider: 'alt-provider', model: 'alt-chat' }, features: { autoDesc: { enabled: false } } })
    const id2 = w.titleEntry('fixture-alpha')
    await w.translator.cacheUpdate(id2.id, '重启后仍是人工标题')
    w.translator.stop()
    const store2 = createStore({ dataDir: w.dataDir, logger: silentLogger })
    const translator2 = createTranslator({ ctx: w.ctx, store: store2, logger: silentLogger, dataDir: w.dataDir })
    try {
      const st2 = await translator2.getState()
      assert.equal(st2.settings.engine.provider, 'alt-provider')
      assert.equal(st2.settings.features.autoDesc.enabled, false)
      assert.equal(st2.engine.model, 'alt-chat')
      const list2 = await translator2.listBundles({}, { wait: true })
      assert.equal(list2.find((b) => b.name === 'fixture-alpha').meta.title, '重启后仍是人工标题')
      assert.equal(list2.find((b) => b.name === 'fixture-alpha').meta.description, '译〈Alpha does English work.〉')
      assert.equal(w.titleEntry('fixture-alpha').manual, true)
    } finally { translator2.stop() }
  })
})

test('模型失败、非法输出与错误状态：保留原文显示、记录错误、不崩溃，之后仍可恢复翻译', async () => {
  const llm = makeFakeLlm({ fail: '模拟模型服务不可用' })
  await withWorld({ llm }, async (w) => {
    const started = await w.translator.listBundles({}, { wait: true })
    assert.deepEqual(started, makeBundles().filter((b) => b.name === 'fixture-optional' || b.name === 'fixture-beta' || b.name === 'fixture-native' || b.name === 'fixture-zeta' || b.name === 'fixture-official' || b.name === 'fixture-alpha').map((b) => {
      if (b.name === 'fixture-alpha') return { ...b, meta: { ...b.meta } }
      return b
    }))
    const alpha = started.find((b) => b.name === 'fixture-alpha')
    assert.equal(alpha.meta.title, 'Alpha Tool')
    assert.equal(alpha.meta.description, 'Alpha does English work.')
    const st = await w.translator.getState()
    assert.ok(st.errors.length > 0)
    assert.match(st.errors[0].message, /模拟模型服务不可用/)
    const read = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.equal(read.markdown, ENGLISH_README, '翻译失败时回退原文，不显示半截译文')
    // 恢复模型后清空错误并重试成功
    w.llm.fail = null
    await w.translator.cacheClear()
    await w.translator.awaitWarm(15000)
    const recovered = await w.translator.listBundles({}, { wait: true })
    assert.equal(recovered.find((b) => b.name === 'fixture-alpha').meta.title, '名〈Alpha Tool〉')
  })
})

test('失败状态对账：首轮空响应失败、重试成功后旧错误自动消失；未解决的 README 错误保留到成功时再清除', async () => {
  await withWorld({}, async (w) => {
    // 场景：此前 README 请求遇到空响应；随后一次预热中 6 条简介同批遇到空响应；再次预热成功。
    w.llm.emptyMarkdownNext = 1
    const failedRead = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.equal(failedRead.markdown, ENGLISH_README, '翻译失败时 README 保持原文')
    let state = await w.translator.getState()
    assert.equal(state.errors.length, 1)
    assert.equal(state.errors[0].kind, 'readme')

    w.llm.emptySummaryNext = 1
    await w.translator.warmAll()
    state = await w.translator.getState()
    const alpha = w.bundles.find((b) => b.name === 'fixture-alpha')
    assert.equal(w.translator._cached('summary', summaryContextFor(alpha)), undefined)
    const installed = w.bundles.filter(isInstalledBundle)
    const warmErrors = state.errors.filter((e) => e.kind === 'summary')
    assert.ok(installed.length > 0)
    assert.equal(warmErrors.length, installed.length, '已安装目标的简介批次均记录失败')
    assert.match(warmErrors[0].message, /模型返回了空内容/)
    assert.equal(state.progress.failed, installed.length)
    assert.equal(state.errors.filter((e) => e.kind === 'readme').length, 1, '预热不误清尚未解决的 README 错误')

    // 第二次预热：模型正常，6 条简介写入缓存；旧历史错误必须全部消失。
    await w.translator.warmAll()
    state = await w.translator.getState()
    for (const bundle of installed) {
      assert.ok(w.translator._cached('summary', summaryContextFor(bundle)), `${bundle.name} 的简介应已缓存`)
    }
    assert.equal(state.errors.filter((e) => e.kind === 'summary').length, 0, '成功后的旧 summary 失败不得残留')
    assert.equal(state.progress.failed, 0)
    assert.equal(state.progress.errors.length, 0)
    assert.equal(state.errors.length, 1, '尚未成功的 README 失败仍如实保留')
    assert.equal(state.errors[0].kind, 'readme')

    // 同一 README 再次请求成功：写入缓存后对应失败自动清除。
    const okRead = await w.translator.readDetail('fixture-alpha', 'zh-CN', {})
    assert.ok(okRead.markdown.includes('【中文译文】'))
    state = await w.translator.getState()
    assert.equal(state.errors.length, 0, '缓存已有可用译文时不得再报告该条失败')
    assert.equal(state.progress.failed, 0)
    assert.equal(state.progress.lastError, null)
  })
})

test('缓存列表搜索、类型筛选、分页与输入校验', async () => {
  await withWorld({}, async (w) => {
    await w.translator.listBundles({}, { wait: true })
    await w.translator.translateMenu('skill', [{ name: 'android-dev', description: 'Build Android apps with the emulator tools.' }])
    const all = await w.translator.cacheList({ limit: 100 })
    assert.ok(all.total >= 6)
    assert.ok(all.entries.every((e) => typeof e.source === 'string' && typeof e.translation === 'string'))
    const summary = await w.translator.cacheList({ kind: 'summary', limit: 100 })
    assert.ok(summary.total >= 3)
    assert.ok(summary.entries.every((e) => e.kind === 'summary'))
    const search = await w.translator.cacheList({ query: 'android', limit: 100 })
    assert.ok(search.entries.some((e) => e.kind === 'skill-name'))
    const page = await w.translator.cacheList({ offset: 1, limit: 1 })
    assert.equal(page.entries.length, 1)
    await assert.rejects(() => w.translator.cacheUpdate('title:nonexistent', 'x'), /不存在/)
    await assert.rejects(() => w.translator.cacheUpdate(w.titleEntry('fixture-alpha').id, '   '), /不能为空/)
  })
})
