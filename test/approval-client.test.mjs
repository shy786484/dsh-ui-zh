import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
    this.children = []
    this.parentNode = null
    this.attrs = new Map()
    this.listeners = new Map()
    this._text = ''
    this.className = ''
    this.id = ''
    this.type = ''
  }
  get isConnected() {
    let node = this
    while (node) {
      if (node === this.ownerDocument.body) return true
      node = node.parentNode
    }
    return false
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.children.push(child)
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) { this.children.splice(index, 1); child.parentNode = null }
    return child
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null
    this.children = []
    this._text = ''
    for (const node of nodes) this.appendChild(node)
  }
  insertAdjacentElement(position, el) {
    if (position !== 'afterend' || !this.parentNode) return null
    const parent = this.parentNode
    const index = parent.children.indexOf(this)
    if (el.parentNode) el.parentNode.removeChild(el)
    el.parentNode = parent
    parent.children.splice(index + 1, 0, el)
    return el
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  setAttribute(key, value) {
    this.attrs.set(key, String(value))
    if (key === 'id') this.id = String(value)
    if (key === 'class') this.className = String(value)
  }
  getAttribute(key) { return this.attrs.has(key) ? this.attrs.get(key) : null }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) || []) fn(event)
  }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join('') }
  set textContent(value) {
    this._text = String(value)
    for (const child of this.children) child.parentNode = null
    this.children = []
  }
  get innerText() { return this.textContent }
  set innerText(value) { this.textContent = value }
  matches(selector) {
    if (selector.startsWith('[') && selector.endsWith(']')) return this.attrs.has(selector.slice(1, -1))
    if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1))
    if (selector.startsWith('#')) return this.id === selector.slice(1)
    return this.tagName.toLowerCase() === selector.toLowerCase()
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child
      const found = child.querySelector(selector)
      if (found) return found
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const walk = (el) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
}

function makeFakeDocument() {
  const doc = {
    baseURI: 'http://127.0.0.1:64290/',
    head: null,
    body: null,
    createElement(tag) { return new FakeElement(tag, doc) },
    getElementById(id) {
      const find = (el) => {
        if (el.id === id) return el
        for (const child of el.children) { const hit = find(child); if (hit) return hit }
        return null
      }
      return find(doc.head) || find(doc.body)
    },
    querySelectorAll(selector) { return doc.body.querySelectorAll(selector) },
  }
  doc.head = new FakeElement('head', doc)
  doc.body = new FakeElement('body', doc)
  return doc
}

function makeMockState({ approvalEnabled = true, approvalMode = 'inherit', globalMode = 'zh' } = {}) {
  const features = {
    readmeZh: { enabled: true, mode: 'inherit' }, autoDesc: { enabled: true, mode: 'inherit' },
    nameZh: { enabled: true, mode: 'inherit' }, commandSkillZh: { enabled: true, mode: 'inherit' },
    approvalZh: { enabled: approvalEnabled, mode: approvalMode },
  }
  const flags = {}; const modes = {}
  for (const [key, value] of Object.entries(features)) {
    flags[key] = value.enabled
    modes[key] = value.mode === 'inherit' ? globalMode : value.mode
  }
  flags.promptZh = true
  return {
    settings: { masterEnabled: true, globalMode, engine: null, features, promptZh: { enabled: true } },
    revision: 1, bootId: 'boot-1', effective: { masterEnabled: true, flags, features: flags, modes },
    progress: { running: false, total: 0, done: 0, failed: 0, errors: [] }, errors: [],
    stats: { entries: 0, manualEntries: 0 }, cacheRevision: 0, providers: [], engine: null,
  }
}

function makeHarness() {
  const doc = makeFakeDocument()
  const observers = []
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  const stateRef = { current: makeMockState() }
  const requests = []
  let failNext = 0
  const analysis = {
    summary: '删除临时目录中的文件',
    whatItDoes: '执行 rm -rf /tmp/foo，删除 /tmp/foo 目录及其内容。',
    files: ['/tmp/foo'], willModify: true, willDelete: true,
    modificationSummary: '会删除 /tmp/foo 目录及其中的文件，操作不可逆。',
    privacyRisks: [], riskLevel: 'high', recommendation: 'reject',
    recommendationReason: '包含递归强制删除，可能造成不可逆数据丢失，建议拒绝。',
    caveats: ['请确认 /tmp/foo 是否确实可以删除。'],
  }
  const fetchImpl = async (url, opts = {}) => {
    const path = new URL(url).pathname.replace(/^\/api\/dsh-ui-zh\//, '')
    const body = opts.body ? JSON.parse(opts.body) : undefined
    requests.push({ path, body })
    if (path === 'state') return { ok: true, status: 200, text: async () => JSON.stringify(stateRef.current) }
    if (path === 'approval/analyze') {
      if (failNext > 0) {
        failNext -= 1
        return { ok: false, status: 500, text: async () => JSON.stringify({ ok: false, error: { message: '模型调用失败：测试错误' } }) }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, enabled: stateRef.current.effective.features.approvalZh, mode: stateRef.current.effective.modes.approvalZh, analysis }) }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }
  }
  let definition
  const fakeWindow = { __ModuleLoader__: { load(def) { definition = def } }, requestAnimationFrame: (fn) => setTimeout(fn, 0) }
  const fakeReact = { createElement() { return null }, useState() {}, useEffect() {}, useRef() { return { current: null } } }
  const context = {
    window: fakeWindow, console, URL, URLSearchParams, document: doc, fetch: fetchImpl,
    setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: FakeMutationObserver, AbortController,
    JSON, Map, Set, WeakSet, Symbol, Object, Array, String, Date, Math, Error, Number, Boolean, RegExp, Promise,
  }
  vm.runInNewContext(code, context, { filename: 'client.js' })
  const plugin = definition.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require: ' + name) })
  const effectCleanups = []
  const registeredSlots = []
  const ctx = {
    remote: { pluginManager: { listBundles: async () => ({ ok: true, value: [] }), readBundleDetail: async () => ({ ok: true, value: { status: 'none' } }) } },
    slots: { inject(name, fn) { return fn() }, register(opts, component) { registeredSlots.push({ opts, component }); return { name: opts.name } } },
    effect(fn) { const out = fn(); effectCleanups.push(out); return out },
    get() { return undefined }, emit() {}, root: { emit() {} },
  }
  plugin.apply(ctx)
  const configSlot = registeredSlots.find((slot) => slot.opts.name === 'plugins.bundle.config')
  async function localChange(nextState) {
    if (nextState) stateRef.current = nextState
    await configSlot.opts.inject().onLocalChange()
  }
  function notify() { for (const observer of observers) if (!observer.disconnected) observer.callback([]) }
  function addApprovalCard(text) {
    const root = doc.createElement('div'); root.setAttribute('data-approval-key', 'approval:1')
    const card = doc.createElement('div'); root.appendChild(card)
    const strip = doc.createElement('div'); strip.textContent = '等待你的批准'; card.appendChild(strip)
    const body = doc.createElement('div'); body.setAttribute('data-approval-scroll', ''); body.textContent = text; card.appendChild(body)
    const actionRow = doc.createElement('div'); actionRow.textContent = '拒绝 允许一次'; card.appendChild(actionRow)
    let clicks = 0
    actionRow.addEventListener('click', () => { clicks += 1 })
    doc.body.appendChild(root)
    notify()
    return { root, card, strip, body, actionRow, clicks: () => clicks }
  }
  function cleanup() { for (const out of effectCleanups) if (typeof out === 'function') out() }
  return { doc, observers, requests, stateRef, localChange, addApprovalCard, cleanup, setFailNext(n) { failNext = n } }
}

test('审批弹窗客户端：出现弹窗自动调用模型并插入非阻塞分析面板，不点击审批按钮', async () => {
  const h = makeHarness()
  try {
    await sleep(60)
    const card = h.addApprovalCard('允许使用 danger-full-access 权限执行此操作：需要写入\nrm -rf /tmp/foo')
    await sleep(100)
    const panel = card.root.querySelector('[data-duiz-approval-panel]')
    assert.ok(panel, '应插入 AI 审批分析面板')
    assert.deepEqual(card.card.children.map((c) => c.tagName), ['DIV', 'DIV', 'DIV', 'DIV'])
    assert.equal(card.card.children[2], panel, '面板位于审批正文与操作按钮之间')
    const text = panel.textContent
    for (const expected of ['AI 审批助手', '高风险', '建议拒绝', '做什么', '涉及文件 / 路径', '会不会改动或删除', '隐私风险', '建议理由', '删除临时目录中的文件', '/tmp/foo', '可能删除', '模型未发现明显隐私风险', '不会自动批准或拒绝']) {
      assert.ok(text.includes(expected), '面板应包含：' + expected)
    }
    assert.ok(!text.includes('原始审批信息'), '仅中文模式不显示原文折叠区')
    assert.equal(card.actionRow.textContent, '拒绝 允许一次')
    assert.equal(card.clicks(), 0, '不得自动点击允许或拒绝')
    const analyze = h.requests.filter((r) => r.path === 'approval/analyze')
    assert.equal(analyze.length, 1)
    assert.match(analyze[0].body.text, /rm -rf \/tmp\/foo/)
    let stopped = false
    panel.dispatchEvent({ type: 'keydown', key: 'Enter', stopPropagation() { stopped = true } })
    assert.equal(stopped, true, '面板内按键不得触发审批快捷键')
  } finally { h.cleanup() }
})

test('审批弹窗客户端：关闭开关移除面板并中止请求，重新开启后恢复；双语模式显示原始审批信息', async () => {
  const h = makeHarness()
  try {
    await sleep(60)
    const card = h.addApprovalCard('允许使用 danger-full-access 权限执行此操作：需要写入\nrm -rf /tmp/foo')
    await sleep(100)
    assert.ok(card.root.querySelector('[data-duiz-approval-panel]'))
    await h.localChange(makeMockState({ approvalEnabled: false }))
    await sleep(60)
    assert.equal(card.root.querySelector('[data-duiz-approval-panel]'), null, '关闭开关后不残留分析面板')
    await h.localChange(makeMockState({ approvalEnabled: true, approvalMode: 'bilingual' }))
    await sleep(100)
    const panel = card.root.querySelector('[data-duiz-approval-panel]')
    assert.ok(panel, '重新开启后恢复分析面板')
    assert.ok(panel.textContent.includes('原始审批信息'), '双语模式显示原始审批信息')
    assert.ok(panel.textContent.includes('rm -rf /tmp/foo'))
    assert.ok(panel.querySelector('details'))
  } finally { h.cleanup() }
})

test('审批弹窗客户端：模型失败显示错误与重试，重试成功后展示分析；卸载清理面板与样式', async () => {
  const h = makeHarness()
  try {
    await sleep(60)
    h.setFailNext(1)
    const card = h.addApprovalCard('允许使用 danger-full-access 权限执行此操作：需要写入\nrm -rf /tmp/foo')
    await sleep(100)
    let panel = card.root.querySelector('[data-duiz-approval-panel]')
    assert.ok(panel.textContent.includes('分析失败'))
    assert.ok(panel.textContent.includes('模型调用失败：测试错误'))
    const retry = panel.querySelector('.duiz-approval-retry')
    assert.ok(retry)
    retry.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} })
    await sleep(100)
    panel = card.root.querySelector('[data-duiz-approval-panel]')
    assert.ok(panel.textContent.includes('高风险'))
    assert.ok(panel.textContent.includes('建议拒绝'))
    assert.equal(h.requests.filter((r) => r.path === 'approval/analyze').length, 2)
    h.cleanup()
    assert.equal(card.root.querySelector('[data-duiz-approval-panel]'), null, '卸载后移除面板')
    assert.equal(h.doc.getElementById('duiz-approval-style'), null, '卸载后移除注入样式')
    assert.ok(h.observers.every((o) => o.disconnected), '卸载后断开 MutationObserver')
  } finally { h.cleanup() }
})
