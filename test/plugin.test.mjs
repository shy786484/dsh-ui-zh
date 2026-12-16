import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { apply, inject as pluginInject, ZH_THINKING_PROMPT } from '../index.js'

test('冷启动依赖：Host 通过 Cordis inject 等待 webServer/systemPrompt/llm/pluginManager 就绪', () => {
  assert.ok(Array.isArray(pluginInject), 'inject 必须是 Cordis 识别的数组')
  for (const service of ['webServer', 'systemPrompt', 'llm', 'pluginManager']) {
    assert.ok(pluginInject.includes(service), `冷启动必须等待服务：${service}`)
  }
})

function invoke(route, method, pathname, body, peer) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Readable.from(payload)
  req.method = method
  req.url = '/api/dsh-ui-zh' + pathname
  const headers = new Map()
  let text = ''
  const res = {
    writableEnded: false,
    statusCode: 200,
    setHeader(k, v) { headers.set(k, v) },
    end(chunk) { text += chunk ?? ''; this.writableEnded = true },
  }
  return route.handler(req, res, peer).then(() => ({ status: res.statusCode, json: text ? JSON.parse(text) : null }))
}

test('Host 入口：注册路由、注入/撤销中文思考提示、独立开关与卸载清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duiz-plugin-'))
  const oldHome = process.env.DSH_HOME
  const oldProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_HOME = dir
  process.env.DSH_PROFILE_DIR = path.join(dir, 'profile')
  try {
    const sections = []
    const contexts = []
    const routes = []
    const cleanups = []
    const llm = {
      listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
      async *stream() { yield { type: 'text-delta', text: '[]' } },
    }
    const pluginManager = { listBundles: async () => [], readBundleDetail: async () => ({ status: 'none' }) }
    const systemPrompt = {
      section(opts) { sections.push(opts); return () => { const i = sections.indexOf(opts); if (i >= 0) sections.splice(i, 1) } },
      context(opts) { contexts.push(opts); return () => { const i = contexts.indexOf(opts); if (i >= 0) contexts.splice(i, 1) } },
    }
    const webServer = {
      register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } },
    }
    const services = {
      llm, pluginManager, systemPrompt, webServer,
      profileContext: { dir: process.env.DSH_PROFILE_DIR },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    }
    const ctx = {
      get: (name) => services[name],
      effect(fn) { const out = fn(); cleanups.push(out); return out },
      on() { return () => {} },
    }
    apply(ctx, {})
    assert.equal(routes.length, 1)
    assert.equal(routes[0].path, '/api/dsh-ui-zh')
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(routes[0].auth, 'required')
    assert.equal(sections.length, 1)
    assert.equal(contexts.length, 1)
    assert.match(sections[0].text, /强制语言约束/)
    assert.equal(sections[0].text, ZH_THINKING_PROMPT)
    await new Promise((r) => setTimeout(r, 20))

    const state0 = await invoke(routes[0], 'GET', '/state')
    assert.equal(state0.status, 200)
    assert.equal(state0.json.engine.provider, 'deepseek-account')
    assert.equal(state0.json.engine.model, 'deepseek-flash')
    assert.equal(state0.json.engine.isDefault, true)

    const off = await invoke(routes[0], 'POST', '/settings', { patch: { promptZh: { enabled: false } } })
    assert.equal(off.json.ok, true)
    assert.equal(off.json.promptActive, false)
    assert.equal(sections.length, 0)
    assert.equal(contexts.length, 0)

    const onAgain = await invoke(routes[0], 'POST', '/settings', { patch: { promptZh: { enabled: true }, masterEnabled: false } })
    assert.equal(onAgain.json.promptActive, false)
    assert.equal(sections.length, 0)

    const masterOn = await invoke(routes[0], 'POST', '/settings', { patch: { masterEnabled: true } })
    assert.equal(masterOn.json.promptActive, true)
    assert.equal(sections.length, 1)
    assert.equal(contexts.length, 1)

    const forbidden = await invoke(routes[0], 'GET', '/state', undefined, { principal: { kind: 'guest' } })
    assert.equal(forbidden.status, 403)

    const bad = await invoke(routes[0], 'POST', '/settings', { patch: { globalMode: 'klingon' } })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.ok, false)

    for (const out of cleanups) if (typeof out === 'function') out()
    assert.equal(routes.length, 0)
    assert.equal(sections.length, 0)
    assert.equal(contexts.length, 0)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    if (oldProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = oldProfile
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
