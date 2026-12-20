/** 权限审批弹窗：观察待审批请求、构造分析提示词并校验模型输出。仅内存保存，不写入长期缓存。 */
import { stripCodeFence } from './text.js'

export const APPROVAL_SYSTEM_PROMPT = [
  '你是 DeepSeek Harness 的权限审批安全分析助手。用户即将看到一个权限审批弹窗，需要你把待批准操作翻译成简体中文大白话并评估风险。',
  '只依据提供的工具名、参数、审批原因和弹窗文本分析；不要执行操作，不要编造未提供的信息；不确定时在 caveats 中说明并倾向建议拒绝。',
  '必须只输出一个合法 JSON 对象，不要 Markdown 代码块或额外文字。字段如下：',
  '{"summary":"一句话大白话说明这次操作要做什么","whatItDoes":"2-4句说明操作步骤或命令含义","files":["涉及的文件或目录路径，没有则空数组"],"willModify":true,"willDelete":false,"modificationSummary":"会不会改动或删除的简要说明","privacyRisks":["隐私风险说明，没有则空数组"],"riskLevel":"low|medium|high","recommendation":"allow|reject","recommendationReason":"为什么建议允许或拒绝","caveats":["不确定或需要用户核对的事项，没有则空数组"]}',
  '风险等级：low=只读或低影响；medium=可能修改文件或执行有副作用的命令；high=删除/覆盖/提权/外传敏感数据/不可逆操作。',
  '建议只能是 allow 或 reject；高风险或不确定时建议 reject。',
].join('\n')

function clip(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function extractCommand(args, toolName) {
  if (!args || typeof args !== 'object') return ''
  if (typeof args.command === 'string' && args.command.trim()) return args.command
  if (toolName === 'terminal_send' && typeof args.text === 'string' && args.text.trim()) return args.text
  return ''
}

/** 构造发给模型的用户内容；只包含审批相关信息，不包含会话 ID、用户消息或凭据。 */
export function buildApprovalPrompt(payload = {}) {
  const args = payload.args && typeof payload.args === 'object' ? payload.args : parseArgs(payload.argsRaw)
  const approvalText = clip(
    payload.text || [payload.title, payload.description, payload.command].filter(Boolean).join('\n'),
    4000,
  )
  const user = JSON.stringify({
    toolName: clip(payload.toolName, 120),
    reason: clip(payload.reason, 1200),
    displayReason: payload.displayReason && typeof payload.displayReason === 'object' ? payload.displayReason : null,
    command: clip(payload.command, 4000),
    args: args ?? null,
    argsRaw: clip(payload.argsRaw, 8000),
    approvalText,
  })
  return { system: APPROVAL_SYSTEM_PROMPT, user }
}

function parseObject(raw) {
  const cleaned = stripCodeFence(String(raw ?? '').trim())
  try {
    const parsed = JSON.parse(cleaned)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  throw new Error('模型输出不是合法的 JSON 对象')
}

function stringList(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => clip(item, maxLen))
    .slice(0, maxItems)
}

/** 校验并规范化审批分析 JSON；缺少关键字段时抛错，由界面显示重试而不是伪造结论。 */
export function parseApprovalAnalysis(raw) {
  const parsed = parseObject(raw)
  const summary = clip(parsed.summary, 300)
  if (!summary) throw new Error('模型输出缺少 summary')
  const riskLevel = ['low', 'medium', 'high'].includes(parsed.riskLevel) ? parsed.riskLevel : null
  if (!riskLevel) throw new Error('模型输出的 riskLevel 无效')
  const recommendation = ['allow', 'reject'].includes(parsed.recommendation) ? parsed.recommendation : null
  if (!recommendation) throw new Error('模型输出的 recommendation 无效')
  if (typeof parsed.willModify !== 'boolean') throw new Error('模型输出缺少 willModify')
  if (typeof parsed.willDelete !== 'boolean') throw new Error('模型输出缺少 willDelete')
  const whatItDoes = clip(parsed.whatItDoes, 1200) || summary
  const modificationSummary = clip(parsed.modificationSummary, 500)
    || (parsed.willDelete ? '可能删除内容' : parsed.willModify ? '可能修改内容' : '不会修改或删除内容')
  const recommendationReason = clip(parsed.recommendationReason, 600)
    || (recommendation === 'allow' ? '风险较低，可以考虑允许。' : '存在风险或不确定项，建议拒绝。')
  return {
    summary,
    whatItDoes,
    files: stringList(parsed.files, 20, 300),
    willModify: parsed.willModify,
    willDelete: parsed.willDelete,
    modificationSummary,
    privacyRisks: stringList(parsed.privacyRisks, 10, 300),
    riskLevel,
    recommendation,
    recommendationReason,
    caveats: stringList(parsed.caveats, 10, 300),
  }
}

/**
 * 观察 Host 的 approval 服务请求，记录待审批操作与关联的 tool/call 参数。
 * 不改变审批结果、不自动批准/拒绝；记录只保存在内存中。
 */
export function createApprovalObserver({ logger = console } = {}) {
  const records = new Map()
  const TTL_MS = 10 * 60 * 1000
  const SETTLED_TTL_MS = 2 * 60 * 1000
  const MAX_RECORDS = 30
  let seq = 0

  function prune() {
    const now = Date.now()
    for (const [key, record] of records) {
      const age = now - record.createdAt
      if (age > TTL_MS || (record.settled && now - (record.settledAt ?? record.createdAt) > SETTLED_TTL_MS)) {
        records.delete(key)
      }
    }
    while (records.size > MAX_RECORDS) {
      const oldest = [...records.values()].sort((a, b) => a.createdAt - b.createdAt)[0]
      if (!oldest) break
      records.delete(oldest.key)
    }
  }

  async function loadToolCall(record, req) {
    try {
      const session = req?.agent?.session
      if (!session || typeof session.readEvents !== 'function' || !req?.callId) return
      const events = await session.readEvents()
      let found
      for (const event of Array.isArray(events) ? events : []) {
        if (event?.type === 'tool/call' && event.data?.callId === req.callId) found = event.data
      }
      if (!found) return
      record.toolName = record.toolName || (typeof found.name === 'string' ? found.name : '')
      record.argsRaw = typeof found.arguments === 'string' ? found.arguments : JSON.stringify(found.arguments ?? null)
      record.args = parseArgs(found.arguments)
      record.command = extractCommand(record.args, record.toolName)
    } catch (error) {
      record.argsError = String(error?.message ?? error)
    }
  }

  function observe(req) {
    prune()
    const callId = typeof req?.callId === 'string' ? req.callId : ''
    const key = callId || `req-${++seq}`
    const displayReason = req?.displayReason && typeof req.displayReason === 'object' ? req.displayReason : undefined
    const reason = typeof req?.reason === 'string' ? req.reason : ''
    const record = {
      key,
      callId,
      toolName: typeof req?.toolName === 'string' ? req.toolName : '',
      reason,
      displayReason,
      title: displayReason?.zh ?? displayReason?.en ?? reason,
      args: null,
      argsRaw: '',
      command: '',
      createdAt: Date.now(),
      settled: false,
      settledAt: null,
    }
    record.ready = loadToolCall(record, req)
    records.set(key, record)
    return record
  }

  function wrap(approval) {
    if (!approval || typeof approval.request !== 'function') return () => {}
    if (approval.request.__duizApprovalWrapped) return () => {}
    const hadOwn = Object.prototype.hasOwnProperty.call(approval, 'request')
    const original = approval.request
    const wrapped = async function (req) {
      let record
      try { record = observe(req) } catch (error) { logger?.warn?.(`[dsh-ui-zh] 记录审批请求失败：${error?.message ?? error}`) }
      try {
        return await original.apply(this, arguments)
      } finally {
        if (record) { record.settled = true; record.settledAt = Date.now() }
      }
    }
    wrapped.__duizApprovalWrapped = true
    try { approval.request = wrapped } catch { return () => {} }
    return () => {
      try {
        if (approval.request !== wrapped) return
        if (hadOwn) approval.request = original
        else delete approval.request
      } catch {}
    }
  }

  function match(query = {}) {
    prune()
    if (typeof query.callId === 'string' && query.callId) {
      const direct = records.get(query.callId)
      if (direct) return direct
    }
    const text = normalizeText(query.text || [query.title, query.description, query.command].filter(Boolean).join(' '))
    const candidates = [...records.values()].sort((a, b) => (a.settled ? 1 : 0) - (b.settled ? 1 : 0) || b.createdAt - a.createdAt)
    if (text) {
      for (const record of candidates) {
        const titles = [record.displayReason?.zh, record.displayReason?.en, record.reason].map(normalizeText).filter(Boolean)
        if (titles.some((title) => text.includes(title))) return record
      }
      for (const record of candidates) {
        const command = normalizeText(record.command)
        if (command && text.includes(command)) return record
      }
    }
    const unsettled = candidates.filter((record) => !record.settled)
    if (unsettled.length === 1) return unsettled[0]
    return null
  }

  function list() {
    prune()
    return [...records.values()].map((record) => ({
      key: record.key, callId: record.callId, toolName: record.toolName, title: record.title,
      command: record.command, settled: record.settled, createdAt: record.createdAt,
    }))
  }

  function clear() { records.clear() }

  return { wrap, observe, match, list, prune, clear, _records: records }
}
