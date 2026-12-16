/** 定位已安装插件包目录与中文版 README 文件。只读，不修改任何插件目录。 */
import fs from 'node:fs'
import path from 'node:path'
import { isChinese, proseOf } from './text.js'

const README_MAX_BYTES = 1024 * 1024

/** 可能的包根目录候选：profile 的 node_modules 与 DSH 安装目录的 node_modules。 */
export function packageDirCandidates(ctx, name) {
  const parts = String(name).split('/')
  const dirs = []
  const push = (base) => {
    if (!base) return
    const p = path.join(base, ...parts)
    if (!dirs.includes(p)) dirs.push(p)
  }
  const envProfile = process.env.DSH_PROFILE_DIR
  if (envProfile) push(path.join(envProfile, 'node_modules'))
  try {
    const pc = ctx?.get?.('profileContext')
    if (pc?.dir) push(path.join(pc.dir, 'node_modules'))
  } catch {}
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir) {
    // DSH_INSTALL_DIR = <root>/node_modules/@deepseek-ai/dsh
    const nm = path.resolve(installDir, '..', '..')
    push(nm)
  }
  try {
    const pc = ctx?.get?.('profileContext')
    if (pc?.installAnchor) {
      const nm = path.resolve(path.dirname(pc.installAnchor), '..', '..')
      push(nm)
    }
  } catch {}
  // 自己所在的 profile node_modules（兜底）
  try {
    const selfDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
    push(path.resolve(selfDir, '..', '..'))
  } catch {}
  return dirs
}

export function resolveBundleDir(ctx, name) {
  for (const dir of packageDirCandidates(ctx, name)) {
    try {
      if (fs.statSync(dir).isDirectory()) {
        const pkg = path.join(dir, 'package.json')
        if (fs.existsSync(pkg)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'))
            if (parsed.name && parsed.name !== name) continue
          } catch {}
          return dir
        }
      }
    } catch {}
  }
  return undefined
}

const CHINESE_README_NAMES = [
  'README.zh-CN.md', 'readme.zh-CN.md', 'README.zh-cn.md', 'README.zh_CN.md', 'README_zh_CN.md',
  'README.zh-Hans.md', 'README.zh-hans.md', 'README.zh-Hans-CN.md',
  'README.zh.md', 'readme.zh.md', 'README_zh.md', 'README.zh.markdown', 'README.zh-CN.markdown',
  'README.chs.md', 'README.cn.md',
]
const CHINESE_README_DIRS = ['', 'docs', 'doc', 'locale']
const CHINESE_README_RE = /^readme(?:[._-](?:zh|cn|chs|hans)(?:[._-](?:cn|hans|sg))?)?\.(?:md|markdown)$/i

/**
 * 查找包内中文版 README。默认主 README 为中文时由调用方先判断，不调用此函数。
 * @returns {{path:string, markdown:string}|undefined} path 为相对包根目录的 POSIX 路径。
 */
export function findChineseReadme(ctx, name) {
  const dir = resolveBundleDir(ctx, name)
  if (!dir) return undefined
  const seen = new Set()
  const candidates = []
  for (const sub of CHINESE_README_DIRS) {
    for (const file of CHINESE_README_NAMES) candidates.push(sub ? `${sub}/${file}` : file)
  }
  for (const rel of candidates) {
    const abs = path.join(dir, ...rel.split('/'))
    if (seen.has(abs)) continue
    seen.add(abs)
    let stat
    try { stat = fs.statSync(abs) } catch { continue }
    if (!stat.isFile() || stat.size === 0 || stat.size > README_MAX_BYTES) continue
    let markdown
    try { markdown = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '') } catch { continue }
    if (!isChinese(markdown)) continue
    return { path: rel, markdown }
  }
  // 目录扫描兜底：兼容 README.zh-CN.md 的大小写差异及其他 zh 变体。
  for (const sub of CHINESE_README_DIRS) {
    const base = sub ? path.join(dir, sub) : dir
    let names = []
    try { names = fs.readdirSync(base) } catch { continue }
    for (const file of names) {
      if (!/^(zh|cn|chs|hans)/i.test(file) && !CHINESE_README_RE.test(file)) continue
      if (!/\.(md|markdown)$/i.test(file)) continue
      const stem = file.toLowerCase()
      // 只接受明确带 zh/cn/chs/hans 标记的文件，避免误把普通 README.md 当中文版本。
      if (!/(?:zh|cn|chs|hans)/i.test(stem)) continue
      const abs = path.join(base, file)
      if (seen.has(abs)) continue
      seen.add(abs)
      let stat
      try { stat = fs.statSync(abs) } catch { continue }
      if (!stat.isFile() || stat.size === 0 || stat.size > README_MAX_BYTES) continue
      let markdown
      try { markdown = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '') } catch { continue }
      if (!isChinese(markdown)) continue
      return { path: sub ? `${sub}/${file}` : file, markdown }
    }
  }
  return undefined
}

/** 从 Markdown 中提取前若干段纯文本，用于生成摘要或喂给模型。 */
export function excerpt(markdown, max = 4000) {
  const text = proseOf(markdown).replace(/[#>*_|`\-]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text.slice(0, max)
}
