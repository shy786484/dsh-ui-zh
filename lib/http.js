/** Host HTTP 路由（同源、需登录），Companion UI 与客户端注入层共用。 */
import { API_PREFIX } from './constants.js'

const MAX_BODY = 2 * 1024 * 1024

function sendJson(res, status, data) {
  if (res.writableEnded) return
  const body = JSON.stringify(data)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) { resolve({}); return }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(Object.assign(new Error('请求体不是合法的 JSON'), { statusCode: 400 })) }
    })
    req.on('error', reject)
  })
}

/**
 * 创建 WebServer route handler。
 * @param {ReturnType<import('./translator.js').createTranslator>} service
 */
export function createHttpHandler(service, { approvalObserver } = {}) {
  return async function handler(req, res, peer) {
    try {
      // 与官方 open-in-app 路由一致的 owner 检查；仅本机登录用户可触发模型调用与读取缓存。
      if (peer !== undefined && peer?.principal !== undefined && peer.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { message: '仅 owner 可使用界面汉化服务' } })
        return
      }
      const url = new URL(String(req.url ?? '/'), 'http://localhost')
      let route = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname
      if (route.length > 1) route = route.replace(/\/+$/, '')
      const method = String(req.method ?? 'GET').toUpperCase()

      if (route === '/state' || route === '/health') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: { message: '仅支持 GET' } })
        return sendJson(res, 200, await service.getState())
      }
      if (route === '/settings') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        const patch = body && typeof body === 'object' && body.patch && typeof body.patch === 'object' ? body.patch : body
        return sendJson(res, 200, await service.saveSettings(patch))
      }
      if (route === '/list-bundles') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        const options = body && typeof body.options === 'object' && body.options !== null ? body.options : undefined
        const wait = body?.wait !== false
        const bundles = await service.listBundles(options, { wait })
        return sendJson(res, 200, { ok: true, bundles })
      }
      if (route === '/read-detail') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        if (typeof body?.name !== 'string' || !body.name) return sendJson(res, 400, { ok: false, error: { message: '缺少插件包名' } })
        const language = typeof body.language === 'string' && body.language ? body.language : 'zh-CN'
        const options = body.options && typeof body.options === 'object' ? body.options : undefined
        try {
          const detail = await service.readDetail(body.name, language, options)
          return sendJson(res, 200, { ok: true, detail })
        } catch (error) {
          return sendJson(res, 200, { ok: false, error: { message: error?.message ?? String(error), code: error?.code } })
        }
      }
      if (route === '/menu') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        const source = body?.source === 'skill' ? 'skill' : 'command'
        const items = Array.isArray(body?.items) ? body.items.slice(0, 300).map(it => ({
          name: typeof it?.name === 'string' ? it.name.slice(0, 500) : '',
          label: typeof it?.label === 'string' ? it.label.slice(0, 500) : undefined,
          description: typeof it?.description === 'string' ? it.description.slice(0, 4000) : undefined,
        })) : []
        return sendJson(res, 200, await service.translateMenu(source, items))
      }
      if (route === '/cache/list') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: { message: '仅支持 GET' } })
        const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
        const kind = url.searchParams.get('kind') ?? ''
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const limit = Number(url.searchParams.get('limit') ?? 12)
        return sendJson(res, 200, await service.cacheList({ query, kind, offset, limit }))
      }
      if (route === '/cache/update') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        return sendJson(res, 200, await service.cacheUpdate(body?.id, body?.translation))
      }
      if (route === '/cache/delete') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        return sendJson(res, 200, await service.cacheDelete(body?.id))
      }
      if (route === '/cache/clear') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        return sendJson(res, 200, await service.cacheClear())
      }
      if (route === '/warm') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        const p = service.warmAll()
        if (body?.wait === true) await p.catch(() => undefined)
        return sendJson(res, 200, { ok: true, state: await service.getState() })
      }
      if (route === '/approval/analyze') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '仅支持 POST' } })
        const body = await readBody(req)
        const query = {
          callId: typeof body?.callId === 'string' && body.callId ? body.callId : undefined,
          text: typeof body?.text === 'string' ? body.text.slice(0, 12000) : '',
          title: typeof body?.title === 'string' ? body.title.slice(0, 2000) : '',
          description: typeof body?.description === 'string' ? body.description.slice(0, 4000) : '',
          command: typeof body?.command === 'string' ? body.command.slice(0, 4000) : '',
        }
        let record = null
        try { record = approvalObserver?.match?.(query) ?? null } catch {}
        if (record?.ready) { try { await record.ready } catch {} }
        const payload = record
          ? {
            toolName: record.toolName,
            callId: record.callId,
            reason: record.reason,
            displayReason: record.displayReason,
            args: record.args,
            argsRaw: record.argsRaw,
            command: record.command || query.command,
            text: query.text,
            title: query.title,
            description: query.description,
          }
          : {
            toolName: typeof body?.toolName === 'string' ? body.toolName.slice(0, 120) : '',
            callId: query.callId,
            reason: typeof body?.reason === 'string' ? body.reason.slice(0, 1200) : '',
            displayReason: body?.displayReason && typeof body.displayReason === 'object' ? body.displayReason : undefined,
            args: body?.args && typeof body.args === 'object' ? body.args : null,
            argsRaw: typeof body?.argsRaw === 'string' ? body.argsRaw.slice(0, 8000) : '',
            command: query.command,
            text: query.text,
            title: query.title,
            description: query.description,
          }
        const result = await service.analyzeApproval(payload)
        return sendJson(res, 200, { ok: true, ...result })
      }
      return sendJson(res, 404, { ok: false, error: { message: `未知接口：${route}` } })
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500
      sendJson(res, status, { ok: false, error: { message: error?.message ?? String(error), code: error?.code } })
    }
  }
}
