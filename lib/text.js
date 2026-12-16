/** 文本语言判定、哈希与 Markdown 分块。纯函数，可单测。 */
import { createHash } from 'node:crypto'

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export function cacheKey(kind, source) {
  return `${kind}:${sha256(source)}`
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu
const LATIN_RE = /[A-Za-z]/g

/** 去掉代码与链接目标后的自然语言部分，避免代码里的英文误判整篇文档。 */
export function proseOf(markdown) {
  return String(markdown)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\{\{[^}]*\}\}/g, ' ')
}

/** 统计中英文字符数量。 */
export function scriptCounts(text) {
  const prose = proseOf(text)
  const cjk = (prose.match(CJK_RE) ?? []).length
  const latin = (prose.match(LATIN_RE) ?? []).length
  return { cjk, latin }
}

/**
 * 是否已是简体/中文文本。
 * 文档需有足够多的汉字；短 UI 字符串只要有汉字且汉字比例不低于 20% 即视为中文。
 */
export function isChinese(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  const { cjk, latin } = scriptCounts(s)
  if (cjk === 0) return false
  if (cjk + latin <= 12) return cjk >= 2 || (cjk >= 1 && latin === 0)
  return cjk >= 6 && cjk / (cjk + latin) >= 0.2
}

/** 是否需要送去翻译：含拉丁字母，且不是中文。 */
export function needsTranslation(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (!/[A-Za-z]/.test(s)) return false
  if (isChinese(s)) return false
  return true
}

/**
 * UI 字段（名称/描述）是否已是中文展示。
 * 与文档判定不同：形如“处理操作 / Apply an action to a card”的英汉对照串不算已汉化，
 * 否则“仅显示汉化”模式仍会残留整段英文。
 */
export function isChineseForUi(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  const { cjk, latin } = scriptCounts(s)
  if (cjk === 0) return false
  if (cjk + latin <= 12) return true
  if (latin >= 10 && cjk / (cjk + latin) < 0.55) return false
  return cjk >= 3
}

/** 解析模型偶尔包裹的 JSON（去掉代码围栏）。 */
export function stripCodeFence(text) {
  let s = String(text ?? '').trim()
  const m = s.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```\s*$/)
  if (m) s = m[1].trim()
  return s
}

/**
 * 把 Markdown 按块切成不超过 maxChars 的片段；代码围栏整体保留在同一个片段中。
 * @returns {string[]} 片段数组（已 trim）。
 */
export function splitMarkdown(markdown, maxChars = 2600) {
  const source = String(markdown ?? '').replace(/\r\n/g, '\n')
  const lines = source.split('\n')
  const blocks = []
  let current = []
  let fence = null
  const flush = () => {
    if (current.length > 0) {
      const block = current.join('\n').trim()
      if (block) blocks.push(block)
      current = []
    }
  }
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (fence !== null) {
      current.push(line)
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && fenceMatch[2].trim() === '') {
        fence = null
      }
      continue
    }
    if (fenceMatch) {
      flush()
      fence = fenceMatch[1]
      current.push(line)
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    current.push(line)
  }
  flush()
  if (blocks.length === 0) return []
  const chunks = []
  let acc = ''
  const push = () => {
    if (acc.trim()) chunks.push(acc.trim())
    acc = ''
  }
  for (const block of blocks) {
    if (acc !== '' && acc.length + block.length + 2 > maxChars) push()
    if (block.length > maxChars) {
      // 超长块（例如超大表格或代码围栏）不能拆坏围栏，只能单独成块。
      if (acc !== '') push()
      chunks.push(block)
      continue
    }
    acc = acc === '' ? block : `${acc}\n\n${block}`
  }
  push()
  return chunks
}

/** 把模型返回的译文截成安全预览。 */
export function preview(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** 粗粒度 HTML 转义，用于把用户文案安全放进 Markdown 之外的调试场景（本插件不直接写 DOM）。 */
export function shortModelName(id) {
  return String(id ?? '').replace(/^.*\//, '')
}
