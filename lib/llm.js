/** DSH 已接入模型服务枚举与流式调用。不读取、不保存任何凭据，全部复用 DSH 的 llm 服务。 */
import { stripCodeFence } from './text.js'

const ENGINE_TTL_MS = 5000

function withTimeout(promise, ms, fallback) {
  let timer
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms) }),
  ]).finally(() => clearTimeout(timer))
}

/** 列出 DSH 当前可用提供方与模型目录。结果缓存数秒，避免设置面板每次轮询都请求端点。 */
export async function listEngines(ctx) {
  const now = Date.now()
  const cached = ctx.__duizEnginesCache
  if (cached && now - cached.at < ENGINE_TTL_MS) return cached.value
  const llm = ctx.get('llm')
  if (!llm) {
    const value = { providers: [], models: [], defaultEngine: null, error: 'llm 服务不可用' }
    ctx.__duizEnginesCache = { at: now, value }
    return value
  }
  let providers = []
  try { providers = llm.listProviders() ?? [] } catch (error) {
    const value = { providers: [], models: [], defaultEngine: null, error: error?.message ?? String(error) }
    ctx.__duizEnginesCache = { at: now, value }
    return value
  }
  const models = []
  const outProviders = []
  // 并发读取所有已接入提供方的模型目录，避免逐个 3.5s 超时叠加导致目录不完整。
  const catalogues = await Promise.all(providers.map((provider) => withTimeout(
    Promise.resolve().then(() => llm.listModels(provider.id)), 8000, [],
  )))
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index]
    let list = catalogues[index]
    if (!Array.isArray(list)) list = []
    const pModels = list.map(m => ({
      provider: provider.id,
      providerName: provider.name ?? provider.id,
      id: m.id,
      model: m.id,
      name: m.name ?? m.id,
      description: typeof m.description === 'string' ? m.description : undefined,
    })).filter(m => typeof m.id === 'string' && m.id.length > 0)
    models.push(...pModels)
    outProviders.push({ id: provider.id, name: provider.name ?? provider.id, models: pModels })
  }
  // 默认引擎：优先官方 flash 路由；其次默认模型；最后第一个可用模型。
  const flashPreferred = models.find(m => m.provider === 'deepseek-account' && /flash/i.test(m.id))
    ?? models.find(m => /^deepseek/i.test(m.provider) && /flash/i.test(m.id))
    ?? models.find(m => /flash/i.test(m.id))
  let current = null
  try { current = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null } catch { current = null }
  const currentListed = current ? models.find(m => m.provider === current.provider && m.id === current.model) : undefined
  const defaultEngine = flashPreferred ?? currentListed ?? models[0]
    ?? (current ? {
      provider: current.provider, providerName: current.provider, id: current.model, model: current.model,
      name: current.model, description: undefined, fallbackCurrent: true,
    } : null)
  const value = { providers: outProviders, models, defaultEngine, currentSelection: current }
  ctx.__duizEnginesCache = { at: now, value }
  return value
}

export function invalidateEngines(ctx) { ctx.__duizEnginesCache = undefined }

/**
 * 选择生效引擎。显式选择优先；否则使用官方 Flash 默认值。
 * @returns {{provider:string, model:string, name?:string, isDefault:boolean} | null}
 */
export function resolveEngine(engines, settings) {
  if (settings?.engine?.provider && settings?.engine?.model) {
    const models = engines?.models ?? []
    const explicitId = settings.engine.model
    const hit = models.find(m => m.provider === settings.engine.provider && m.id === explicitId)
    if (hit || models.length === 0) {
      return { provider: settings.engine.provider, model: explicitId, name: hit?.name ?? explicitId, isDefault: false }
    }
    // 显式模型已不在目录中时退回默认 Flash。
  }
  const d = engines?.defaultEngine
  if (!d) return null
  return { provider: d.provider, model: d.id ?? d.model, name: d.name, isDefault: true }
}

function collectText(chunks) {
  return chunks.map(c => c.type === 'text-delta' && typeof c.text === 'string' ? c.text : '').join('')
}

/** 运行一次流式调用，返回完整文本；对错误/中止 finish 明确抛错。 */
export async function streamText(ctx, engine, { system, user, maxTokens = 4096, temperature = 0.1, timeoutMs = 180000 }) {
  const llm = ctx.get('llm')
  if (!llm) throw new Error('llm 服务不可用')
  if (!engine?.provider || !engine?.model) throw new Error('未配置可用的翻译模型')
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(new Error('翻译请求超时')), timeoutMs)
  const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }]
  try {
    const chunks = []
    for await (const chunk of llm.stream({
      provider: engine.provider,
      model: engine.model,
      system,
      messages,
      temperature,
      maxTokens,
      signal: abort.signal,
    })) {
      chunks.push(chunk)
      if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          const failure = chunk.reason?.failure
          throw new Error(`${kind === 'aborted' ? '翻译已取消' : '模型调用失败'}${failure?.message ? `：${failure.message}` : ''}`)
        }
      }
    }
    const text = collectText(chunks).trim()
    if (!text) throw new Error('模型返回了空内容')
    return text
  } finally {
    clearTimeout(timer)
  }
}

/** 解析模型返回的 JSON 字符串数组，数量必须与输入对应。 */
export function parseJsonArray(text, expectedLength) {
  const cleaned = stripCodeFence(text)
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('[')
    const end = cleaned.lastIndexOf(']')
    if (start < 0 || end <= start) throw new Error('模型输出不是合法的 JSON 数组')
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  }
  if (!Array.isArray(parsed) || parsed.length !== expectedLength || parsed.some(x => typeof x !== 'string')) {
    throw new Error(`模型输出的 JSON 数组不符合预期（需要 ${expectedLength} 个字符串）`)
  }
  return parsed
}
