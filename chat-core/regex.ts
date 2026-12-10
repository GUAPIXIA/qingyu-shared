/**
 * 正则规则引擎（纯函数，可测试）
 *
 * 覆盖能力：
 * - 触发器（triggerPattern：文本匹配才执行）
 * - 停止字符串（stopStrings：output 命中后终止生成）
 * - 阶段（stage：text = 保存前正文清洗；markdown = 展示层非破坏性渲染前替换；prompt = 发送给 AI 前非破坏性上下文清洗）
 * - 角色级作用域（characterId：空 = 全局，非空 = 仅该角色生效，避免社区前端卡互相串扰）
 * - SillyTavern `regex_scripts` 适配（数字/字符串 placement、`/pattern/flags` 解包、markdownOnly/promptOnly、minDepth/maxDepth、trimStrings、`{{match}}`）
 * - 安全正则（长度上限 + ReDoS 兜底）
 */

import type { RegexRule } from '../types'

/** 常规正则长度上限（防 ReDoS / 超长模式） */
const MAX_PATTERN_LENGTH = 500
/** 单次常规替换处理的文本长度上限 */
const MAX_TEXT_LENGTH = 200_000
/** 展示层社区前端卡正则长度上限（兼容 ST 复杂负向前瞻美化正则） */
const MAX_DISPLAY_PATTERN_LENGTH = 4_000
/** 展示层单条消息经正则替换后的文本体积上限（支持 165KB+ 社区开场白/面板） */
const MAX_DISPLAY_TEXT_LENGTH = 600_000

const VALID_REGEX_FLAGS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'])

/**
 * 安全创建正则：限制模式长度与标志合法性。
 * 失败返回 null。
 */
export function safeRegExp(
  pattern: string,
  flags?: string,
  maxPatternLength: number = MAX_PATTERN_LENGTH,
): RegExp | null {
  if (!pattern || pattern.length > maxPatternLength) return null
  try {
    return new RegExp(pattern, flags ?? 'g')
  } catch {
    return null
  }
}

/**
 * 解包 SillyTavern 常见正则字面量写法 `/pattern/gsi` → `{ pattern, flags }`；
 * 若非字面量格式则原样返回 pattern 并使用 `fallbackFlags`。
 */
export function parseStRegexLiteral(
  raw: string,
  fallbackFlags: string = 'gi',
): { pattern: string; flags: string } {
  const trimmed = raw.trim()
  const literal = /^\/([\s\S]+)\/([dgimsuvy]*)$/.exec(trimmed)
  if (!literal) {
    return { pattern: raw, flags: fallbackFlags }
  }
  const inner = literal[1]
  const rawFlags = literal[2] || ''
  let dedupFlags = ''
  for (const ch of rawFlags) {
    if (VALID_REGEX_FLAGS.has(ch) && !dedupFlags.includes(ch)) {
      // u 与 v 互斥，优先保留先出现者
      if ((ch === 'u' && dedupFlags.includes('v')) || (ch === 'v' && dedupFlags.includes('u'))) {
        continue
      }
      dedupFlags += ch
    }
  }
  return {
    pattern: inner,
    flags: dedupFlags || 'g',
  }
}

export interface ConvertStRegexOptions {
  characterId?: string | null
  groupName?: string
  id?: string
}

/**
 * 官方 SillyTavern `extensions.regex_scripts` 条目 → 轻语 `RegexRule`（不支持的返回 null）。
 * 同时兼容 ST 数字枚举 placement（1=user_input, 2=ai_output）与字符串枚举，
 * 自动解包 `/pattern/flags` 字面量，并保留 characterId / minDepth / maxDepth / trimStrings。
 */
export function convertStRegexScript(
  script: unknown,
  opts: ConvertStRegexOptions = {},
): RegexRule | null {
  if (!script || typeof script !== 'object') return null
  const s = script as Record<string, unknown>
  const rawFind = typeof s.findRegex === 'string' ? s.findRegex : ''
  if (!rawFind) return null
  const replacement = typeof s.replaceString === 'string' ? s.replaceString : ''

  // placement → scope（ST 缺省为空数组时默认 user_input + ai_output = both；
  // 兼容 ST 数字常量 1=USER_INPUT / 2=AI_OUTPUT 及字符串别名）
  const placement: unknown[] = Array.isArray(s.placement) ? s.placement : []
  const hasInput =
    placement.length === 0 || placement.includes('user_input') || placement.includes(1)
  const hasOutput =
    placement.length === 0 || placement.includes('ai_output') || placement.includes(2)
  if (!hasInput && !hasOutput) return null
  const scope: RegexRule['scope'] = hasInput && hasOutput ? 'both' : hasInput ? 'input' : 'output'

  // stage 映射：
  // - promptOnly=true → 'prompt'（发送给 AI 前非破坏性清洗，支持 input/output/both 与 minDepth/maxDepth）
  // - markdownOnly=true → 'markdown'（展示层非破坏性替换，仅 output/both 有效）
  // - 其余 → 'text'（写入存盘原文）
  let stage: RegexRule['stage'] = 'text'
  if (s.promptOnly === true) {
    stage = 'prompt'
  } else if (s.markdownOnly === true) {
    if (!hasOutput) return null
    stage = 'markdown'
  }

  const { pattern, flags } = parseStRegexLiteral(rawFind, 'gi')
  if (!pattern) return null

  const minDepth =
    typeof s.minDepth === 'number' && Number.isFinite(s.minDepth) && s.minDepth >= 0
      ? Math.floor(s.minDepth)
      : null
  const maxDepth =
    typeof s.maxDepth === 'number' && Number.isFinite(s.maxDepth) && s.maxDepth >= 0
      ? Math.floor(s.maxDepth)
      : null
  const trimStrings = Array.isArray(s.trimStrings)
    ? s.trimStrings.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []

  const rule: RegexRule = {
    id: opts.id ?? (typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `st-rx-${pattern.length}`),
    name:
      typeof s.scriptName === 'string' && s.scriptName.trim()
        ? s.scriptName.trim()
        : '角色卡正则',
    pattern,
    replacement,
    flags,
    enabled: s.disabled !== true,
    scope,
    group: opts.groupName ?? '角色卡导入',
    stage,
  }

  if (opts.characterId) rule.characterId = opts.characterId
  if (minDepth !== null) rule.minDepth = minDepth
  if (maxDepth !== null) rule.maxDepth = maxDepth
  if (trimStrings.length > 0) rule.trimStrings = trimStrings

  return rule
}

/** 按角色作用域过滤规则：全局规则（无 characterId）+ 当前角色专属规则 */
export function filterRegexRulesForCharacter(
  rules: ReadonlyArray<RegexRule>,
  characterId?: string | null,
): RegexRule[] {
  if (rules.length === 0) return []
  return rules.filter((r) => !r.characterId || (Boolean(characterId) && r.characterId === characterId))
}

/** 过滤存盘/生成期正则：限定当前角色作用域，仅保留写入原文的 `stage === 'text'` 规则（排除展示层 `markdown` 与发送前 `prompt` 规则） */
export function filterSaveTimeRegexRules(
  rules: ReadonlyArray<RegexRule>,
  characterId?: string | null,
): RegexRule[] {
  return filterRegexRulesForCharacter(rules, characterId).filter(
    (r) => (r.stage ?? 'text') === 'text',
  )
}

/** 过滤上下文构建与生成期共享的规则集（包含 `text` 与 `prompt`，排除展示层 `markdown` 规则） */
export function filterContextRegexRules(
  rules: ReadonlyArray<RegexRule>,
  characterId?: string | null,
): RegexRule[] {
  return filterRegexRulesForCharacter(rules, characterId).filter(
    (r) => (r.stage ?? 'text') !== 'markdown',
  )
}

/** 直接从角色 `extensions.regex_scripts` 提取指定非破坏性阶段的正则规则（让存量已导入卡片无需重导即可生效） */
function extractCharacterStageRegexRules(
  character: { id: string; name?: string; extensions?: Record<string, unknown> } | null | undefined,
  stage: 'markdown' | 'prompt',
): RegexRule[] {
  if (!character?.extensions || typeof character.extensions !== 'object') return []
  const scripts = character.extensions.regex_scripts
  if (!Array.isArray(scripts) || scripts.length === 0) return []
  const out: RegexRule[] = []
  for (let i = 0; i < scripts.length; i++) {
    const rule = convertStRegexScript(scripts[i], {
      characterId: character.id,
      groupName: character.name || '角色卡导入',
      id: `ext-${stage}-rx-${character.id}-${i}`,
    })
    if (rule && rule.stage === stage) {
      out.push(rule)
    }
  }
  return out
}

/** 直接从角色 `extensions.regex_scripts` 提取展示层（markdownOnly）正则规则 */
export function extractCharacterDisplayRegexRules(
  character: { id: string; name?: string; extensions?: Record<string, unknown> } | null | undefined,
): RegexRule[] {
  return extractCharacterStageRegexRules(character, 'markdown')
}

/** 直接从角色 `extensions.regex_scripts` 提取发送前（promptOnly）正则规则 */
export function extractCharacterPromptRegexRules(
  character: { id: string; name?: string; extensions?: Record<string, unknown> } | null | undefined,
): RegexRule[] {
  return extractCharacterStageRegexRules(character, 'prompt')
}

function stageRuleDedupKey(rule: Pick<RegexRule, 'pattern' | 'flags' | 'scope' | 'stage'>): string {
  return `${rule.stage ?? 'text'}|${rule.pattern}|${rule.flags ?? 'gi'}|${rule.scope}`
}

/**
 * 合并当前角色展示层生效的 `stage === 'markdown'` 规则：
 * 1. 先采纳持久化规则库中属于全局或当前角色的已启用 `markdown` 规则；
 * 2. 再补充 `character.extensions.regex_scripts` 中尚未落库（或旧版导入时因数字 placement 被跳过）的已启用 `markdown` 规则；
 * 3. 若某规则已在规则库中为该角色存在（含用户手动禁用态），以规则库配置为准，绝不复活用户禁用的规则。
 */
export function resolveDisplayRegexRules(
  persistedRules: ReadonlyArray<RegexRule>,
  character: { id: string; name?: string; extensions?: Record<string, unknown> } | null | undefined,
): RegexRule[] {
  const scopedPersisted = filterRegexRulesForCharacter(persistedRules, character?.id)
  const ownedKeys = new Set<string>()
  const active: RegexRule[] = []

  for (const r of scopedPersisted) {
    if (character?.id && r.characterId === character.id && (r.stage ?? 'text') === 'markdown') {
      ownedKeys.add(stageRuleDedupKey(r))
    }
    if (r.enabled && ruleMatchesScope(r, 'output') && ruleMatchesStage(r, 'output', 'markdown')) {
      active.push(r)
    }
  }

  if (character) {
    const extRules = extractCharacterDisplayRegexRules(character)
    for (const r of extRules) {
      const key = stageRuleDedupKey(r)
      if (ownedKeys.has(key)) continue
      ownedKeys.add(key)
      if (r.enabled) active.push(r)
    }
  }

  return active
}

/**
 * 合并当前角色发送前上下文生效的 `stage === 'prompt'` 规则（含全局 + 当前角色专属 + 存量角色卡 extensions 兜底）：
 * 规则库中已存在的角色专属规则（含用户手动禁用态）优先，绝不复活已禁用规则。
 */
export function resolvePromptRegexRules(
  persistedRules: ReadonlyArray<RegexRule>,
  character: { id: string; name?: string; extensions?: Record<string, unknown> } | null | undefined,
): RegexRule[] {
  const scopedPersisted = filterRegexRulesForCharacter(persistedRules, character?.id)
  const ownedKeys = new Set<string>()
  const active: RegexRule[] = []

  for (const r of scopedPersisted) {
    if (character?.id && r.characterId === character.id && (r.stage ?? 'text') === 'prompt') {
      ownedKeys.add(stageRuleDedupKey(r))
    }
    if (r.enabled && (r.stage ?? 'text') === 'prompt') {
      active.push(r)
    }
  }

  if (character) {
    const extRules = extractCharacterPromptRegexRules(character)
    for (const r of extRules) {
      const key = stageRuleDedupKey(r)
      if (ownedKeys.has(key)) continue
      ownedKeys.add(key)
      if (r.enabled) active.push(r)
    }
  }

  return active
}

/** 规则是否作用于指定 scope */
export function ruleMatchesScope(rule: RegexRule, scope: 'input' | 'output'): boolean {
  return rule.scope === scope || rule.scope === 'both'
}

/**
 * 规则是否作用于指定处理阶段。
 * - text 阶段：input + output 均应用；
 * - markdown 阶段：仅 output（展示层渲染前）；
 * - prompt 阶段：input + output 均应用（发送给 AI 前非破坏性清洗）。
 */
export function ruleMatchesStage(
  rule: RegexRule,
  scope: 'input' | 'output',
  stage: 'text' | 'markdown' | 'prompt',
): boolean {
  const ruleStage = rule.stage ?? 'text'
  if (stage === 'text') return ruleStage === 'text'
  if (stage === 'prompt') return ruleStage === 'prompt'
  // markdown 阶段仅 output
  if (scope !== 'output') return false
  return ruleStage === 'markdown'
}

/**
 * 触发条件检查：triggerPattern 为空 = 总是执行；
 * 非空时文本须匹配 triggerPattern 才执行。
 */
export function ruleTriggers(rule: RegexRule, text: string): boolean {
  if (!rule.triggerPattern?.trim()) return true
  const regex = safeRegExp(rule.triggerPattern.trim(), rule.triggerFlags || 'i')
  if (!regex) return false
  return regex.test(text)
}

export interface ApplyResult {
  text: string
  /** 实际应用的规则数 */
  applied: number
  /** 匹配到并发生了替换的规则数 */
  matched: number
}

/**
 * 应用单条规则（scope/stage/trigger 已过滤的场景由调用方控制，本函数只做触发检查 + 替换）。
 * @returns 替换后的文本 + 是否发生替换
 */
export function applyRuleOnce(text: string, rule: RegexRule): { text: string; replaced: boolean } {
  if (!rule.enabled || !rule.pattern?.trim()) return { text, replaced: false }
  if (!ruleTriggers(rule, text)) return { text, replaced: false }
  const regex = safeRegExp(rule.pattern.trim(), rule.flags || 'g')
  if (!regex) return { text, replaced: false }
  if (text.length > MAX_TEXT_LENGTH) return { text, replaced: false }
  try {
    const next = text.replace(regex, rule.replacement ?? '')
    return { text: next, replaced: next !== text }
  } catch {
    return { text, replaced: false }
  }
}

/**
 * 按顺序应用匹配 scope + stage 的规则（稳定顺序：规则列表原序）。
 */
export function applyRegexRules(
  text: string,
  rules: RegexRule[],
  scope: 'input' | 'output',
  stage: 'text' | 'markdown' | 'prompt',
): ApplyResult {
  if (!text || rules.length === 0) return { text, applied: 0, matched: 0 }
  let result = text
  let applied = 0
  let matched = 0
  for (const rule of rules) {
    if (!rule.enabled) continue // M-30 修复：禁用的规则不计入 applied
    if (!ruleMatchesScope(rule, scope)) continue
    if (!ruleMatchesStage(rule, scope, stage)) continue
    applied++
    const r = applyRuleOnce(result, rule)
    if (r.replaced) matched++
    result = r.text
  }
  return { text: result, applied, matched }
}

/**
 * output 两阶段应用（增量共享：单聊 applyRegex 与群聊本地包装收敛于此）。
 * output 规则先 text 阶段后 markdown 阶段链式应用（渲染前文本）。
 */
export function applyOutputRegexRules(text: string, rules: RegexRule[]): string {
  if (!text || rules.length === 0) return text
  let result = applyRegexRules(text, rules, 'output', 'text').text
  result = applyRegexRules(result, rules, 'output', 'markdown').text
  return result
}

function stripTrimStrings(input: string, trimStrings: ReadonlyArray<string>): string {
  let out = input
  for (const sub of trimStrings) {
    if (sub) out = out.split(sub).join('')
  }
  return out
}

export interface ApplyDepthRegexOptions {
  /** 消息距对话末尾的深度（0 = 最新消息，1 = 倒数第 2 条）；用于 minDepth / maxDepth 过滤 */
  depth?: number
}

export type ApplyDisplayRegexOptions = ApplyDepthRegexOptions

/**
 * 非破坏性深度正则管线内部实现（展示层 markdown 与发送前 prompt 共用）：
 * - 支持社区卡长模式（≤ 4000 字符）、大文本体积（≤ 600 KB）、`minDepth`/`maxDepth`、`trimStrings` 与 `{{match}}`；
 * - 绝不修改持久化原文。
 */
function applyNonDestructiveStageRegexRules(
  text: string,
  rules: ReadonlyArray<RegexRule>,
  scope: 'input' | 'output',
  stage: 'markdown' | 'prompt',
  opts: ApplyDepthRegexOptions = {},
): string {
  if (!text || rules.length === 0) return text
  let result = text
  const depth = opts.depth

  for (const rule of rules) {
    if (!rule.enabled || !rule.pattern?.trim()) continue
    if (!ruleMatchesScope(rule, scope)) continue
    if (!ruleMatchesStage(rule, scope, stage)) continue
    if (typeof depth === 'number') {
      if (typeof rule.minDepth === 'number' && depth < rule.minDepth) continue
      if (typeof rule.maxDepth === 'number' && depth > rule.maxDepth) continue
    }
    if (!ruleTriggers(rule, result)) continue
    if (result.length > MAX_DISPLAY_TEXT_LENGTH) break

    const regex = safeRegExp(rule.pattern.trim(), rule.flags || 'g', MAX_DISPLAY_PATTERN_LENGTH)
    if (!regex) continue

    const rawReplacement = rule.replacement ?? ''
    const trims = rule.trimStrings && rule.trimStrings.length > 0 ? rule.trimStrings : null

    try {
      let next: string
      if (trims) {
        next = result.replace(regex, (...args: unknown[]) => {
          const fullMatch = stripTrimStrings(String(args[0] ?? ''), trims)
          const groups: string[] = []
          // args: [match, p1, p2, ..., offset, wholeString, namedGroups?]
          for (let i = 1; i < args.length; i++) {
            if (typeof args[i] === 'number') break
            groups.push(typeof args[i] === 'string' ? stripTrimStrings(args[i] as string, trims) : '')
          }
          return rawReplacement
            .replace(/\{\{match\}\}/gi, () => fullMatch)
            .replace(/\$(\$|&|\d{1,2})/g, (_tok, ref: string) => {
              if (ref === '$') return '$'
              if (ref === '&') return fullMatch
              const idx = Number(ref) - 1
              return idx >= 0 && idx < groups.length ? groups[idx] : ''
            })
        })
      } else {
        const prepared = rawReplacement.includes('{{match}}') || rawReplacement.includes('{{MATCH}}')
          ? rawReplacement.replace(/\{\{match\}\}/gi, '$$&')
          : rawReplacement
        next = result.replace(regex, prepared)
      }
      if (next.length <= MAX_DISPLAY_TEXT_LENGTH) {
        result = next
      }
    } catch {
      // 单条规则异常不中断后续处理
    }
  }

  return result
}

/**
 * 展示层非破坏性正则管线：
 * - 仅执行 `stage === 'markdown'` 的已启用 output/both 规则；
 * - 绝不修改持久化 `Message.content`。
 */
export function applyDisplayRegexRules(
  text: string,
  rules: ReadonlyArray<RegexRule>,
  opts: ApplyDisplayRegexOptions = {},
): string {
  return applyNonDestructiveStageRegexRules(text, rules, 'output', 'markdown', opts)
}

/**
 * 发送前上下文非破坏性正则管线（ST `promptOnly` 对齐）：
 * - 仅执行 `stage === 'prompt'` 的已启用规则，支持 `input`（用户消息）与 `output`（角色消息）及深度窗口 `minDepth`/`maxDepth`；
 * - 绝不修改持久化 `Message.content` 或屏幕展示内容。
 */
export function applyPromptRegexRules(
  text: string,
  rules: ReadonlyArray<RegexRule>,
  scope: 'input' | 'output',
  opts: ApplyDepthRegexOptions = {},
): string {
  return applyNonDestructiveStageRegexRules(text, rules, scope, 'prompt', opts)
}

/**
 * 查找文本中第一个停止字符串的位置（按最短命中优先，保持列表顺序）。
 * 未命中返回 -1。
 */
export function findStopIndex(text: string, stopStrings: string[]): number {
  if (!text || !stopStrings?.length) return -1
  let best = -1
  for (const s of stopStrings) {
    if (!s) continue
    const idx = text.indexOf(s)
    if (idx !== -1 && (best === -1 || idx < best)) best = idx
  }
  return best
}

/**
 * 按停止字符串截断文本。
 * @returns 截断后的文本 + 是否命中
 */
export function truncateAtStop(text: string, stopStrings: string[]): { text: string; stopped: boolean } {
  const idx = findStopIndex(text, stopStrings)
  if (idx === -1) return { text, stopped: false }
  return { text: text.slice(0, idx).trimEnd(), stopped: true }
}

/** 提取所有启用 output 规则的停止字符串（去空去重，流式检测用） */
export function collectStopStrings(rules: RegexRule[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const rule of rules) {
    if (!rule.enabled) continue
    if (!ruleMatchesScope(rule, 'output')) continue
    if ((rule.stage ?? 'text') !== 'text') continue // markdown / prompt 阶段不做流式终止
    for (const s of rule.stopStrings ?? []) {
      const t = s?.trim()
      if (t && !seen.has(t)) {
        seen.add(t)
        result.push(t)
      }
    }
  }
  return result
}
