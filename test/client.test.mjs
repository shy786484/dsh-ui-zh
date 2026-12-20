import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const CJK = /[\u3400-\u9fff]/
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeMockState(overrides = {}) {
  const base = {
    settings: {
      masterEnabled: true, globalMode: 'zh', engine: null,
      features: { readmeZh: { enabled: true, mode: 'inherit' }, autoDesc: { enabled: true, mode: 'inherit' }, nameZh: { enabled: true, mode: 'inherit' }, commandSkillZh: { enabled: true, mode: 'inherit' }, approvalZh: { enabled: true, mode: 'inherit' } },
      promptZh: { enabled: true },
    },
    revision: 1, bootId: 'boot-1',
    effective: null,
    progress: { running: false, total: 0, done: 0, failed: 0, errors: [] },
    errors: [],
    stats: { entries: 0, manualEntries: 0 },
    cacheRevision: 0,
    providers: [{ id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
    engine: { provider: 'deepseek-account', model: 'deepseek-flash', isDefault: true },
  };
  if (overrides.settings) base.settings = Object.assign({}, base.settings, overrides.settings)
  const s = base.settings
  const flags = {}; const modes = {}
  for (const k of ['readmeZh', 'autoDesc', 'nameZh', 'commandSkillZh', 'approvalZh']) {
    flags[k] = s.masterEnabled && s.features[k].enabled
    modes[k] = s.features[k].mode === 'inherit' ? s.globalMode : s.features[k].mode
  }
  flags.promptZh = s.masterEnabled && s.promptZh.enabled
  base.effective = { masterEnabled: s.masterEnabled, flags, features: flags, modes }
  return base
}

function loadPlugin(fetchImpl) {
  let definition
  const fakeWindow = { __ModuleLoader__: { load(def) { definition = def } } }
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } }, useState() {}, useEffect() {}, useRef() { return { current: null } },
  }
  const context = {
    window: fakeWindow, console, URL, URLSearchParams,
    document: { baseURI: 'http://127.0.0.1:56149/' },
    fetch: fetchImpl,
    setTimeout, clearTimeout, setInterval, clearInterval,
    JSON, Map, Set, WeakSet, Symbol, Object, Array, String, Date, Math, Error, Number, Boolean, RegExp, Promise,
  }
  vm.runInNewContext(code, context, { filename: 'client.js' })
  assert.ok(definition, 'client.js 必须通过 window.__ModuleLoader__.load 注册')
  assert.equal(definition.id, 'dsh-ui-zh')
  const plugin = definition.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  })
  assert.equal(typeof plugin.apply, 'function')
  assert.ok(plugin.inject.includes('slots') && plugin.inject.includes('remote'))
  return plugin
}

function makeHarness() {
  const stateRef = { current: makeMockState() }
  const requests = []
  const originalBundles = [{ name: 'fixture-a', meta: { title: 'Original A' }, installed: true, enabled: true, availability: 'profile' }]
  const originalDetailDoc = { status: 'found', origin: 'readme', path: 'README.md', markdown: '# Original English' }
  const translatedBundles = [{ name: 'fixture-a', meta: { title: '译文甲', description: '中文简介' }, installed: true, enabled: true, availability: 'profile' }]
  const translatedDetail = { status: 'found', origin: 'readme', path: 'README.md', markdown: '# 中文译文' }
  const commands = [
    { name: 'compact', label: '紧凑', description: '压缩当前对话' },
    { name: 'review', description: 'Review patch.' },
  ]
  const skills = [{ name: 'android-dev', description: 'Build Android apps.' }]
  const picks = []
  const fetchImpl = async (url, opts = {}) => {
    const path = new URL(url).pathname.replace(/^\/api\/dsh-ui-zh\//, '')
    const body = opts.body ? JSON.parse(opts.body) : undefined
    requests.push({ path, body })
    let data
    if (path === 'state') data = stateRef.current
    else if (path === 'list-bundles') data = { ok: true, bundles: translatedBundles }
    else if (path === 'read-detail') data = { ok: true, detail: translatedDetail }
    else if (path === 'menu') {
      const enabled = stateRef.current.effective.features.commandSkillZh
      const items = (body?.items || []).map((it) => {
        const srcName = it.label || it.name || ''
        const nameNative = CJK.test(srcName)
        const descNative = it.description ? CJK.test(it.description) : false
        return {
          name: it.name, nameNativeChinese: nameNative, descNativeChinese: descNative,
          zhName: nameNative ? srcName : '中:' + srcName,
          zhDescription: it.description ? (descNative ? it.description : '中文:' + it.description) : null,
        }
      })
      data = { ok: true, enabled, mode: stateRef.current.effective.modes.commandSkillZh, items }
    } else if (path === 'cache/list') data = { ok: true, total: 0, entries: [] }
    else data = { ok: true }
    return { ok: true, status: 200, text: async () => JSON.stringify(data) }
  }
  const plugin = loadPlugin(fetchImpl)
  const sources = [
    { trigger: '/', name: 'command', order: 1, candidates: async () => commands, onPick(pick) { picks.push({ source: 'command', name: pick.candidate.name, label: pick.candidate.label }); return { kind: 'insert', text: '/' + pick.candidate.name } } },
    { trigger: '/', name: 'skill', order: 2, candidates: async () => skills, onPick(pick) { picks.push({ source: 'skill', name: pick.candidate.name }); return { kind: 'insert', text: '/' + pick.candidate.name } } },
    { trigger: '@', name: 'file', candidates: async () => [{ name: 'README.md' }], onPick(pick) { picks.push({ source: 'file', name: pick.candidate.name }); return { kind: 'insert' } } },
  ]
  const inputTriggers = { live: { sources } }
  const originalSourceCandidates = sources.map((s) => s.candidates)
  const originalListFn = async () => ({ ok: true, value: originalBundles })
  const originalDetailFn = async () => ({ ok: true, value: originalDetailDoc })
  const remote = { pluginManager: { listBundles: originalListFn, readBundleDetail: originalDetailFn } }
  const effectCleanups = []
  const registeredSlots = []
  const ctx = {
    remote,
    slots: {
      inject(name, fn) { return fn() },
      register(opts, component) { registeredSlots.push({ opts, component }); return { name: opts.name } },
    },
    effect(fn) { const out = fn(); effectCleanups.push(out); return out },
    get(name) { return name === 'inputTriggers' ? inputTriggers : undefined },
    emit() {},
    root: { emit() {} },
  }
  plugin.apply(ctx)
  const registeredSlot = registeredSlots.find((slot) => slot.opts.name === 'plugins.bundle.config') || null
  async function localChange(nextState) {
    if (nextState) stateRef.current = nextState
    if (registeredSlot?.opts?.inject) await registeredSlot.opts.inject().onLocalChange()
  }
  function cleanup() {
    for (const out of effectCleanups) if (typeof out === 'function') out()
  }
  return { stateRef, requests, remote, originalList: originalListFn, originalDetail: originalDetailFn, originalBundles, originalDetailValue: originalDetailDoc, translatedBundles, translatedDetail, sources, originalSourceCandidates, picks, inputTriggers, registeredSlot, registeredSlots, localChange, cleanup }
}

test('客户端注册配置面板槽位：key=dsh-ui-zh，页面视图可拿到配置组件与本地变更回调', async () => {
  const h = makeHarness()
  try {
    await sleep(30)
    assert.ok(h.registeredSlot)
    assert.equal(h.registeredSlot.opts.name, 'plugins.bundle.config')
    assert.equal(h.registeredSlot.opts.key, 'dsh-ui-zh')
    assert.equal(typeof h.registeredSlot.component, 'function')
    const injected = h.registeredSlot.opts.inject()
    assert.equal(typeof injected.onLocalChange, 'function')
    const jump = h.registeredSlots.find((slot) => slot.opts.name === 'plugins.detail.actions')
    assert.ok(jump, '应注册插件详情页头部的“汉化设置”快捷动作')
    assert.equal(jump.component({ subject: { kind: 'bundle', pkg: { name: 'other-plugin' } } }), null)
    const el = jump.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-ui-zh' } } })
    assert.equal(el.type, 'button')
    assert.equal(el.props.className, 'duiz-jump')
  } finally { h.cleanup() }
})

test('remote 包装：名称/描述/README 仅在功能生效时替换；关闭开关后调用原始方法并返回原始结果', async () => {
  const h = makeHarness()
  try {
    await sleep(30)
    // 开启：listBundles 与 readBundleDetail 走本地汉化 API
    const listed = await h.remote.pluginManager.listBundles({})
    assert.deepEqual(JSON.parse(JSON.stringify(listed)), { ok: true, value: h.translatedBundles })
    const detail = await h.remote.pluginManager.readBundleDetail('fixture-a', 'zh-CN', {})
    assert.deepEqual(JSON.parse(JSON.stringify(detail)), { ok: true, value: h.translatedDetail })
    assert.ok(h.requests.some((r) => r.path === 'list-bundles'))
    assert.ok(h.requests.some((r) => r.path === 'read-detail' && r.body.name === 'fixture-a'))

    // 关闭 readme 开关：readBundleDetail 直接调用原函数，不访问本地 API
    const offState = makeMockState({ settings: { features: { readmeZh: { enabled: false, mode: 'inherit' }, autoDesc: { enabled: true, mode: 'inherit' }, nameZh: { enabled: true, mode: 'inherit' }, commandSkillZh: { enabled: true, mode: 'inherit' }, approvalZh: { enabled: true, mode: 'inherit' } } } })
    await h.localChange(offState)
    const before = h.requests.filter((r) => r.path === 'read-detail').length
    const origDetail = await h.remote.pluginManager.readBundleDetail('fixture-a', 'zh-CN', {})
    assert.equal(h.requests.filter((r) => r.path === 'read-detail').length, before, '关闭 readme 汉化后不应再请求翻译接口')
    assert.deepEqual(JSON.parse(JSON.stringify(origDetail)), { ok: true, value: h.originalDetailValue })

    // 关闭总开关：listBundles 不再请求翻译接口并返回原文
    await h.localChange(makeMockState({ settings: { masterEnabled: false } }))
    const listBefore = h.requests.filter((r) => r.path === 'list-bundles').length
    assert.deepEqual(await h.remote.pluginManager.listBundles({}), { ok: true, value: h.originalBundles })
    assert.equal(h.requests.filter((r) => r.path === 'list-bundles').length, listBefore)
  } finally { h.cleanup() }
  // 插件生命周期清理后恢复所有原方法
  assert.equal(h.remote.pluginManager.listBundles, h.originalList)
  assert.equal(h.remote.pluginManager.readBundleDetail, h.originalDetail)
})

test('斜杠菜单：双语模式显示“中文名 + 英文别名”和“中文描述 + 原文”，保持原调用标识，非目标来源不受影响', async () => {
  const h = makeHarness()
  try {
    await sleep(30)
    await h.localChange(makeMockState({ settings: { globalMode: 'bilingual' } }))
    const [cmdSource, skillSource, fileSource] = h.sources
    const cmd = await cmdSource.candidates({}, { query: '' })
    // 原生中文 label 与描述保持不动
    assert.equal(cmd[0].name, 'compact'); assert.equal(cmd[0].label, '紧凑'); assert.equal(cmd[0].description, '压缩当前对话')
    // 英文条目：中文 label + 原英文 name（MenuView 以后者作为别名）；描述为中文 + 原文
    assert.equal(cmd[1].name, 'review')
    assert.equal(cmd[1].label, '中:review')
    assert.equal(cmd[1].description, '中文:Review patch. · 原文：Review patch.')
    const skill = await skillSource.candidates({}, { query: '' })
    assert.equal(skill[0].name, 'android-dev')
    assert.equal(skill[0].label, '中:android-dev')
    assert.equal(skill[0].description, '中文:Build Android apps. · 原文：Build Android apps.')
    // 选择后仍插入原始 /review 和 /android-dev
    const outcome = cmdSource.onPick({ candidate: cmd[1] })
    assert.equal(outcome.text, '/review')
    skillSource.onPick({ candidate: skill[0] })
    assert.equal(h.picks.at(-1).name, 'android-dev')
    // @ 触发器来源不被修改
    const file = await fileSource.candidates({}, { query: '' })
    assert.deepEqual(file, [{ name: 'README.md' }])
    // 同一候选重复调用（带状态 revision 的缓存键）不会无限发起请求
    const count = h.requests.filter((r) => r.path === 'menu').length
    await cmdSource.candidates({}, { query: '' })
    assert.equal(h.requests.filter((r) => r.path === 'menu').length, count)
  } finally { h.cleanup() }
})

test('斜杠菜单“仅显示汉化”：不展示英文别名；onPick 把中文展示名还原为原指令/技能标识；关闭开关恢复原始候选对象', async () => {
  const h = makeHarness()
  try {
    await sleep(30)
    await h.localChange(makeMockState({ settings: { globalMode: 'zh' } }))
    const [cmdSource, skillSource] = h.sources
    const cmd = await cmdSource.candidates({}, { query: '' })
    // compact 的原 label 已是中文、name 为英文：仅中文时隐藏英文别名，但选择后仍还原为 /compact
    assert.equal(cmd[0].name, '紧凑')
    assert.equal(cmd[0].label, undefined)
    assert.equal(cmd[0].description, '压缩当前对话')
    const compactPick = cmdSource.onPick({ candidate: cmd[0] })
    assert.equal(compactPick.text, '/compact')
    assert.equal(h.picks.at(-1).name, 'compact')
    // 原本英文的指令：展示中文名，无英文别名，描述只有中文
    assert.equal(cmd[1].name, '中:review')
    assert.equal(cmd[1].label, undefined)
    assert.equal(cmd[1].description, '中文:Review patch.')
    const reviewPick = cmdSource.onPick({ candidate: cmd[1] })
    assert.equal(reviewPick.text, '/review')
    assert.equal(h.picks.at(-1).name, 'review')
    // 技能：名称与描述均汉化，选择后仍插入原技能标识
    const skill = await skillSource.candidates({}, { query: '' })
    assert.equal(skill[0].name, '中:android-dev')
    assert.equal(skill[0].label, undefined)
    assert.equal(skill[0].description, '中文:Build Android apps.')
    const pick = skillSource.onPick({ candidate: skill[0] })
    assert.equal(pick.text, '/android-dev')
    assert.equal(h.picks.at(-1).name, 'android-dev')

    // 中文查询：回退为拉取全量候选后按中文显示名/描述过滤
    const filtered = await skillSource.candidates({}, { query: '中:android' })
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].name, '中:android-dev')
    const filteredNone = await skillSource.candidates({}, { query: '完全不存在' })
    assert.equal(filteredNone.length, 0)

    // 关闭指令/技能汉化：返回原始候选对象（含原生 label 与英文描述），不发生改写
    const offState = makeMockState({ settings: { features: { readmeZh: { enabled: true, mode: 'inherit' }, autoDesc: { enabled: true, mode: 'inherit' }, nameZh: { enabled: true, mode: 'inherit' }, commandSkillZh: { enabled: false, mode: 'inherit' }, approvalZh: { enabled: true, mode: 'inherit' } } } })
    await h.localChange(offState)
    const offCmd = await cmdSource.candidates({}, { query: '' })
    assert.equal(offCmd[0].name, 'compact')
    assert.equal(offCmd[0].label, '紧凑')
    assert.equal(offCmd[1].name, 'review')
    assert.equal(offCmd[1].label, undefined)
    assert.equal(offCmd[1].description, 'Review patch.')
    const offSkill = await skillSource.candidates({}, { query: '' })
    assert.equal(offSkill[0].name, 'android-dev')
    assert.equal(offSkill[0].label, undefined)
  } finally { h.cleanup() }
  // 生命周期结束后 source 方法恢复为原始函数
  assert.equal(h.sources[0].candidates, h.originalSourceCandidates[0])
  assert.equal(h.sources[1].candidates, h.originalSourceCandidates[1])
})

test('卸载清理：恢复 source 方法与 remote 方法，不残留包装或定时器', async () => {
  const h = makeHarness()
  await sleep(30)
  const wrapped = h.sources[0].candidates
  assert.notEqual(wrapped, h.originalSourceCandidates[0])
  h.cleanup()
  assert.equal(h.remote.pluginManager.listBundles, h.originalList)
  assert.equal(h.remote.pluginManager.readBundleDetail, h.originalDetail)
  // cleanup 后 source 对象上的方法恢复为原始版本，不残留包装
  assert.equal(h.sources[0].candidates, h.originalSourceCandidates[0])
  assert.equal(h.sources[1].candidates, h.originalSourceCandidates[1])
  assert.equal(h.sources[0].candidates === wrapped, false)
})
