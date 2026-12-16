import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, inject as pluginInject } from '../index.js'

const installDir = process.env.DSH_INSTALL_DIR || ''
const cordisEntry = installDir ? path.resolve(installDir, '../cordis/lib/index.js') : ''
const hasCordis = Boolean(cordisEntry) && fs.existsSync(cordisEntry)

test('冷启动 Cordis 集成：依赖未就绪时不执行 apply，webServer 等全部就绪后才挂路由与提示词', { skip: !hasCordis ? '本机未找到 DSH 自带的 @deepseek-ai/cordis' : false }, async () => {
  const { Context, Service } = await import(pathToFileURL(cordisEntry).href)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duiz-cold-'))
  const prevHome = process.env.DSH_HOME
  const prevProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_HOME = dir
  process.env.DSH_PROFILE_DIR = path.join(dir, 'profile')

  const sections = []
  const contexts = []
  const routes = []
  let applyCount = 0

  class LlmService extends Service {
    constructor(ctx) { super(ctx, 'llm') }
    listProviders() { return [{ id: 'deepseek-account', name: 'DeepSeek' }] }
    async listModels() { return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }
    async *stream() { yield { type: 'text-delta', text: '[]' } }
  }
  class PluginManagerService extends Service {
    constructor(ctx) { super(ctx, 'pluginManager') }
    async listBundles() { return [] }
    async readBundleDetail() { return { status: 'none' } }
  }
  class SystemPromptService extends Service {
    constructor(ctx) { super(ctx, 'systemPrompt') }
    section(opts) { sections.push(opts); return () => { const i = sections.indexOf(opts); if (i >= 0) sections.splice(i, 1) } }
    context(opts) { contexts.push(opts); return () => { const i = contexts.indexOf(opts); if (i >= 0) contexts.splice(i, 1) } }
  }
  class WebServerService extends Service {
    constructor(ctx) { super(ctx, 'webServer') }
    register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } }
  }

  function coldPlugin(ctx, config) {
    applyCount += 1
    return apply(ctx, config)
  }
  coldPlugin.inject = pluginInject
  const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
  const root = new Context()
  try {
    // 模拟冷启动：先加载插件，但此时所有 Host 服务尚未就绪。
    await root.plugin(coldPlugin, {})
    await wait()
    assert.equal(applyCount, 0, '服务未就绪时 Cordis 必须挂起插件，不得提前 apply')

    await root.plugin(LlmService)
    await root.plugin(PluginManagerService)
    await root.plugin(SystemPromptService)
    await wait()
    assert.equal(applyCount, 0, 'webServer 未就绪时仍不得 apply')
    assert.equal(routes.length, 0)

    await root.plugin(WebServerService)
    await wait(60)
    assert.equal(applyCount, 1, '全部依赖就绪后恰好 apply 一次')
    assert.equal(routes.length, 1, 'webServer 就绪后必须注册 /api/dsh-ui-zh 路由')
    assert.equal(routes[0].path, '/api/dsh-ui-zh')
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(sections.length, 1, 'systemPrompt 就绪后必须注入中文思考 head')
    assert.equal(contexts.length, 1, 'systemPrompt 就绪后必须注入中文思考 tail')
    assert.match(sections[0].text, /强制语言约束/)
  } finally {
    await root.fiber?.dispose?.()
    await wait(30)
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
