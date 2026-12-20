import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createApprovalObserver, parseApprovalAnalysis, buildApprovalPrompt } from '../lib/approval.js'
import { createHttpHandler } from '../lib/http.js'
import { defaultSettings, mergeSettings, effectiveSummary, DISPLAY_FEATURES } from '../lib/constants.js'
import { withWorld, silentLogger } from './helpers.mjs'

function invoke(route, method, pathname, body, peer) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Readable.from(payload)
  req.method = method
  req.url = '/api/dsh-ui-zh' + pathname
  let text = ''
  const res = {
    writableEnded: false,
    statusCode: 200,
    setHeader() {},
    end(chunk) { text += chunk ?? ''; this.writableEnded = true },
  }
  return route.handler(req, res, peer).then(() => ({ status: res.statusCode, json: text ? JSON.parse(text) : null }))
}

test('权限审批设置：默认开启、可独立关闭、支持全局与单项显示模式', () => {
  assert.ok(DISPLAY_FEATURES.includes('approvalZh'))
  const defaults = defaultSettings()
  assert.equal(defaults.features.approvalZh.enabled, true)
  assert.equal(defaults.features.approvalZh.mode, 'inherit')
  const off = mergeSettings(defaults, { features: { approvalZh: { enabled: false } } })
  assert.equal(effectiveSummary(off).flags.approvalZh, false)
  const bilingual = mergeSettings(defaults, { globalMode: 'bilingual' })
  assert.equal(effectiveSummary(bilingual).modes.approvalZh, 'bilingual')
  const override = mergeSettings(bilingual, { features: { approvalZh: { mode: 'zh' } } })
  assert.equal(effectiveSummary(override).modes.approvalZh, 'zh')
  const masterOff = mergeSettings(defaults, { masterEnabled: false })
  assert.equal(effectiveSummary(masterOff).flags.approvalZh, false)
})

test('审批分析输出校验：合法 JSON 规范化，非法/缺字段输出抛错而不是伪造结论', () => {
  const raw = '```json\n' + JSON.stringify({
    summary: '读取配置文件', whatItDoes: '读取 /tmp/a.json 的内容。', files: ['/tmp/a.json'],
    willModify: false, willDelete: false, modificationSummary: '只读，不会修改或删除。',
    privacyRisks: ['文件可能包含个人配置。'], riskLevel: 'low', recommendation: 'allow',
    recommendationReason: '只读操作，风险较低。', caveats: [],
  }) + '\n```'
  const parsed = parseApprovalAnalysis(raw)
  assert.equal(parsed.riskLevel, 'low')
  assert.equal(parsed.recommendation, 'allow')
  assert.equal(parsed.willModify, false)
  assert.deepEqual(parsed.files, ['/tmp/a.json'])
  assert.throws(() => parseApprovalAnalysis('not json'), /JSON/)
  assert.throws(() => parseApprovalAnalysis(JSON.stringify({ summary: 'x', riskLevel: 'unknown', recommendation: 'allow', willModify: false, willDelete: false })), /riskLevel/)
  assert.throws(() => parseApprovalAnalysis(JSON.stringify({ summary: 'x', riskLevel: 'low', recommendation: 'maybe', willModify: false, willDelete: false })), /recommendation/)
  assert.throws(() => parseApprovalAnalysis(JSON.stringify({ summary: 'x', riskLevel: 'low', recommendation: 'allow' })), /willModify/)
})

test('审批观察器：包装 approval.request 不改变结果，读取关联 tool/call 参数，匹配弹窗文本，卸载恢复原方法', async () => {
  const observer = createApprovalObserver({ logger: silentLogger })
  const seen = []
  let resolvePending
  const approval = {
    async request(req) {
      seen.push(req)
      if (req.callId === 'call-2') return new Promise((resolve) => { resolvePending = resolve })
      return 'allowed-once'
    },
  }
  const original = approval.request
  const dispose = observer.wrap(approval)
  assert.notEqual(approval.request, original)
  const req = {
    toolName: 'bash', callId: 'call-1', reason: 'escalate sandbox to danger-full-access: need write',
    displayReason: { en: 'Allow this operation with danger-full-access permissions: need write', zh: '允许使用 danger-full-access 权限执行此操作：需要写入' },
    agent: { session: { readEvents: async () => [
      { type: 'tool/call', data: { callId: 'call-1', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/foo', workdir: '/tmp' }) } },
    ] } },
  }
  const result = await approval.request(req)
  assert.equal(result, 'allowed-once')
  assert.equal(seen.length, 1)
  const record = observer._records.get('call-1')
  await record.ready
  assert.equal(record.command, 'rm -rf /tmp/foo')
  assert.equal(record.args.workdir, '/tmp')
  assert.equal(record.settled, true)
  const matched = observer.match({ text: '允许使用 danger-full-access 权限执行此操作：需要写入\nrm -rf /tmp/foo' })
  assert.equal(matched.callId, 'call-1')
  assert.equal(observer.match({ text: '完全无关的文本' }), null, '已结束的旧审批不参与模糊匹配')
  const pendingReq = { toolName: 'fs', callId: 'call-2', reason: 'write file', agent: { session: { readEvents: async () => [] } } }
  const pendingPromise = approval.request(pendingReq)
  const pendingRecord = observer._records.get('call-2')
  await pendingRecord.ready
  assert.equal(observer.match({ text: '完全无关的文本' }), pendingRecord, '只有一个待审批记录时允许回退匹配')
  resolvePending('rejected')
  assert.equal(await pendingPromise, 'rejected')
  dispose()
  assert.equal(approval.request, original, '卸载后恢复原方法')
})

test('审批分析：自动调用所选模型、只发送审批相关信息、仅内存缓存、关闭开关不调用模型', async () => {
  await withWorld({}, async (w) => {
    const payload = {
      toolName: 'bash', callId: 'call-1', reason: 'escalate sandbox to danger-full-access: need write',
      displayReason: { en: 'Allow...', zh: '允许使用 danger-full-access 权限执行此操作：需要写入' },
      args: { command: 'rm -rf /tmp/foo', workdir: '/tmp' }, argsRaw: '{"command":"rm -rf /tmp/foo","workdir":"/tmp"}',
      command: 'rm -rf /tmp/foo', text: '允许使用 danger-full-access 权限执行此操作：需要写入\nrm -rf /tmp/foo',
      sessionId: 'secret-session-id', unrelated: 'do-not-send',
    }
    const first = await w.translator.analyzeApproval(payload)
    assert.equal(first.enabled, true)
    assert.equal(first.mode, 'zh')
    assert.equal(first.analysis.riskLevel, 'high')
    assert.equal(first.analysis.recommendation, 'reject')
    assert.equal(first.analysis.willDelete, true)
    assert.equal(w.llm.calls.length, 1)
    assert.match(w.llm.calls[0].system, /权限审批安全分析助手/)
    const sent = JSON.parse(w.llm.calls[0].user)
    assert.equal(sent.toolName, 'bash')
    assert.equal(sent.args.command, 'rm -rf /tmp/foo')
    assert.equal(sent.command, 'rm -rf /tmp/foo')
    assert.ok(!JSON.stringify(sent).includes('secret-session-id'))
    assert.ok(!JSON.stringify(sent).includes('do-not-send'))
    assert.equal(w.store.listEntries().length, 0, '审批分析不写入长期 cache.json')
    const second = await w.translator.analyzeApproval(payload)
    assert.equal(second.cached, true)
    assert.equal(w.llm.calls.length, 1, '同一审批请求命中内存缓存，不重复调用模型')
    w.store.saveSettings({ features: { approvalZh: { enabled: false } } })
    const disabled = await w.translator.analyzeApproval({ ...payload, callId: 'call-2' })
    assert.equal(disabled.enabled, false)
    assert.equal(w.llm.calls.length, 1, '关闭开关后不调用模型')
    w.store.saveSettings({ features: { approvalZh: { enabled: true, mode: 'bilingual' } } })
    const bilingual = await w.translator.analyzeApproval({ ...payload, callId: 'call-3' })
    assert.equal(bilingual.mode, 'bilingual')
    w.llm.approvalRaw = 'not json'
    await assert.rejects(() => w.translator.analyzeApproval({ ...payload, callId: 'call-4' }), /JSON/)
    w.llm.approvalRaw = null
    w.llm.approvalError = '模型返回了空内容'
    await assert.rejects(() => w.translator.analyzeApproval({ ...payload, callId: 'call-5' }), /模型调用失败/)
  })
})

test('审批分析 HTTP 路由：结合观察器补全工具参数，关闭开关返回 enabled:false，owner 校验', async () => {
  await withWorld({}, async (w) => {
    const observer = createApprovalObserver({ logger: silentLogger })
    const approval = { async request() { return 'rejected' } }
    const dispose = observer.wrap(approval)
    const req = {
      toolName: 'bash', callId: 'call-http', reason: 'escalate sandbox to danger-full-access: need write',
      displayReason: { zh: '允许使用 danger-full-access 权限执行此操作：需要写入' },
      agent: { session: { readEvents: async () => [{ type: 'tool/call', data: { callId: 'call-http', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/foo' }) } }] } },
    }
    await approval.request(req)
    const route = { handler: createHttpHandler(w.translator, { approvalObserver: observer }) }
    const res = await invoke(route, 'POST', '/approval/analyze', { text: '允许使用 danger-full-access 权限执行此操作：需要写入\nrm -rf /tmp/foo' })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.enabled, true)
    assert.equal(res.json.analysis.riskLevel, 'high')
    const sent = JSON.parse(w.llm.calls[0].user)
    assert.equal(sent.args.command, 'rm -rf /tmp/foo', 'HTTP 路由通过观察器补全了 tool/call 参数')
    w.store.saveSettings({ features: { approvalZh: { enabled: false } } })
    const off = await invoke(route, 'POST', '/approval/analyze', { text: '任意审批文本' })
    assert.equal(off.status, 200)
    assert.equal(off.json.enabled, false)
    const forbidden = await invoke(route, 'POST', '/approval/analyze', { text: 'x' }, { principal: { kind: 'guest' } })
    assert.equal(forbidden.status, 403)
    dispose()
  })
})
