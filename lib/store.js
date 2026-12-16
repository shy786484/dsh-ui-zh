/** 本地持久化：设置（state.json）与翻译缓存（cache.json），不含任何凭据。 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { CACHE_VERSION, defaultSettings, mergeSettings } from './constants.js'

export function defaultDataDir() {
  const home = process.env.DSH_HOME || process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh')
  return path.join(home, 'plugin-data', 'dsh-ui-zh')
}

function atomicWriteJson(file, value) {
  const data = JSON.stringify(value, null, 2)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, data, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    // Windows 上目标文件被短暂占用时 rename 可能失败；退回覆盖写，再清理临时文件。
    fs.writeFileSync(file, data, 'utf8')
    try { fs.unlinkSync(tmp) } catch {}
    if (error && error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'EEXIST') throw error
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    // 损坏文件先备份，避免用户数据被静默覆盖或插件无法启动。
    try {
      const backup = `${file}.corrupt-${Date.now()}`
      fs.copyFileSync(file, backup)
      return null
    } catch {
      return null
    }
  }
}

export function createStore({ dataDir = defaultDataDir(), logger = console } = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const stateFile = path.join(dataDir, 'state.json')
  const cacheFile = path.join(dataDir, 'cache.json')

  const savedState = readJson(stateFile)
  let settings
  try {
    settings = savedState && savedState.settings ? mergeSettings(defaultSettings(), savedState.settings) : defaultSettings()
  } catch (error) {
    logger?.warn?.(`[dsh-ui-zh] state.json 无效，使用默认设置：${error?.message ?? error}`)
    settings = defaultSettings()
  }
  let revision = Number.isInteger(savedState?.settingsRevision) ? savedState.settingsRevision : 0
  let cacheRevision = 0

  const savedCache = readJson(cacheFile)
  const entries = {}
  if (savedCache && savedCache.entries && typeof savedCache.entries === 'object') {
    for (const [id, entry] of Object.entries(savedCache.entries)) {
      if (entry && typeof entry.source === 'string' && typeof entry.translation === 'string'
          && typeof entry.kind === 'string') {
        entries[id] = {
          id,
          kind: entry.kind,
          source: entry.source,
          translation: entry.translation,
          manual: entry.manual === true,
          engine: entry.engine && typeof entry.engine === 'object'
            ? { provider: String(entry.engine.provider ?? ''), model: String(entry.engine.model ?? '') }
            : undefined,
          createdAt: Number(entry.createdAt) || Date.now(),
          updatedAt: Number(entry.updatedAt) || Date.now(),
        }
      }
    }
  }

  const persistState = () => {
    atomicWriteJson(stateFile, { version: 1, settingsRevision: revision, settings, updatedAt: new Date().toISOString() })
  }
  const persistCache = () => {
    atomicWriteJson(cacheFile, { version: CACHE_VERSION, updatedAt: new Date().toISOString(), entries })
  }

  return {
    dataDir,
    stateFile,
    cacheFile,
    getSettings: () => structuredClone(settings),
    getRevision: () => revision,
    saveSettings(patch) {
      const next = mergeSettings(settings, patch)
      settings = next
      revision += 1
      persistState()
      return structuredClone(settings)
    },
    getEntry(id) { return entries[id] },
    /** 按 kind + 源文本取缓存条目；不创建条目。 */
    getBySource(kind, source) {
      for (const entry of Object.values(entries)) {
        if (entry.kind === kind && entry.source === source) return entry
      }
      return undefined
    },
    putEntry({ kind, source, translation, engine, manual = false, id }) {
      const key = id ?? `${kind}:${hashLike(source)}`
      const previous = entries[key]
      // 模型翻译永远不能覆盖用户的手动微调；需要重译时必须显式删除该条目。
      if (previous?.manual && manual !== true) return previous
      const now = Date.now()
      entries[key] = {
        id: key,
        kind,
        source,
        translation,
        manual: manual === true || previous?.manual === true,
        engine: engine ? { provider: engine.provider, model: engine.model } : previous?.engine,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      }
      cacheRevision += 1
      persistCache()
      return entries[key]
    },
    updateEntry(id, { translation, manual }) {
      const entry = entries[id]
      if (!entry) return undefined
      if (typeof translation === 'string') entry.translation = translation
      if (typeof manual === 'boolean') entry.manual = manual
      entry.updatedAt = Date.now()
      cacheRevision += 1
      persistCache()
      return entry
    },
    deleteEntry(id) {
      const existed = Object.hasOwn(entries, id)
      if (existed) {
        delete entries[id]
        cacheRevision += 1
        persistCache()
      }
      return existed
    },
    clearEntries() {
      const count = Object.keys(entries).length
      if (count > 0) cacheRevision += 1
      for (const key of Object.keys(entries)) delete entries[key]
      persistCache()
      return count
    },
    listEntries() { return Object.values(entries) },
    entryCount: () => Object.keys(entries).length,
    getCacheRevision: () => cacheRevision,
    persistState,
    persistCache,
    flush() { persistState(); persistCache() },
  }
}

// store 内不直接依赖 text.js 的 hash，避免循环依赖；调用方总是传 id 更好。这里提供局部实现兜底。
import { createHash } from 'node:crypto'
function hashLike(source) {
  return createHash('sha256').update(String(source), 'utf8').digest('hex')
}
