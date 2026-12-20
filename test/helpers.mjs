import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createStore } from '../lib/store.js'
import { createTranslator, titleContextFor } from '../lib/translator.js'
import { cacheKey } from '../lib/text.js'

export const silentLogger = { info() {}, warn() {}, error() {}, debug() {} }

export const ENGLISH_README = '# Alpha Tool\n\nAlpha Tool helps developers inspect widgets from the command line.\n\n```js\nconst untouched = "code stays verbatim"\n```\n\n## Usage\n\nRun the tool and read the report.\n'

export const CHINESE_README = '# 贝塔插件\n\n贝塔插件的中文文档：用于演示“存在中文版本文档时重定向”的情况。\n\n```bash\n# 代码块保持原样\necho beta\n```\n'

export const NATIVE_CHINESE_README = '# 原生中文插件\n\n这个插件的说明文档本身就是简体中文，因此不应调用模型翻译，也不应被改写。\n'

export const ONLY_CHINESE_SIBLING = '# 仅有中文文档的插件\n\n这个插件只有一份中文版说明文档，英文主文档不存在。\n'

export function makeBundles() {
  return [
    {
      name: 'fixture-alpha', version: '1.0.0', availability: 'profile', installed: true, enabled: true,
      meta: { title: 'Alpha Tool', description: 'Alpha does English work.' },
      description: 'Alpha does English work.',
    },
    {
      name: 'fixture-beta', version: '1.2.0', availability: 'profile', installed: true, enabled: true,
      meta: {
        title: { en: 'Beta Plugin', 'zh-CN': '贝塔插件' },
        description: { en: 'Beta English text.', 'zh-CN': '贝塔中文描述。' },
      },
    },
    {
      name: 'fixture-native', version: '1.0.0', availability: 'profile', installed: true, enabled: true,
      meta: { title: '原生中文插件', description: '原生中文插件描述，不应被改写。' },
    },
    {
      name: 'fixture-zeta', version: '0.9.0', availability: 'profile', installed: true, enabled: false,
      meta: { title: 'Zeta 工具', description: 'Zeta 已安装但当前禁用。' },
    },
    {
      name: 'fixture-official', version: '2.0.0', availability: 'installation', installed: false, enabled: true,
      meta: { title: 'Official Fixture', description: 'Official shipped plugin.' },
    },
    {
      name: 'fixture-optional', version: '2.0.0', availability: 'installation', installed: false, enabled: false,
      meta: { title: 'Optional Package', description: 'Not selected and not installed.' },
    },
  ]
}

export function makeFakeLlm({ fail = null } = {}) {
  const calls = []
  const llm = {
    calls,
    fail,
    emptySummaryNext: 0,
    emptyMarkdownNext: 0,
    approvalRaw: null,
    approvalError: null,
    listProviders() {
      return [{ id: 'deepseek-account', name: 'DeepSeek 官方' }, { id: 'alt-provider', name: '备用模型服务' }]
    },
    listModels(provider) {
      if (provider === 'deepseek-account') return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }, { id: 'deepseek-pro', name: 'DeepSeek Pro' }]
      if (provider === 'alt-provider') return [{ id: 'alt-chat', name: 'Alt Chat' }]
      return []
    },
    async *stream(options) {
      const system = String(options.system || '')
      const user = options.messages?.[0]?.content?.[0]?.text ?? ''
      const call = { provider: options.provider, model: options.model, system, user }
      calls.push(call)
      if (llm.fail) {
        const message = typeof llm.fail === 'function' ? llm.fail(call, calls.length) : llm.fail
        if (message) throw new Error(message)
      }
      if (system.includes('权限审批安全分析助手')) {
        if (llm.approvalError) throw new Error(llm.approvalError)
        const raw = llm.approvalRaw ?? JSON.stringify({
          summary: '删除临时目录中的文件',
          whatItDoes: '执行 rm -rf /tmp/foo，删除 /tmp/foo 目录及其内容。',
          files: ['/tmp/foo'],
          willModify: true,
          willDelete: true,
          modificationSummary: '会删除 /tmp/foo 目录及其中的文件，操作不可逆。',
          privacyRisks: [],
          riskLevel: 'high',
          recommendation: 'reject',
          recommendationReason: '包含递归强制删除，可能造成不可逆数据丢失，建议拒绝。',
          caveats: ['请确认 /tmp/foo 是否确实可以删除。'],
        })
        yield { type: 'text-delta', text: raw }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      // 模拟模型只返回 finish、没有任何文本增量：streamText 将抛“模型返回了空内容”。
      if (system.includes('撰写简明中文简介') && llm.emptySummaryNext > 0) {
        llm.emptySummaryNext -= 1
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (!system.includes('JSON 字符串数组') && llm.emptyMarkdownNext > 0) {
        llm.emptyMarkdownNext -= 1
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (system.includes('JSON 字符串数组')) {
        let items
        try { items = JSON.parse(user) } catch { items = [] }
        const isSummary = system.includes('简介')
        const isTitle = system.includes('每项是一个已安装插件的包名、原名与描述')
        const result = items.map((item) => {
          if (isSummary) return '简介〈' + String(item).split('\n')[0].replace(/^插件：/, '').slice(0, 30) + '〉'
          if (isTitle) {
            const m = String(item).match(/插件原名：([^\n]*)/)
            return '名〈' + (m ? m[1] : String(item).slice(0, 20)) + '〉'
          }
          return '译〈' + item + '〉'
        })
        yield { type: 'text-delta', text: JSON.stringify(result) }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      // 模拟 Markdown 片段翻译：去掉英文，加入明确标记，方便断言译文生效。
      yield { type: 'text-delta', text: '【中文译文】\n' + user.replace(/[A-Za-z]/g, '文') }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return llm
}

export function makeWorld({ bundles = makeBundles(), readmes = {}, llm = makeFakeLlm(), leftover = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duiz-world-'))
  const profileDir = path.join(root, 'profile')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'fixture-beta'), { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'fixture-beta', 'package.json'), JSON.stringify({ name: 'fixture-beta', version: '1.2.0' }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'fixture-beta', 'README.md'), ENGLISH_README)
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'fixture-beta', 'README.zh-CN.md'), CHINESE_README)
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'fixture-zeta'), { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'fixture-zeta', 'package.json'), JSON.stringify({ name: 'fixture-zeta', version: '0.9.0' }))
  fs.writeFileSync(path.join(profileDir, 'node_modules', 'fixture-zeta', 'README.zh.md'), ONLY_CHINESE_SIBLING)

  const docs = {
    'fixture-alpha': { status: 'found', origin: 'readme', path: 'README.md', markdown: ENGLISH_README },
    'fixture-beta': { status: 'found', origin: 'readme', path: 'README.md', markdown: ENGLISH_README },
    'fixture-native': { status: 'found', origin: 'readme', path: 'README.md', markdown: NATIVE_CHINESE_README },
    'fixture-zeta': { status: 'none' },
    'fixture-official': { status: 'found', origin: 'readme', path: 'README.md', markdown: ENGLISH_README },
    'fixture-optional': { status: 'found', origin: 'readme', path: 'README.md', markdown: ENGLISH_README },
    ...readmes,
    ...leftover,
  }
  const detailCalls = []
  const listCalls = []
  const pluginManager = {
    async listBundles(options) {
      listCalls.push(options ?? {})
      if (options?.names) return bundles.filter((b) => options.names.includes(b.name))
      return bundles
    },
    async readBundleDetail(name, language, options) {
      detailCalls.push({ name, language, options })
      const doc = docs[name]
      if (!doc) return { status: 'none' }
      return doc
    },
  }
  const services = {
    llm,
    pluginManager,
    profileContext: { dir: profileDir },
  }
  const ctx = { get(name) { return services[name] }, ...services }
  const store = createStore({ dataDir, logger: silentLogger })
  const translator = createTranslator({ ctx, store, logger: silentLogger, dataDir })
  const world = {
    root, profileDir, dataDir, ctx, store, translator, llm, pluginManager, docs, detailCalls, listCalls, bundles,
    entry(kind, source) { return store.getEntry(cacheKey(kind, source)) },
    titleEntry(name) { const b = bundles.find(x => x.name === name); return b ? store.getEntry(cacheKey('title', titleContextFor(b))) : undefined },
    cleanup() {
      translator.stop()
      try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
    },
  }
  return world
}

export async function withWorld(options, fn) {
  const world = makeWorld(options)
  try { return await fn(world) } finally { world.cleanup() }
}

export function assertUnchanged(actual, original, message) {
  assert.deepEqual(actual, original, message)
}
