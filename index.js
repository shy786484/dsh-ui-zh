/**
 * dsh-ui-zh Host 入口。
 * 扩展点：webServer（/api/dsh-ui-zh/*）、systemPrompt（强制中文思考）、
 * 复用 llm / pluginManager / pluginPackages 服务；不修改任何已安装插件文件或 profile 配置。
 */
import { API_PREFIX, featureEnabled, PLUGIN_VERSION } from './lib/constants.js'
import { createStore, defaultDataDir } from './lib/store.js'
import { createTranslator } from './lib/translator.js'
import { createHttpHandler } from './lib/http.js'
import { invalidateEngines } from './lib/llm.js'
import { createApprovalObserver } from './lib/approval.js'

export const name = 'dsh-ui-zh'

// 冷启动时这些 Host 服务可能晚于本插件加载；声明依赖后 Cordis 会等服务就绪再调用 apply()。
// 缺少这些依赖时直接 apply 会拿不到 webServer/systemPrompt，导致重启后必须手动重载插件才生效。
export const inject = ['webServer', 'systemPrompt', 'llm', 'pluginManager']

const ZH_THINKING_PROMPT = [
  '【强制语言约束】你的全部内部推理（reasoning）、思考过程和最终回复必须全部使用简体中文，无论用户使用何种语言、工具输出或代码注释为何种语言。',
  '阅读英文资料、英文代码或英文报错时，请用简体中文理解、分析并推理；仅在直接引用原文、代码标识符、命令、文件路径或专有名词时保留英文原文。',
  '如果你发现自己开始使用其他语言推理，请立即从当前这一句起切换回简体中文，不要用英文做过渡、总结或分析。',
].join('')

export function apply(ctx, config = {}) {
  const baseLogger = ctx.logger ?? console
  const logger = {
    info: (...args) => (typeof baseLogger.info === 'function' ? baseLogger.info(...args) : console.info(...args)),
    warn: (...args) => (typeof baseLogger.warn === 'function' ? baseLogger.warn(...args) : console.warn(...args)),
    error: (...args) => (typeof baseLogger.error === 'function' ? baseLogger.error(...args) : console.error(...args)),
  }
  const dataDir = typeof config?.dataDir === 'string' && config.dataDir.trim() ? config.dataDir : defaultDataDir()
  const store = createStore({ dataDir, logger })
  const service = createTranslator({ ctx, store, logger, dataDir })
  const approvalObserver = createApprovalObserver({ logger })

  let promptDisposers = []
  let disposed = false

  function disposePrompt() {
    const list = promptDisposers
    promptDisposers = []
    for (const dispose of list.reverse()) {
      try { dispose() } catch (error) { logger.warn(`[dsh-ui-zh] 释放中文思考提示失败: ${error?.message ?? error}`) }
    }
  }

  function syncPrompt(active) {
    if (disposed) return
    if (!active) { disposePrompt(); return }
    if (promptDisposers.length > 0) return
    const sp = ctx.get?.('systemPrompt')
    if (!sp) { logger.warn('[dsh-ui-zh] systemPrompt 服务不可用，中文思考提示未注入'); return }
    const added = []
    try {
      added.push(sp.section({ name: 'dsh-ui-zh.zh-thinking-head', order: -90, text: ZH_THINKING_PROMPT }))
      added.push(sp.context({ name: 'dsh-ui-zh.zh-thinking-tail', order: 140, text: ZH_THINKING_PROMPT }))
      promptDisposers = added
    } catch (error) {
      for (const dispose of added.reverse()) { try { dispose() } catch {} }
      logger.warn(`[dsh-ui-zh] 注入中文思考提示失败: ${error?.message ?? error}`)
    }
  }

  service.setPromptHook((active) => syncPrompt(active))
  syncPrompt(featureEnabled(store.getSettings(), 'promptZh'))

  ctx.effect(() => () => {
    disposed = true
    disposePrompt()
    approvalObserver.clear()
    service.stop()
  }, 'dsh-ui-zh: cleanup')

  // approval 服务是可选的：等待它出现后包装 request 以记录待审批操作与关联工具参数；卸载时恢复原方法。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['approval'], (scope) => {
      const approval = scope.get?.('approval') ?? scope.approval
      const dispose = approvalObserver.wrap(approval)
      scope.effect(() => dispose, 'dsh-ui-zh: approval observer')
    })
  }

  // 引擎目录随 DSH 的模型接入变化刷新。
  const invalidate = () => invalidateEngines(ctx)
  ctx.effect(() => {
    const offs = []
    try { offs.push(ctx.on('llm/adapters-updated', invalidate)) } catch {}
    try { offs.push(ctx.on('llm/models-updated', invalidate)) } catch {}
    return () => { for (const off of offs) { try { if (typeof off === 'function') off() } catch {} } }
  }, 'dsh-ui-zh: llm directory listeners')

  const webServer = ctx.get?.('webServer')
  if (webServer?.register) {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: createHttpHandler(service, { approvalObserver }),
    }), `dsh-ui-zh: ${API_PREFIX}`)
  } else {
    logger.warn('[dsh-ui-zh] webServer 服务不可用：仅能通过 Host API 使用，无法挂载 HTTP 路由与界面')
  }

  // 安装/启用后后台预热已启用项目的缓存；不阻塞 Host 启动。
  service.startInitialWarm()
  logger.info?.(`[dsh-ui-zh] v${PLUGIN_VERSION} 已加载，数据目录: ${dataDir}`)
}

export { ZH_THINKING_PROMPT }
