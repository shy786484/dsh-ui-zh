/** 共享常量、默认设置与设置校验。Host 与测试共用。 */

export const PLUGIN_ID = 'dsh-ui-zh'
export const PLUGIN_VERSION = '1.1.0'
export const API_PREFIX = '/api/dsh-ui-zh'
export const CACHE_VERSION = 1

/** 五项显示功能；readme、菜单与权限审批弹窗也属于显示功能。 */
export const DISPLAY_FEATURES = ['readmeZh', 'autoDesc', 'nameZh', 'commandSkillZh', 'approvalZh']

export const FEATURE_LABELS = {
  readmeZh: 'readme汉化',
  autoDesc: '自动生成插件描述',
  nameZh: '插件名称汉化',
  commandSkillZh: '指令/技能汉化',
  approvalZh: '权限审批弹窗翻译',
  promptZh: '强制中文思考',
}

export const MODES = ['inherit', 'zh', 'bilingual']
export const GLOBAL_MODES = ['zh', 'bilingual']

export const KIND_LABELS = {
  title: '插件名称',
  description: '插件描述',
  summary: '生成描述',
  readme: 'README 片段',
  command: '官方指令名称',
  'command-description': '官方指令描述',
  'skill-name': '技能名称',
  'skill-description': '技能描述',
}

export function defaultSettings() {
  return {
    masterEnabled: true,
    globalMode: 'zh',
    features: {
      readmeZh: { enabled: true, mode: 'inherit' },
      autoDesc: { enabled: true, mode: 'inherit' },
      nameZh: { enabled: true, mode: 'inherit' },
      commandSkillZh: { enabled: true, mode: 'inherit' },
      approvalZh: { enabled: true, mode: 'inherit' },
    },
    promptZh: { enabled: true },
    /** null 表示自动选择 DSH 官方 Flash 模型。 */
    engine: null,
  }
}

function badRequest(message) { const error = new Error(message); error.statusCode = 400; return error }

/** 校验并深度合并用户提交的设置片段；非法值直接抛错，不静默改写。 */
export function mergeSettings(current, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw badRequest('设置必须是 JSON 对象')
  }
  const next = structuredClone(current)
  const allowed = new Set(['masterEnabled', 'globalMode', 'features', 'promptZh', 'engine'])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw badRequest(`未知设置项：${key}`)
  }
  if ('masterEnabled' in patch) {
    if (typeof patch.masterEnabled !== 'boolean') throw badRequest('masterEnabled 必须是布尔值')
    next.masterEnabled = patch.masterEnabled
  }
  if ('globalMode' in patch) {
    if (!GLOBAL_MODES.includes(patch.globalMode)) throw badRequest(`globalMode 只能是 ${GLOBAL_MODES.join(' 或 ')}`)
    next.globalMode = patch.globalMode
  }
  if ('engine' in patch) {
    if (patch.engine === null) next.engine = null
    else {
      const e = patch.engine
      if (e === null || typeof e !== 'object' || typeof e.provider !== 'string' || typeof e.model !== 'string'
          || e.provider.length === 0 || e.provider.length > 200 || e.model.length === 0 || e.model.length > 300) {
        throw badRequest('engine 必须是 { provider, model } 或 null')
      }
      next.engine = { provider: e.provider, model: e.model }
    }
  }
  if ('promptZh' in patch) {
    const p = patch.promptZh
    if (p === null || typeof p !== 'object' || Array.isArray(p)) throw badRequest('promptZh 必须是对象')
    if ('enabled' in p) {
      if (typeof p.enabled !== 'boolean') throw badRequest('promptZh.enabled 必须是布尔值')
      next.promptZh.enabled = p.enabled
    }
  }
  if ('features' in patch) {
    const f = patch.features
    if (f === null || typeof f !== 'object' || Array.isArray(f)) throw badRequest('features 必须是对象')
    for (const [name, value] of Object.entries(f)) {
      if (!DISPLAY_FEATURES.includes(name)) throw badRequest(`未知汉化功能：${name}`)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw badRequest(`features.${name} 必须是对象`)
      for (const key of Object.keys(value)) {
        if (key !== 'enabled' && key !== 'mode') throw badRequest(`features.${name} 不支持字段 ${key}`)
      }
      if ('enabled' in value) {
        if (typeof value.enabled !== 'boolean') throw badRequest(`features.${name}.enabled 必须是布尔值`)
        next.features[name].enabled = value.enabled
      }
      if ('mode' in value) {
        if (!MODES.includes(value.mode)) throw badRequest(`features.${name}.mode 只能是 ${MODES.join(' / ')}`)
        next.features[name].mode = value.mode
      }
    }
  }
  return next
}

/** 单项是否生效（总开关 + 单项开关）。 */
export function featureEnabled(settings, feature) {
  if (!settings || settings.masterEnabled !== true) return false
  if (feature === 'promptZh') return settings.promptZh?.enabled === true
  return settings.features?.[feature]?.enabled === true
}

/** 单项实际显示模式：未单独设置时继承全局。 */
export function resolveMode(settings, feature) {
  const own = settings.features?.[feature]?.mode ?? 'inherit'
  return own === 'inherit' ? (settings.globalMode === 'bilingual' ? 'bilingual' : 'zh') : own
}

export function effectiveSummary(settings) {
  const effective = { masterEnabled: settings.masterEnabled === true, flags: {}, modes: {} }
  for (const feature of DISPLAY_FEATURES) {
    effective.flags[feature] = featureEnabled(settings, feature)
    effective.modes[feature] = resolveMode(settings, feature)
  }
  effective.flags.promptZh = featureEnabled(settings, 'promptZh')
  // `features` 是 `flags` 的别名：客户端与测试统一读取 effective.features。
  effective.features = effective.flags
  return effective
}
