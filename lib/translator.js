/**
 * 汉化核心服务：与 Cordis 解耦，便于单测与替换模型。
 * 职责：readme 三态处理、插件元数据/摘要本地化、斜杠菜单翻译、缓存与微调、预热与状态。
 */
import { KIND_LABELS, PLUGIN_VERSION, featureEnabled, resolveMode, effectiveSummary } from './constants.js'
import { cacheKey as makeCacheKey, isChinese, isChineseForUi, needsTranslation, splitMarkdown, preview } from './text.js'
import { listEngines, resolveEngine, streamText, parseJsonArray } from './llm.js'
import { findChineseReadme, excerpt } from './resolver.js'
import { buildApprovalPrompt, parseApprovalAnalysis } from './approval.js'

const SYSTEM_TRANSLATE = [
  '你是 DeepSeek Harness 的专业软件界面本地化译者。',
  '输入是一个 JSON 字符串数组，每个字符串是一条待翻译文本。',
  '请将每一项翻译为自然、准确、简洁的简体中文，符合桌面软件界面与开发者工具用语。',
  '规则：保留产品名、品牌名、代码标识符（含反引号内容）、文件路径、CLI 命令、URL、占位符（如 {name}、%s、{{x}}）与 Markdown 格式；',
  '不要添加原文没有的解释、引号或括号；插件名称译为简洁中文名；指令名称只表达动作语义，不要添加前导斜杠；技能名称译为简洁中文展示名并保留专有名词；',
  '已是中文的项原样返回。只输出一个合法 JSON 字符串数组，不要 Markdown 代码块、不要额外说明，数组长度与顺序必须与输入完全一致。',
].join('')

const SYSTEM_SUMMARY = [
  '你为 DeepSeek Harness 的已安装插件撰写简明中文简介。',
  '输入是 JSON 字符串数组；每项是一段插件信息（插件名与原始描述，可能包含 README 摘录）。',
  '请为每一项生成一条不超过 60 个汉字的中文简介：说明这个插件能帮用户做什么、用在哪里。',
  '要求：只依据输入信息，不编造功能；具体、直白、不堆砌营销词；使用简体中文；不要以 Markdown 或引号包裹。',
  '只输出一个合法 JSON 字符串数组，不要 Markdown 代码块或额外说明；数组长度与顺序必须与输入完全一致。',
].join('')

const SYSTEM_MARKDOWN = [
  '你是专业技术文档译者。请把用户提供的 Markdown 文档片段完整翻译为简体中文。',
  '严格保留 Markdown 结构：标题层级、列表、表格、引用、链接与图片语法及其 URL/路径、HTML 标签、代码围栏与代码内容、行内代码、命令、变量名、占位符。',
  '只翻译自然语言；不增删内容，不总结，不解释，不在译文外加代码围栏。代码本身与纯符号保持原样。',
  '直接输出译文 Markdown，不要任何前言或后记。',
].join('')

const SYSTEM_TITLE = [
  '你是 DeepSeek Harness 的专业软件本地化译者。',
  '输入是 JSON 字符串数组，每项是一个已安装插件的包名、原名与描述。',
  '请为每个插件生成简洁、自然、用户可读的简体中文展示名（通常 2–10 个汉字，品牌专有名词可保留）。',
  '如果原名是 Better Sidebar 之类的英文名，直接翻译；如果原名是 dsh-pet、dsh-commandcode、@scope/dsh-android 等包标识符，不要照抄标识符，要结合描述概括其用途起一个中文名。',
  '不要添加引号、括号、斜杠、版本号或解释；不要编造描述中不存在的功能。只输出合法 JSON 字符串数组，长度和顺序与输入完全一致。',
].join('')

class SplitRetryableError extends Error {}

/** 从 listBundles 的 meta 字段中提取已有中文与英文源文本。 */
export function inspectLocalized(value) {
  if (typeof value === 'string') {
    if (!value.trim()) return { absent: true }
    const chinese = isChinese(value)
    return { alreadyZh: chinese, zhExisting: chinese ? value : undefined, enSource: chinese ? undefined : value, raw: value, isObject: false }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    let zhExisting
    let enSource
    for (const [key, val] of Object.entries(value)) {
      if (typeof val !== 'string' || !val.trim()) continue
      if (/^zh(?:[-_]|$)/i.test(key) && !zhExisting) zhExisting = val
      if (/^en(?:[-_]|$)/i.test(key) && !enSource) enSource = val
    }
    if (!enSource) {
      for (const [key, val] of Object.entries(value)) {
        if (typeof val === 'string' && val.trim() && !/^zh(?:[-_]|$)/i.test(key)) { enSource = val; break }
      }
    }
    if (!enSource && zhExisting) enSource = zhExisting
    // 有些插件在 zh 字段里放的是未翻译的英文（例如 "Better Sidebar"）。只有真正含中文才算已有中文。
    const alreadyZh = isChineseForUi(zhExisting ?? '')
    return {
      alreadyZh,
      zhExisting,
      enSource: alreadyZh ? enSource : (enSource ?? zhExisting),
      raw: zhExisting ?? enSource,
      isObject: true,
    }
  }
  return { absent: true }
}

/** 是否为“已安装插件”：profile 已安装，或随 DSH 提供且已启用。未安装的目录条目不在范围。 */
export function isInstalledBundle(bundle) {
  if (!bundle || bundle.availability === 'missing') return false
  if (bundle.installed === true) return true
  if (bundle.availability === 'installation' && bundle.enabled === true) return true
  return false
}

/** 自动生成描述的输入上下文：只依赖插件原始 title/description，保证独立于其他开关。 */
export function summaryContextFor(bundle) {
  const meta = bundle?.meta && typeof bundle.meta === 'object' ? bundle.meta : undefined
  const t = inspectLocalized(meta?.title)
  const d = inspectLocalized(meta?.description ?? (typeof bundle?.description === 'string' ? bundle.description : undefined))
  const title = t.zhExisting ?? t.enSource ?? bundle?.name ?? ''
  const desc = d.enSource ?? d.zhExisting ?? '（原始描述为空）'
  const short = desc.length > 600 ? `${desc.slice(0, 600)}…` : desc
  return `插件：${title}\n描述：${short}`
}

/** 生成插件中文名称的输入上下文：包名 + 原名 + 原始描述；让模型能意译 slug 或无标题插件。 */
export function titleContextFor(bundle) {
  const meta = bundle?.meta && typeof bundle.meta === 'object' ? bundle.meta : undefined
  const t = inspectLocalized(meta?.title)
  const d = inspectLocalized(meta?.description ?? (typeof bundle?.description === 'string' ? bundle.description : undefined))
  const originalTitle = t.enSource ?? t.zhExisting ?? bundle?.name ?? ''
  const desc = d.enSource ?? d.zhExisting ?? ''
  const short = desc.length > 260 ? `${desc.slice(0, 260)}…` : desc
  return `插件包名：${bundle?.name ?? ''}\n插件原名：${originalTitle}\n插件描述：${short || '（无描述）'}`
}

function splitBatch(texts, maxItems = 8, maxChars = 3200) {
  const batches = []
  let batch = []
  let chars = 0
  for (const text of texts) {
    if (batch.length > 0 && (batch.length >= maxItems || chars + text.length > maxChars)) {
      batches.push(batch)
      batch = []
      chars = 0
    }
    batch.push(text)
    chars += text.length + 4
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

export function createTranslator({ ctx, store, logger = console, dataDir, fetchEngines = listEngines, stream = streamText }) {
  const errors = []
  const approvalCache = new Map()
  const approvalInflight = new Map()
  const APPROVAL_CACHE_TTL_MS = 10 * 60 * 1000
  const APPROVAL_CACHE_MAX = 30
  const serial = { tail: Promise.resolve() }
  let warmPromise = null
  let warmDirty = false
  let stopped = false
  let promptActive = false
  let onPromptChange = null
  const bootId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const progress = {
    running: false, total: 0, done: 0, failed: 0,
    errors: [], lastError: null, startedAt: null, finishedAt: null,
  }

  function serialRun(fn) {
    const result = serial.tail.then(fn, fn)
    serial.tail = result.then(() => undefined, () => undefined)
    return result
  }

  const WARM_KINDS = new Set(['title', 'description', 'summary'])

  function hasUsableEntry(id) {
    const entry = store.getEntry(id)
    return Boolean(entry && typeof entry.translation === 'string' && entry.translation.length > 0 && entry.status !== 'error')
  }

  function removeErrorById(id) {
    let changed = false
    for (let i = errors.length - 1; i >= 0; i--) {
      if (errors[i].id === id) { errors.splice(i, 1); changed = true }
    }
    for (let i = progress.errors.length - 1; i >= 0; i--) {
      if (progress.errors[i].id === id) { progress.errors.splice(i, 1); changed = true }
    }
    if (changed) progress.lastError = errors.length ? errors[errors.length - 1] : null
    return changed
  }

  /** 新一轮预热只清理预热类旧错误；readme / 菜单等其它类的未解决错误保留。 */
  function clearWarmErrors() {
    for (const item of [...errors]) {
      if (WARM_KINDS.has(item.kind)) removeErrorById(item.id)
    }
  }

  /** 真实缓存为准：已有可用译文的条目不再算失败。 */
  function reconcileErrors() {
    for (const item of [...errors]) {
      if (item.id && hasUsableEntry(item.id)) removeErrorById(item.id)
    }
    progress.errors = errors.filter(e => WARM_KINDS.has(e.kind)).slice(-12)
    if (!errors.length) progress.lastError = null
    else if (!errors.some(e => e.id === progress.lastError?.id)) progress.lastError = errors[errors.length - 1]
    return errors
  }

  function recordError(kind, source, message) {
    const id = makeCacheKey(kind, source)
    if (hasUsableEntry(id)) { removeErrorById(id); return null }
    const item = { id, at: new Date().toISOString(), kind, label: KIND_LABELS[kind] ?? kind, sourcePreview: preview(source, 90), message: String(message ?? '未知错误') }
    const existing = errors.findIndex(e => e.id === id)
    if (existing >= 0) errors.splice(existing, 1)
    errors.push(item)
    if (errors.length > 30) errors.splice(0, errors.length - 30)
    progress.lastError = item
    const mirrored = progress.errors.findIndex(e => e.id === id)
    if (mirrored >= 0) progress.errors.splice(mirrored, 1)
    if (WARM_KINDS.has(kind)) progress.errors.push(item)
    if (progress.errors.length > 12) progress.errors.splice(0, progress.errors.length - 12)
    return item
  }

  function getEngineInfo() {
    return fetchEngines(ctx).then((engines) => {
      const settings = store.getSettings()
      const engine = resolveEngineLocal(engines, settings)
      return { engines, engine }
    })
  }

  // 显式选择的引擎若仍在目录中则使用，否则退回默认 Flash；目录为空时仍允许显式调用。
  function resolveEngineLocal(engines, settings) {
    const explicit = settings?.engine
    if (explicit?.provider && explicit?.model) {
      const models = engines?.models ?? []
      if (models.length === 0 || models.some(m => m.provider === explicit.provider && m.id === explicit.model)) {
        return { provider: explicit.provider, model: explicit.model, isDefault: false }
      }
    }
    const chosen = resolveEngine(engines, { ...settings, engine: null })
    if (!chosen) return null
    const meta = engines?.models?.find(m => m.provider === chosen.provider && m.id === chosen.model)
    return { ...chosen, name: meta?.name ?? chosen.name }
  }

  function cachedTranslation(kind, source) {
    const entry = store.getEntry(makeCacheKey(kind, source))
    return entry && typeof entry.translation === 'string' && entry.translation.length > 0 && entry.status !== 'error'
      ? entry.translation : undefined
  }

  function cacheEntry(kind, source) { return store.getEntry(makeCacheKey(kind, source)) }

  function isTranslatable(kind, text) {
    // summary / title 的输入是结构化上下文（含中文标签），不是待检测语言的原始文本。
    if (kind === 'summary' || kind === 'title') return typeof text === 'string' && text.trim().length > 0
    if (kind === 'command' || kind === 'command-description' || kind === 'skill-name' || kind === 'skill-description' || kind === 'description') {
      return typeof text === 'string' && /[A-Za-z]/.test(text) && !isChineseForUi(text)
    }
    return needsTranslation(text)
  }

  async function translateBatchWithModel(kind, texts) {
    const { engine } = await getEngineInfo()
    if (!engine?.provider || !engine?.model) throw new Error('未找到可用的翻译模型，请先在 DSH 中接入模型服务')
    const system = kind === 'summary' ? SYSTEM_SUMMARY : kind === 'title' ? SYSTEM_TITLE : SYSTEM_TRANSLATE
    let raw
    try {
      raw = await stream(ctx, engine, { system, user: JSON.stringify(texts), maxTokens: kind === 'summary' ? 2048 : 4096, temperature: 0.1 })
    } catch (error) {
      throw new Error(`模型调用失败：${error?.message ?? error}`)
    }
    try {
      const parsed = parseJsonArray(raw, texts.length)
      return { parsed, engine }
    } catch (error) {
      throw new SplitRetryableError(error?.message ?? '无法解析模型输出')
    }
  }

  /** 在同一个串行槽内翻译并保存；遇到 JSON 解析失败时对半拆分重试，模型/网络错误不盲目重试。 */
  async function translateChunkSafe(kind, chunk) {
    let missing = chunk.filter(t => !cachedTranslation(kind, t))
    missing = [...new Set(missing)]
    if (missing.length === 0) return
    try {
      const { parsed, engine } = await translateBatchWithModel(kind, missing)
      for (let i = 0; i < missing.length; i++) {
        const source = missing[i]
        const translation = String(parsed[i] ?? '').trim()
        if (!translation) {
          recordError(kind, source, '模型返回了空译文')
          continue
        }
        // 翻译过程中被手动微调的条目不得被覆盖。
        const existing = cacheEntry(kind, source)
        if (existing?.manual) continue
        store.putEntry({ id: makeCacheKey(kind, source), kind, source, translation, engine: { provider: engine.provider, model: engine.model } })
        removeErrorById(makeCacheKey(kind, source))
      }
    } catch (error) {
      if (error instanceof SplitRetryableError && missing.length > 1) {
        const mid = Math.ceil(missing.length / 2)
        await translateChunkSafe(kind, missing.slice(0, mid))
        await translateChunkSafe(kind, missing.slice(mid))
      } else {
        for (const source of missing) {
          if (cachedTranslation(kind, source)) continue
          recordError(kind, source, error?.message ?? error)
        }
      }
    }
  }

  /** 翻译一组文本（批量 + 持久化缓存），返回 Map<原文, 译文>；仅包含有译文的项。 */
  async function ensureTexts(kind, texts) {
    const unique = [...new Set((texts ?? []).filter(t => typeof t === 'string' && isTranslatable(kind, t)))]
    const result = new Map()
    if (unique.length === 0) return result
    for (const text of unique) {
      const hit = cachedTranslation(kind, text)
      if (hit !== undefined) result.set(text, hit)
    }
    const pending = unique.filter(text => !result.has(text))
    const batchSize = kind === 'summary' ? 6 : (kind === 'command' || kind === 'skill-name') ? 16 : (kind === 'command-description' || kind === 'skill-description') ? 10 : 8
    const batches = splitBatch(pending, batchSize)
    for (const batch of batches) {
      if (stopped) break
      await serialRun(async () => {
        try { await translateChunkSafe(kind, batch) } catch (error) {
          for (const source of batch) {
            if (!cachedTranslation(kind, source)) recordError(kind, source, error?.message ?? error)
          }
        }
      })
    }
    for (const text of pending) {
      const hit = cachedTranslation(kind, text)
      if (hit !== undefined) result.set(text, hit)
    }
    return result
  }

  async function translateMarkdownChunk(chunk) {
    if (!chunk || !/[A-Za-z]/.test(chunk)) return chunk
    const hit = cachedTranslation('readme', chunk)
    if (hit !== undefined) return hit
    return serialRun(async () => {
      const again = cachedTranslation('readme', chunk)
      if (again !== undefined) return again
      try {
        const { engine } = await getEngineInfo()
        if (!engine?.provider || !engine?.model) throw new Error('未找到可用的翻译模型，请先在 DSH 中接入模型服务')
        const raw = await stream(ctx, engine, {
          system: SYSTEM_MARKDOWN,
          user: chunk,
          maxTokens: Math.min(8192, Math.max(1024, Math.ceil(chunk.length * 1.6))),
          temperature: 0.1,
        })
        const translation = raw.trim()
        if (!translation) throw new Error('模型返回了空译文')
        const existing = cacheEntry('readme', chunk)
        if (!existing?.manual) {
          store.putEntry({ id: makeCacheKey('readme', chunk), kind: 'readme', source: chunk, translation, engine: { provider: engine.provider, model: engine.model } })
        }
        removeErrorById(makeCacheKey('readme', chunk))
        return cachedTranslation('readme', chunk) ?? translation
      } catch (error) {
        recordError('readme', chunk, error?.message ?? error)
        throw error
      }
    })
  }

  /** 翻译整篇仅英文 README；按块持久化缓存，手动微调按块生效。 */
  async function translateReadme(markdown) {
    const chunks = splitMarkdown(markdown)
    if (chunks.length === 0) return ''
    const out = []
    for (const chunk of chunks) {
      if (!/[A-Za-z]/.test(chunk)) { out.push(chunk); continue }
      out.push((await translateMarkdownChunk(chunk)).trim())
    }
    const translated = out.join('\n\n')
    return markdown.endsWith('\n') ? `${translated}\n` : translated
  }

  /** 包装一层：即使翻译未全部成功，也返回已有译文并在错误列表记录。 */
  async function translateReadmeForRequest(markdown) {
    // 与原实现一致：任何块失败都会抛出并让调用方回退原文，避免展示半中半英的错乱内容。
    return translateReadme(markdown)
  }

  function listBundlesFromCtx(options) {
    const pm = ctx.get('pluginManager')
    if (!pm) throw new Error('pluginManager 服务不可用')
    return pm.listBundles(options)
  }

  function computeAllPlanned(bundles) {
    const s = store.getSettings()
    const nameOn = featureEnabled(s, 'nameZh')
    const descOn = featureEnabled(s, 'autoDesc')
    const titleTexts = []
    const descTexts = []
    const summaryTexts = []
    for (const b of bundles) {
      if (!isInstalledBundle(b)) continue
      const meta = b.meta && typeof b.meta === 'object' ? b.meta : undefined
      const t = inspectLocalized(meta?.title)
      // 标题用“包名 + 原名 + 描述”作为上下文，模型可意译技术包名或无标题插件。
      if (nameOn && !t.alreadyZh) titleTexts.push(titleContextFor(b))
      const rawDesc = meta?.description ?? (typeof b.description === 'string' ? b.description : undefined)
      const d = inspectLocalized(rawDesc)
      const descSource = d.alreadyZh ? undefined : d.enSource
      if (nameOn && descSource && needsTranslation(descSource)) descTexts.push(descSource)
      if (descOn) summaryTexts.push(summaryContextFor(b))
    }
    return { titleTexts: [...new Set(titleTexts)], descTexts: [...new Set(descTexts)], summaryTexts: [...new Set(summaryTexts)] }
  }

  async function localizeBundles(bundles, settings = store.getSettings()) {
    const nameOn = featureEnabled(settings, 'nameZh')
    const descOn = featureEnabled(settings, 'autoDesc')
    if (!nameOn && !descOn) return bundles
    const nameMode = resolveMode(settings, 'nameZh')
    const descMode = resolveMode(settings, 'autoDesc')
    return bundles.map((b) => {
      if (!isInstalledBundle(b)) return b
      const originalMeta = b.meta && typeof b.meta === 'object' ? b.meta : undefined
      const nextMeta = originalMeta ? { ...originalMeta } : {}
      let changed = false

      // ---- 名称（插件名称汉化）----
      const rawTitle = originalMeta?.title
      const t = inspectLocalized(rawTitle)
      if (nameOn) {
        const originalTitle = t.absent ? b.name : (t.zhExisting ?? t.enSource ?? b.name)
        if (t.alreadyZh) {
          if (nameMode === 'bilingual' && t.enSource && t.enSource !== t.zhExisting && needsTranslation(t.enSource)) {
            nextMeta.title = `${t.zhExisting}（${t.enSource}）`
            changed = true
          }
          // “仅显示汉化”时保留原对象即可让中文界面使用已有中文，不额外改写。
        } else {
          const tr = cachedTranslation('title', titleContextFor(b))
          if (tr) {
            nextMeta.title = nameMode === 'bilingual' ? `${tr}（${originalTitle}）` : tr
            changed = true
          }
        }
      }

      // ---- 描述：先应用名称汉化对原始描述的翻译，再叠加自动生成描述 ----
      const rawDesc = originalMeta?.description ?? (typeof b.description === 'string' ? b.description : undefined)
      const d = inspectLocalized(rawDesc)
      let baseDesc
      if (!d.absent) baseDesc = d.alreadyZh ? d.zhExisting : d.enSource
      if (nameOn && !d.absent) {
        if (d.alreadyZh) {
          if (nameMode === 'bilingual' && d.enSource && d.enSource !== d.zhExisting && needsTranslation(d.enSource)) {
            nextMeta.description = `${d.zhExisting} · 原文：${d.enSource}`
            baseDesc = nextMeta.description
            changed = true
          }
        } else if (d.enSource && needsTranslation(d.enSource)) {
          const tr = cachedTranslation('description', d.enSource)
          if (tr) {
            nextMeta.description = nameMode === 'bilingual' ? `${tr} · 原文：${d.enSource}` : tr
            baseDesc = nextMeta.description
            changed = true
          }
        }
      }
      if (descOn) {
        const summary = cachedTranslation('summary', summaryContextFor(b))
        if (summary) {
          if (descMode === 'zh') {
            nextMeta.description = `AI 简介：${summary}`
          } else {
            const base = baseDesc ?? (typeof nextMeta.description === 'string' ? nextMeta.description : undefined)
            nextMeta.description = base ? `${base} · AI 简介：${summary}` : `AI 简介：${summary}`
          }
          changed = true
        }
      }
      if (!changed) return b
      return { ...b, meta: nextMeta }
    })
  }

  /** 读取并处理 README：中文原文不动；存在中文版重定向；仅英文则翻译。 */
  async function readDetail(name, language, options) {
    const pm = ctx.get('pluginManager')
    if (!pm) throw new Error('pluginManager 服务不可用')
    const original = await pm.readBundleDetail(name, language, options)
    const settings = store.getSettings()
    if (!featureEnabled(settings, 'readmeZh')) return original
    let bundle
    try {
      const listed = await pm.listBundles({ names: [name] })
      bundle = listed?.find?.(b => b.name === name)
    } catch { bundle = undefined }
    if (bundle && !isInstalledBundle(bundle)) return original
    const mode = resolveMode(settings, 'readmeZh')

    // 1) 主 README（或 locale 指定文档）本身已是中文：不翻译。
    if (original?.status === 'found' && isChinese(original.markdown)) return original

    // 2) 仓库里有 README.zh-CN.md 之类的中文文档：重定向（返回其路径与内容）。
    const zh = findChineseReadme(ctx, name)
    if (zh) {
      return { status: 'found', origin: 'readme', path: zh.path, markdown: zh.markdown }
    }

    // 没有任何文档：保持 none。
    if (!original || original.status !== 'found') return original

    // 3) 仅有英文：翻译。失败则回退原文，不展示半成品。
    try {
      const translated = await translateReadmeForRequest(original.markdown)
      if (!translated) return original
      const markdown = mode === 'bilingual'
        ? `${translated.trimEnd()}\n\n---\n\n**English original（英文原文）**\n\n${original.markdown}`
        : translated
      return { ...original, markdown }
    } catch (error) {
      logger?.warn?.(`[dsh-ui-zh] README 翻译失败 ${name}: ${error?.message ?? error}`)
      return original
    }
  }

  /** 斜杠菜单（官方指令与技能）：返回原文与各字段的中文翻译原料，由客户端按模式拼装。 */
  async function translateMenu(source, items) {
    const settings = store.getSettings()
    const enabled = featureEnabled(settings, 'commandSkillZh')
    const empty = { ok: true, enabled, mode: resolveMode(settings, 'commandSkillZh'), items: [] }
    if (!enabled || !Array.isArray(items)) return empty
    const kindName = source === 'skill' ? 'skill-name' : 'command'
    const kindDesc = source === 'skill' ? 'skill-description' : 'command-description'
    const nameTexts = []
    const descTexts = []
    const rows = items.map((item, index) => {
      const name = typeof item?.name === 'string' ? item.name : ''
      const label = typeof item?.label === 'string' && item.label ? item.label : undefined
      const description = typeof item?.description === 'string' && item.description.trim() ? item.description : undefined
      const sourceName = label ?? name
      const nameNativeChinese = isChineseForUi(sourceName)
      const descNativeChinese = description ? isChineseForUi(description) : false
      if (!nameNativeChinese && /[A-Za-z]/.test(sourceName)) nameTexts.push(sourceName)
      if (description && !descNativeChinese && /[A-Za-z]/.test(description)) descTexts.push(description)
      return { index, name, sourceName, nameNativeChinese, description, descNativeChinese }
    })
    const [nameMap, descMap] = await Promise.all([
      ensureTexts(kindName, nameTexts),
      ensureTexts(kindDesc, descTexts),
    ])
    return {
      ok: true,
      enabled: true,
      mode: resolveMode(settings, 'commandSkillZh'),
      items: rows.map(r => ({
        name: r.name,
        hasName: Boolean(r.sourceName),
        nameNativeChinese: r.nameNativeChinese,
        zhName: r.nameNativeChinese ? r.sourceName : (nameMap.get(r.sourceName) ?? null),
        description: r.description,
        hasDescription: Boolean(r.description),
        descNativeChinese: r.descNativeChinese,
        zhDescription: r.description ? (r.descNativeChinese ? r.description : (descMap.get(r.description) ?? null)) : null,
      })),
    }
  }

  /** 单一汇总入口：list-bundles 请求等待预热完成后返回；可配置 url 选项控制等待。 */
  async function listBundles(options, { wait = true, timeoutMs = 120000 } = {}) {
    const bundles = await listBundlesFromCtx(options)
    const s = store.getSettings()
    if (!featureEnabled(s, 'nameZh') && !featureEnabled(s, 'autoDesc')) return bundles
    if (wait) await awaitWarm(timeoutMs)
    else void startWarm()
    return localizeBundles(bundles, store.getSettings())
  }

  async function runWarmOnce() {
    progress.running = true
    progress.startedAt = new Date().toISOString()
    progress.finishedAt = null
    progress.errors = []
    progress.lastError = null
    clearWarmErrors()
    try {
      let bundles = []
      try { bundles = await listBundlesFromCtx() } catch (error) {
        recordError('title', 'listBundles', error?.message ?? error)
        progress.total = 0; progress.done = 0; progress.failed = 0
        return
      }
      const s0 = store.getSettings()
      const planned = computeAllPlanned(bundles)
      const plannedList = [
        ...(featureEnabled(s0, 'nameZh') ? planned.titleTexts.map(t => ({ kind: 'title', text: t })) : []),
        ...(featureEnabled(s0, 'nameZh') ? planned.descTexts.map(t => ({ kind: 'description', text: t })) : []),
        ...(featureEnabled(s0, 'autoDesc') ? planned.summaryTexts.map(t => ({ kind: 'summary', text: t })) : []),
      ]
      const refreshCounts = () => {
        progress.total = plannedList.length
        progress.done = plannedList.filter(p => cachedTranslation(p.kind, p.text) !== undefined).length
      }
      refreshCounts()
      if (plannedList.length === 0) return

      let s = store.getSettings()
      if (featureEnabled(s, 'nameZh')) {
        await ensureTexts('title', planned.titleTexts); refreshCounts()
        if (!stopped && featureEnabled(store.getSettings(), 'nameZh')) await ensureTexts('description', planned.descTexts); refreshCounts()
      }
      s = store.getSettings()
      if (!stopped && featureEnabled(s, 'autoDesc')) {
        await ensureTexts('summary', planned.summaryTexts); refreshCounts()
      }
    } finally {
      refreshProgressFailures()
      progress.running = false
      progress.finishedAt = new Date().toISOString()
    }
  }

  function refreshProgressFailures() {
    reconcileErrors()
    const s = store.getSettings()
    if (!featureEnabled(s, 'nameZh') && !featureEnabled(s, 'autoDesc')) { progress.failed = 0; return }
    progress.failed = errors.filter(e => WARM_KINDS.has(e.kind)).length
  }

  function hasEnabledTranslation(s = store.getSettings()) {
    return featureEnabled(s, 'nameZh') || featureEnabled(s, 'autoDesc')
  }

  function startWarm() {
    if (stopped) return Promise.resolve()
    if (!hasEnabledTranslation()) {
      if (warmPromise) warmDirty = true
      return warmPromise ?? Promise.resolve()
    }
    if (warmPromise) { warmDirty = true; return warmPromise }
    let p
    p = (async () => {
      await runWarmOnce()
      if (warmDirty) {
        warmDirty = false
        warmPromise = null
        if (hasEnabledTranslation() && !stopped) return startWarm()
      }
      warmPromise = null
    })()
    warmPromise = p
    return p
  }

  async function awaitWarm(timeoutMs = 120000) {
    if (!hasEnabledTranslation()) return
    let timer
    const p = startWarm()
    await Promise.race([
      p.catch(() => undefined),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
    ]).finally(() => clearTimeout(timer))
  }

  async function getState() {
    const settings = store.getSettings()
    refreshProgressFailures()
    let engines = { providers: [], models: [], defaultEngine: null, error: null }
    try { engines = await fetchEngines(ctx) } catch (error) { engines.error = error?.message ?? String(error) }
    const engine = resolveEngineLocal(engines, settings)
    const entries = store.listEntries()
    return {
      ok: true,
      bootId,
      revision: store.getRevision(),
      settings,
      effective: effectiveSummary(settings),
      engine: engine ? { ...engine, isDefault: engine.isDefault === true } : null,
      defaultEngine: engines.defaultEngine ?? null,
      providers: engines.providers ?? [],
      engineError: engines.error ?? null,
      promptActive,
      progress: { ...progress, errors: progress.errors.slice(-8).map(({ id, ...rest }) => rest) },
      errors: errors.slice(-10).map(({ id, ...rest }) => rest),
      cacheRevision: store.getCacheRevision(),
      stats: {
        entries: entries.length,
        manual: entries.filter(e => e.manual).length,
        manualEntries: entries.filter(e => e.manual).length,
        kinds: entries.reduce((acc, e) => { acc[e.kind] = (acc[e.kind] ?? 0) + 1; return acc }, {}),
      },
      dataDir: dataDir ?? store.dataDir,
    version: PLUGIN_VERSION,
    }
  }

  async function saveSettings(patch) {
    const next = store.saveSettings(patch)
    if (promptActive !== featureEnabled(next, 'promptZh')) {
      promptActive = featureEnabled(next, 'promptZh')
      onPromptChange?.(promptActive, next)
    }
    if (hasEnabledTranslation(next)) {
      scheduleWarm()
    } else if (warmPromise) {
      warmDirty = true
    }
    return getState()
  }

  function setPromptHook(fn) { onPromptChange = fn; promptActive = featureEnabled(store.getSettings(), 'promptZh') }

  let warmTimer = null
  function scheduleWarm() {
    if (stopped) return
    if (warmTimer) return
    warmTimer = setTimeout(() => { warmTimer = null; void startWarm() }, 30)
    warmTimer.unref?.()
  }

  async function cacheList({ query = '', kind = '', offset = 0, limit = 12 } = {}) {
    const q = String(query ?? '').trim().toLowerCase()
    const off = Math.max(0, Number(offset) || 0)
    const lim = Math.min(50, Math.max(1, Number(limit) || 12))
    let entries = store.listEntries()
    if (kind) entries = entries.filter(e => e.kind === kind)
    if (q) entries = entries.filter(e => e.source.toLowerCase().includes(q) || e.translation.toLowerCase().includes(q) || e.id.includes(q))
    entries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    return {
      ok: true,
      total: entries.length,
      offset: off,
      limit: lim,
      kinds: Object.keys(KIND_LABELS),
      entries: entries.slice(off, off + lim).map(e => ({ ...e, label: KIND_LABELS[e.kind] ?? e.kind })),
    }
  }

  async function cacheUpdate(id, translation) {
    if (typeof id !== 'string' || !id) throw new Error('缺少缓存条目 id')
    if (typeof translation !== 'string' || !translation.trim()) throw new Error('译文不能为空；要恢复原文请关闭对应开关或删除该缓存条目')
    if (translation.length > 200000) throw new Error('译文过长')
    const existing = store.getEntry(id)
    if (!existing) throw new Error('缓存条目不存在或已被删除')
    const entry = store.updateEntry(id, { translation, manual: true })
    removeErrorById(id)
    return { ok: true, entry }
  }

  async function cacheDelete(id) {
    if (typeof id !== 'string' || !id) throw new Error('缺少缓存条目 id')
    const removed = store.deleteEntry(id)
    removeErrorById(id)
    return { ok: true, removed }
  }

  async function cacheClear() {
    const removed = store.clearEntries()
    errors.length = 0
    progress.errors = []
    progress.lastError = null
    progress.done = 0; progress.total = 0; progress.failed = 0
    if (hasEnabledTranslation()) scheduleWarm()
    return { ok: true, removed }
  }

  function pruneApprovalCache() {
    const now = Date.now()
    for (const [key, item] of approvalCache) {
      if (now - item.at > APPROVAL_CACHE_TTL_MS) approvalCache.delete(key)
    }
    while (approvalCache.size > APPROVAL_CACHE_MAX) {
      const oldest = [...approvalCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (!oldest) break
      approvalCache.delete(oldest[0])
    }
  }

  function approvalKey(payload = {}) {
    const source = payload.callId
      ? `call:${payload.callId}`
      : JSON.stringify({
        toolName: payload.toolName ?? '',
        reason: payload.reason ?? '',
        displayReason: payload.displayReason ?? null,
        command: payload.command ?? '',
        args: payload.args ?? null,
        argsRaw: payload.argsRaw ?? '',
        text: payload.text ?? '',
        title: payload.title ?? '',
        description: payload.description ?? '',
      })
    return makeCacheKey('approval', source)
  }

  /** 权限审批弹窗分析：仅内存缓存，不写入 cache.json，不改变审批结果。 */
  async function analyzeApproval(payload = {}) {
    const settings = store.getSettings()
    if (!featureEnabled(settings, 'approvalZh')) return { enabled: false }
    const mode = resolveMode(settings, 'approvalZh')
    const key = approvalKey(payload)
    pruneApprovalCache()
    const cached = approvalCache.get(key)
    if (cached) return { enabled: true, mode, analysis: cached.analysis, cached: true }
    let promise = approvalInflight.get(key)
    if (!promise) {
      promise = (async () => {
        const { engine } = await getEngineInfo()
        if (!engine?.provider || !engine?.model) throw new Error('未找到可用的分析模型，请先在 DSH 中接入模型服务')
        const { system, user } = buildApprovalPrompt(payload)
        let raw
        try {
          raw = await stream(ctx, engine, { system, user, maxTokens: 1400, temperature: 0.1, timeoutMs: 60000 })
        } catch (error) {
          throw new Error(`模型调用失败：${error?.message ?? error}`)
        }
        const analysis = parseApprovalAnalysis(raw)
        approvalCache.set(key, { analysis, at: Date.now() })
        pruneApprovalCache()
        return analysis
      })()
      approvalInflight.set(key, promise)
      promise.finally(() => { if (approvalInflight.get(key) === promise) approvalInflight.delete(key) }).catch(() => {})
    }
    const analysis = await promise
    return { enabled: true, mode, analysis }
  }

  function stop() {
    stopped = true
    warmDirty = false
    if (warmTimer) { clearTimeout(warmTimer); warmTimer = null }
    approvalCache.clear()
    approvalInflight.clear()
    // serial tail cannot be cancelled mid-stream; no new tasks start after stopped flag.
  }

  function startInitialWarm() { scheduleWarm() }

  return {
    // 供测试/调试
    _store: store, _ensureTexts: ensureTexts, _cached: cachedTranslation, _resolveEngine: resolveEngineLocal,
    setPromptHook, getState, saveSettings, listBundles, readDetail, translateMenu,
    localizeBundles, warmAll: startWarm, awaitWarm, startInitialWarm,
    cacheList, cacheUpdate, cacheDelete, cacheClear, stop, getEngineInfo,
    analyzeApproval,
    computeAllPlanned,
  }
}
