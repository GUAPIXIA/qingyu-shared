import type {
  BuiltinPromptMarkerId,
  Preset,
  PresetAuxiliaryPrompts,
  PresetImportResult,
  PresetImportSummary,
  PromptEntry,
  PromptEntryRole,
  PromptGenerationTrigger,
  PromptInjectionPosition,
  PromptPostProcessingMode,
} from './types'

// ===================== 常量与元数据 =====================

export interface BuiltinMarkerMeta {
  id: BuiltinPromptMarkerId
  label: string
  description: string
  category: 'st' | 'qingyu'
  /** 核心结构槽位：UI 不允许删除（可排序，qingyuSpatial/chatHistory 保持保护） */
  protected?: boolean
}

export const BUILTIN_MARKER_LIST: readonly BuiltinMarkerMeta[] = [
  { id: 'worldInfoBefore', label: '世界书（角色前）', description: '插入位置为角色设定之前的世界书条目', category: 'st' },
  { id: 'personaDescription', label: '用户人设', description: '当前激活的用户身份与描述', category: 'st' },
  { id: 'charDescription', label: '角色描述', description: '角色卡主描述（Description）', category: 'st' },
  { id: 'charPersonality', label: '角色性格', description: '角色卡性格特征（Personality）', category: 'st' },
  { id: 'scenario', label: '场景设定', description: '角色卡场景（遵循首轮/常驻场景策略）', category: 'st' },
  { id: 'worldInfoAfter', label: '世界书（角色后）', description: '插入位置为角色设定之后与末尾的世界书条目', category: 'st' },
  { id: 'dialogueExamples', label: '对话示例', description: '角色卡示例对话及前后挂接世界书', category: 'st' },
  { id: 'chatHistory', label: '历史对话', description: '裁剪后的近期对话历史、压缩摘要及深度插入目标', category: 'st', protected: true },
  { id: 'qingyuMemory', label: '轻语长记忆', description: '当前状态、关键事实与对话时间线（会话未开记忆时自动跳过）', category: 'qingyu' },
  { id: 'qingyuPostHistory', label: '角色后置指令', description: '角色卡 postHistoryInstructions（尊重 forbidOverrides）', category: 'qingyu' },
  { id: 'qingyuNarrativeMode', label: '轻语叙事模式', description: '代入式 / 全局叙事视角约束', category: 'qingyu' },
  { id: 'qingyuThoughtContract', label: '轻语心理描写契约', description: '<thought> 第一人称内心独白格式要求', category: 'qingyu' },
  { id: 'qingyuBodyFormat', label: '轻语弹性篇幅与排版', description: '本轮回应范围、字数软区间与中文正文结构约束', category: 'qingyu' },
  { id: 'qingyuSpatial', label: '轻语空间画板位置', description: '空间画板当前地点与参与规则（会话启用画板时自动兜底保护）', category: 'qingyu', protected: true },
] as const

export const BUILTIN_MARKER_META: Record<BuiltinPromptMarkerId, BuiltinMarkerMeta> =
  Object.fromEntries(BUILTIN_MARKER_LIST.map((m) => [m.id, m])) as Record<BuiltinPromptMarkerId, BuiltinMarkerMeta>

const VALID_MARKER_IDS = new Set<string>(BUILTIN_MARKER_LIST.map((m) => m.id))
const ST_STANDARD_MARKER_IDS = new Set<string>(
  BUILTIN_MARKER_LIST.filter((m) => m.category === 'st').map((m) => m.id),
)
const VALID_ROLES = new Set<PromptEntryRole>(['system', 'user', 'assistant'])
const VALID_TRIGGERS = new Set<PromptGenerationTrigger>([
  'normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet',
])
export const VALID_POST_PROCESSING_MODES = new Set<PromptPostProcessingMode>([
  'default', 'merge', 'semi_strict', 'strict', 'none',
])

const ST_BUILTIN_TEXT_NAMES: Record<string, string> = {
  main: '主提示词',
  nsfw: '辅助提示词',
  jailbreak: '后置指令',
  enhanceDefinitions: '定义增强',
}

const MAX_PROMPT_ENTRIES = 256
const MAX_FOREIGN_BYTES = 64 * 1024

/** ST 现代预设里已知且已被本适配器识别/消费的顶层键（不再列入 unsupportedFields 噪音） */
const ST_RECOGNIZED_TOP_KEYS = new Set([
  'name',
  'description',
  'prompts',
  'prompt_order',
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'max_context',
  'openai_max_context',
  'max_tokens',
  'openai_max_tokens',
  'main_prompt',
  'jailbreak_prompt',
  'assistant_prefill',
  'continue_prefill',
  'continue_nudge_prompt',
  'impersonation_prompt',
  'personality_format',
  'scenario_format',
  'wi_format',
  'prompt_post_processing',
  'squash_system_messages',
  'context_template',
  'group',
  'exampleDialogMode',
  'enableThoughtFormat',
  'responseLengthHint',
  // 元数据或兼容导出常见字段（不产生功能缺失）
  'chat_completion_source',
  'reverse_proxy',
  'proxy_password',
  'custom_url',
  'custom_include_body',
  'custom_exclude_body',
  'custom_include_headers',
])

// ===================== 条目归一化 =====================

export function isBuiltinMarkerId(id: string): id is BuiltinPromptMarkerId {
  return VALID_MARKER_IDS.has(id)
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

function normalizeInjectionPosition(raw: unknown): PromptInjectionPosition {
  if (raw === 1 || raw === '1' || raw === 'in_chat') return 'in_chat'
  return 'relative'
}

export function normalizePromptEntry(input: unknown, fallbackId: string): PromptEntry | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const raw = input as Record<string, unknown>

  const rawId = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : typeof raw.identifier === 'string' && raw.identifier.trim()
      ? raw.identifier.trim()
      : fallbackId
  const id = rawId.slice(0, 120)
  if (!id) return null

  const candidateMarkerId = typeof raw.markerId === 'string' && isBuiltinMarkerId(raw.markerId)
    ? raw.markerId
    : isBuiltinMarkerId(id)
      ? id
      : undefined
  const marker = raw.marker === true || Boolean(candidateMarkerId)

  const defaultName = candidateMarkerId
    ? BUILTIN_MARKER_META[candidateMarkerId].label
    : ST_BUILTIN_TEXT_NAMES[id] || id
  const name = (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : defaultName).slice(0, 120)

  const role: PromptEntryRole = typeof raw.role === 'string' && VALID_ROLES.has(raw.role as PromptEntryRole)
    ? (raw.role as PromptEntryRole)
    : 'system'

  const injectionPosition = normalizeInjectionPosition(
    raw.injectionPosition !== undefined ? raw.injectionPosition : raw.injection_position,
  )

  const entry: PromptEntry = {
    id,
    name,
    enabled: raw.enabled !== false,
    marker,
    ...(candidateMarkerId ? { markerId: candidateMarkerId } : {}),
    role,
    content: marker ? '' : (typeof raw.content === 'string' ? raw.content : ''),
    injectionPosition,
  }

  if (injectionPosition === 'in_chat') {
    const rawDepth = raw.injectionDepth !== undefined ? raw.injectionDepth : raw.injection_depth
    const rawOrder = raw.injectionOrder !== undefined ? raw.injectionOrder : raw.injection_order
    entry.injectionDepth = clampInt(rawDepth, 4, 0, 999)
    entry.injectionOrder = clampInt(rawOrder, 100, -100_000, 100_000)
  }

  const rawTriggers = raw.injectionTrigger !== undefined ? raw.injectionTrigger : raw.injection_trigger
  if (Array.isArray(rawTriggers)) {
    const valid = [...new Set(
      rawTriggers.filter((t): t is PromptGenerationTrigger =>
        typeof t === 'string' && VALID_TRIGGERS.has(t as PromptGenerationTrigger),
      ),
    )]
    if (valid.length > 0) entry.injectionTrigger = valid
  }

  if (raw.forbidOverrides === true || raw.forbid_overrides === true) {
    entry.forbidOverrides = true
  }
  if (raw.quickToggle === true) {
    entry.quickToggle = true
  }
  if (raw.source === 'builtin' || raw.source === 'custom' || raw.source === 'st_import') {
    entry.source = raw.source
  }

  return entry
}

export function normalizePromptEntries(input: unknown): PromptEntry[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const entries: PromptEntry[] = []
  for (let i = 0; i < input.length && entries.length < MAX_PROMPT_ENTRIES; i++) {
    const normalized = normalizePromptEntry(input[i], `entry-${i + 1}`)
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    entries.push(normalized)
  }
  return entries
}

export function normalizeAuxiliaryPrompts(input: unknown): PresetAuxiliaryPrompts | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const raw = input as Record<string, unknown>
  const out: PresetAuxiliaryPrompts = {}
  const keys: Array<keyof PresetAuxiliaryPrompts> = [
    'continueNudge', 'impersonation', 'personalityFormat', 'scenarioFormat', 'wiFormat',
  ]
  for (const key of keys) {
    if (typeof raw[key] === 'string' && raw[key].trim()) {
      out[key] = raw[key]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function sanitizeForeignObject(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  try {
    const serialized = JSON.stringify(input)
    if (!serialized || serialized === '{}') return undefined
    if (serialized.length > MAX_FOREIGN_BYTES) return undefined
    return JSON.parse(serialized) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export function createMarkerEntry(
  markerId: BuiltinPromptMarkerId,
  enabled = true,
  source: PromptEntry['source'] = 'builtin',
): PromptEntry {
  return {
    id: markerId,
    name: BUILTIN_MARKER_META[markerId].label,
    enabled,
    marker: true,
    markerId,
    role: 'system',
    content: '',
    injectionPosition: 'relative',
    source,
  }
}

// ===================== 扁平预设一键升级 =====================

/**
 * 将传统扁平预设无损升级为条目化编排预设：
 * - 保留原 systemPrompt / jailbreak 与所有采样设置；
 * - 按轻语自然顺序生成 ST 标准槽位 + 轻语原生协议槽位；
 * - 后续用户在编排视图中可自由开关、排序或增删自定义条目。
 */
export function upgradeFlatPresetToModular(preset: Preset): Preset {
  if (preset.promptMode === 'modular' && preset.promptEntries && preset.promptEntries.length > 0) {
    return preset
  }
  const hasJailbreak = Boolean(preset.jailbreak?.trim())
  const entries: PromptEntry[] = [
    {
      id: 'main',
      name: '主提示词',
      enabled: true,
      marker: false,
      role: 'system',
      content: preset.systemPrompt || '',
      injectionPosition: 'relative',
      source: 'builtin',
    },
    createMarkerEntry('worldInfoBefore', true, 'builtin'),
    createMarkerEntry('personaDescription', true, 'builtin'),
    createMarkerEntry('charDescription', true, 'builtin'),
    createMarkerEntry('charPersonality', true, 'builtin'),
    createMarkerEntry('scenario', true, 'builtin'),
    createMarkerEntry('worldInfoAfter', true, 'builtin'),
    createMarkerEntry('qingyuMemory', true, 'builtin'),
    createMarkerEntry('dialogueExamples', true, 'builtin'),
    createMarkerEntry('chatHistory', true, 'builtin'),
    createMarkerEntry('qingyuPostHistory', true, 'builtin'),
    {
      id: 'jailbreak',
      name: '后置指令',
      enabled: hasJailbreak,
      marker: false,
      role: 'system',
      content: preset.jailbreak || '',
      injectionPosition: 'relative',
      quickToggle: hasJailbreak || undefined,
      source: 'builtin',
    },
    createMarkerEntry('qingyuNarrativeMode', true, 'builtin'),
    createMarkerEntry('qingyuThoughtContract', preset.enableThoughtFormat !== false, 'builtin'),
    createMarkerEntry('qingyuBodyFormat', true, 'builtin'),
    createMarkerEntry('qingyuSpatial', true, 'builtin'),
  ]

  return {
    ...preset,
    promptMode: 'modular',
    promptEntries: entries,
    promptPostProcessing: preset.promptPostProcessing ?? 'merge',
  }
}

// ===================== ST 现代预设检测与导入 =====================

/** 检测是否为 SillyTavern 现代 Chat Completion Preset JSON */
export function detectStModernPreset(input: Record<string, unknown>): boolean {
  if (!Array.isArray(input.prompts) || input.prompts.length === 0) return false
  return input.prompts.some((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const obj = item as Record<string, unknown>
    return typeof obj.identifier === 'string'
      || typeof obj.content === 'string'
      || typeof obj.marker === 'boolean'
  })
}

interface ResolvedOrderSpec {
  items: Array<{ identifier: string; enabled?: boolean }>
  scope: number | 'array_fallback'
}

/**
 * 解析 ST prompt_order：
 * 1. 优先 character_id === 100001（ST 全局导出当前生效顺序）
 * 2. 其次取最后一个非空 order（社区特化导出）
 * 3. 若无有效 prompt_order，回退 prompts[] 数组自身顺序
 */
function resolveStPromptOrder(rawOrder: unknown): ResolvedOrderSpec | null {
  if (!Array.isArray(rawOrder) || rawOrder.length === 0) return null

  const candidates: Array<{ characterId: number; order: Array<{ identifier: string; enabled?: boolean }> }> = []
  for (const item of rawOrder) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (!Array.isArray(rec.order) || rec.order.length === 0) continue
    const parsedOrder: Array<{ identifier: string; enabled?: boolean }> = []
    for (const entry of rec.order) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const o = entry as Record<string, unknown>
      if (typeof o.identifier !== 'string' || !o.identifier.trim()) continue
      parsedOrder.push({
        identifier: o.identifier.trim(),
        ...(typeof o.enabled === 'boolean' ? { enabled: o.enabled } : {}),
      })
    }
    if (parsedOrder.length > 0) {
      const charId = typeof rec.character_id === 'number' && Number.isFinite(rec.character_id)
        ? rec.character_id
        : -1
      candidates.push({ characterId: charId, order: parsedOrder })
    }
  }
  if (candidates.length === 0) return null

  const preferred = candidates.find((c) => c.characterId === 100001)
    ?? candidates[candidates.length - 1]
  return {
    items: preferred.order,
    scope: preferred.characterId >= 0 ? preferred.characterId : 'array_fallback',
  }
}

function mapStPostProcessing(raw: Record<string, unknown>): PromptPostProcessingMode {
  const mode = typeof raw.prompt_post_processing === 'string'
    ? raw.prompt_post_processing.toLowerCase()
    : ''
  if (mode === 'none') return 'none'
  if (mode === 'merge' || mode === 'merge_tools') return 'merge'
  if (mode === 'semi' || mode === 'semi_tools') return 'semi_strict'
  if (mode === 'strict' || mode === 'strict_tools') return 'strict'
  if (raw.squash_system_messages === true) return 'merge'
  // K3：ST 现代预设默认使用 merge，保留历史中/尾部 system 在 Claude/Gemini 的位置语义
  return 'merge'
}

function insertBeforeOrAppend(
  entries: PromptEntry[],
  targetMarkerId: BuiltinPromptMarkerId,
  toInsert: PromptEntry,
): void {
  if (entries.some((e) => e.id === toInsert.id || e.markerId === toInsert.markerId)) return
  const idx = entries.findIndex((e) => e.id === targetMarkerId || e.markerId === targetMarkerId)
  if (idx >= 0) entries.splice(idx, 0, toInsert)
  else entries.push(toInsert)
}

function insertAfterOrAppend(
  entries: PromptEntry[],
  targetMarkerId: BuiltinPromptMarkerId,
  toInsert: PromptEntry,
): void {
  if (entries.some((e) => e.id === toInsert.id || e.markerId === toInsert.markerId)) return
  const idx = entries.findIndex((e) => e.id === targetMarkerId || e.markerId === targetMarkerId)
  if (idx >= 0) entries.splice(idx + 1, 0, toInsert)
  else entries.push(toInsert)
}

/**
 * 导入 SillyTavern 现代 Chat Completion Preset JSON。
 * - K1：maxTokens 默认置 0 沿用轻语动态预算，并在 notices 中提示原上限；
 * - K2：自动补齐轻语原生槽位，但 qingyuBodyFormat 与 qingyuThoughtContract 默认关闭以防与预设冲突；
 * - K3：promptPostProcessing 默认 'merge'，保留历史后 system 条目位置语义；
 * - 往返保真：未映射顶层字段受控保留至 foreign（≤ 64KB）。
 */
export function importStModernPreset(
  raw: Record<string, unknown>,
  options: { id: string; fallbackName: string },
  normalizeFinalPreset: (input: unknown) => Preset,
): PresetImportResult {
  const notices: string[] = []
  const rawPrompts = Array.isArray(raw.prompts) ? raw.prompts : []

  // 建立 identifier → 原始条目映射
  const promptMap = new Map<string, Record<string, unknown>>()
  const promptIdsInOrder: string[] = []
  for (let i = 0; i < rawPrompts.length; i++) {
    const item = rawPrompts[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.identifier === 'string' && rec.identifier.trim()
      ? rec.identifier.trim()
      : `st-entry-${i + 1}`
    if (!promptMap.has(id)) {
      promptMap.set(id, { ...rec, identifier: id })
      promptIdsInOrder.push(id)
    }
  }

  const resolvedOrder = resolveStPromptOrder(raw.prompt_order)
  const orderedEntries: PromptEntry[] = []
  const placed = new Set<string>()

  const pushMapped = (id: string, enabledOverride?: boolean) => {
    if (placed.has(id) || orderedEntries.length >= MAX_PROMPT_ENTRIES) return
    const src = promptMap.get(id)
    if (!src) {
      // prompt_order 提及了标准 Marker 但 prompts[] 未声明，自动补全槽位
      if (ST_STANDARD_MARKER_IDS.has(id)) {
        placed.add(id)
        orderedEntries.push(
          createMarkerEntry(id as BuiltinPromptMarkerId, enabledOverride ?? true, 'st_import'),
        )
      }
      return
    }
    const enabled = enabledOverride !== undefined
      ? enabledOverride
      : (typeof src.enabled === 'boolean' ? src.enabled : true)
    const normalized = normalizePromptEntry(
      { ...src, id, enabled, source: 'st_import' },
      id,
    )
    if (!normalized) return
    placed.add(id)
    orderedEntries.push(normalized)
  }

  if (resolvedOrder) {
    for (const item of resolvedOrder.items) {
      pushMapped(item.identifier, item.enabled)
    }
    // 未出现在 prompt_order 的孤立条目追加至末尾并默认关闭（不丢数据）
    for (const id of promptIdsInOrder) {
      if (!placed.has(id)) pushMapped(id, false)
    }
  } else {
    for (const id of promptIdsInOrder) {
      pushMapped(id)
    }
  }

  // 兜底：若导入预设未包含 chatHistory 槽位，补在末尾以免丢失对话历史
  if (!orderedEntries.some((e) => e.markerId === 'chatHistory')) {
    orderedEntries.push(createMarkerEntry('chatHistory', true, 'builtin'))
    notices.push('原预设未声明对话历史槽位，已自动补充「历史对话」')
  }

  // 补齐轻语原生协议槽位（K2：正文格式与心理描写契约默认关闭以防冲突）
  insertBeforeOrAppend(orderedEntries, 'chatHistory', createMarkerEntry('qingyuMemory', true, 'builtin'))
  insertAfterOrAppend(orderedEntries, 'chatHistory', createMarkerEntry('qingyuPostHistory', true, 'builtin'))
  if (!orderedEntries.some((e) => e.markerId === 'qingyuNarrativeMode')) {
    orderedEntries.push(createMarkerEntry('qingyuNarrativeMode', true, 'builtin'))
  }
  if (!orderedEntries.some((e) => e.markerId === 'qingyuThoughtContract')) {
    orderedEntries.push(createMarkerEntry('qingyuThoughtContract', false, 'builtin'))
  }
  if (!orderedEntries.some((e) => e.markerId === 'qingyuBodyFormat')) {
    orderedEntries.push(createMarkerEntry('qingyuBodyFormat', false, 'builtin'))
  }
  if (!orderedEntries.some((e) => e.markerId === 'qingyuSpatial')) {
    orderedEntries.push(createMarkerEntry('qingyuSpatial', true, 'builtin'))
  }
  notices.push('已自动关闭轻语默认正文格式与心理描写契约，避免与 ST 预设自带格式规则冲突（可在条目列表中随时开启）')

  // 提取冗余摘要字段（用于列表体量描述与旧代码回退）
  const mainEntry = orderedEntries.find((e) => !e.marker && e.id === 'main')
  const jailbreakEntry = orderedEntries.find((e) => !e.marker && e.id === 'jailbreak')

  // K1：openai_max_tokens / max_tokens 转为自动预算 0，并告知原上限
  const rawMaxTok = raw.openai_max_tokens ?? raw.max_tokens
  const parsedMaxTok = typeof rawMaxTok === 'number' ? rawMaxTok : Number(rawMaxTok)
  let originalMaxTokens: number | undefined
  if (Number.isFinite(parsedMaxTok) && parsedMaxTok > 0) {
    originalMaxTokens = Math.round(parsedMaxTok)
    notices.push(`已沿用轻语自动输出预算（原预设上限 ${originalMaxTokens} tokens，如需硬上限可在高级参数中填写）`)
  }

  const rawMaxCtx = raw.openai_max_context ?? raw.max_context ?? raw.maxContext
  const assistantPrefill = typeof raw.assistant_prefill === 'string' && raw.assistant_prefill.length > 0
    ? raw.assistant_prefill
    : ''

  const auxiliaryPrompts = normalizeAuxiliaryPrompts({
    continueNudge: raw.continue_nudge_prompt,
    impersonation: raw.impersonation_prompt,
    personalityFormat: raw.personality_format,
    scenarioFormat: raw.scenario_format,
    wiFormat: raw.wi_format,
  })

  // 收集未支持的顶层字段，并受控保留至 foreign 以支持无损回导
  const unsupportedFields: string[] = []
  const foreignBag: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) {
    if (ST_RECOGNIZED_TOP_KEYS.has(key)) continue
    unsupportedFields.push(key)
    foreignBag[key] = raw[key]
  }
  unsupportedFields.sort((a, b) => a.localeCompare(b))
  const foreign = sanitizeForeignObject(foreignBag)

  const importedName = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim()
    : options.fallbackName.trim()

  const candidate: Record<string, unknown> = {
    id: options.id,
    name: importedName || '导入预设',
    description: typeof raw.description === 'string' ? raw.description : '',
    systemPrompt: mainEntry?.content ?? (typeof raw.main_prompt === 'string' ? raw.main_prompt : ''),
    jailbreak: jailbreakEntry?.content ?? (typeof raw.jailbreak_prompt === 'string' ? raw.jailbreak_prompt : ''),
    maxContext: rawMaxCtx ?? 0,
    temperature: raw.temperature ?? 0.8,
    topP: raw.top_p ?? raw.topP ?? 0.95,
    maxTokens: 0, // K1：默认沿用动态预算
    frequencyPenalty: raw.frequency_penalty ?? raw.frequencyPenalty ?? 0,
    presencePenalty: raw.presence_penalty ?? raw.presencePenalty ?? 0,
    isBuiltin: false,
    responseLengthHint: raw.responseLengthHint ?? 'auto',
    enableThoughtFormat: false, // K2：避免与预设自带 CoT/思考标签冲突
    promptMode: 'modular',
    promptEntries: orderedEntries,
    ...(assistantPrefill ? { assistantPrefill } : {}),
    promptPostProcessing: mapStPostProcessing(raw),
    ...(auxiliaryPrompts ? { auxiliaryPrompts } : {}),
    sourceFormat: 'sillytavern',
    ...(foreign ? { foreign } : {}),
  }
  if (typeof raw.context_template === 'string' && raw.context_template.trim()) {
    candidate.contextTemplate = raw.context_template.trim()
  }
  if (typeof raw.group === 'string' && raw.group.trim()) {
    candidate.group = raw.group.trim()
  }

  const preset = normalizeFinalPreset(candidate)
  const finalEntries = preset.promptEntries ?? []
  const stUserEntries = finalEntries.filter((e) => !e.marker || ST_STANDARD_MARKER_IDS.has(e.id))
  const summary: PresetImportSummary = {
    totalEntries: stUserEntries.length,
    enabledEntries: stUserEntries.filter((e) => e.enabled).length,
    inChatEntries: finalEntries.filter((e) => e.injectionPosition === 'in_chat').length,
    hasAssistantPrefill: Boolean(preset.assistantPrefill),
    matchedOrderScope: resolvedOrder ? resolvedOrder.scope : 'array_fallback',
    ...(originalMaxTokens !== undefined ? { originalMaxTokens } : {}),
    notices,
  }

  return {
    preset,
    sourceFormat: 'sillytavern',
    unsupportedFields,
    summary,
  }
}

// ===================== 反向导出为 ST Chat Completion Preset =====================

function mapPostProcessingToSt(mode?: PromptPostProcessingMode): string {
  switch (mode) {
    case 'none': return 'none'
    case 'semi_strict': return 'semi'
    case 'strict': return 'strict'
    case 'merge':
    case 'default':
    default:
      return 'merge'
  }
}

/**
 * 将轻语预设（扁平或条目化）导出为 SillyTavern Chat Completion Preset JSON。
 * 过滤仅轻语内部使用的动态槽位（qingyu*），保留所有标准 ST Marker 与静态自定义条目，
 * 并合并 foreign 中保留的原始 ST 扩展参数。
 */
export function exportPresetToSillyTavern(preset: Preset): Record<string, unknown> {
  const modular = preset.promptMode === 'modular' && preset.promptEntries?.length
    ? preset
    : upgradeFlatPresetToModular(preset)

  const exportableEntries = (modular.promptEntries ?? []).filter(
    (entry) => !entry.marker || !entry.markerId || ST_STANDARD_MARKER_IDS.has(entry.markerId),
  )

  const prompts = exportableEntries.map((entry) => {
    const isStSystemBuiltin = entry.marker || entry.id === 'main' || entry.id === 'nsfw'
      || entry.id === 'jailbreak' || entry.id === 'enhanceDefinitions'
    return {
      identifier: entry.id,
      name: entry.name,
      system_prompt: isStSystemBuiltin,
      enabled: entry.enabled,
      marker: entry.marker,
      role: entry.role,
      content: entry.marker ? '' : entry.content,
      injection_position: entry.injectionPosition === 'in_chat' ? 1 : 0,
      injection_depth: entry.injectionPosition === 'in_chat' ? (entry.injectionDepth ?? 4) : 4,
      injection_order: entry.injectionPosition === 'in_chat' ? (entry.injectionOrder ?? 100) : 100,
      ...(entry.injectionTrigger?.length ? { injection_trigger: entry.injectionTrigger } : {}),
      ...(entry.forbidOverrides ? { forbid_overrides: true } : {}),
    }
  })

  const order = exportableEntries.map((entry) => ({
    identifier: entry.id,
    enabled: entry.enabled,
  }))

  const base: Record<string, unknown> = {
    ...(modular.foreign ?? {}),
    name: modular.name,
    temperature: modular.temperature,
    top_p: modular.topP,
    frequency_penalty: modular.frequencyPenalty,
    presence_penalty: modular.presencePenalty,
    ...(modular.maxContext > 0 ? { openai_max_context: modular.maxContext } : {}),
    ...(modular.maxTokens > 0 ? { openai_max_tokens: modular.maxTokens } : {}),
    assistant_prefill: modular.assistantPrefill ?? '',
    prompt_post_processing: mapPostProcessingToSt(modular.promptPostProcessing),
    prompts,
    prompt_order: [
      {
        character_id: 100001,
        order,
      },
    ],
  }

  if (modular.auxiliaryPrompts?.continueNudge) {
    base.continue_nudge_prompt = modular.auxiliaryPrompts.continueNudge
  }
  if (modular.auxiliaryPrompts?.impersonation) {
    base.impersonation_prompt = modular.auxiliaryPrompts.impersonation
  }
  if (modular.auxiliaryPrompts?.personalityFormat) {
    base.personality_format = modular.auxiliaryPrompts.personalityFormat
  }
  if (modular.auxiliaryPrompts?.scenarioFormat) {
    base.scenario_format = modular.auxiliaryPrompts.scenarioFormat
  }
  if (modular.auxiliaryPrompts?.wiFormat) {
    base.wi_format = modular.auxiliaryPrompts.wiFormat
  }

  return base
}
