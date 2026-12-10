import type { Preset, PresetImportResult, PresetPromptMode, PromptPostProcessingMode, ResponseLengthMode } from './types'
import {
  VALID_POST_PROCESSING_MODES,
  detectStModernPreset,
  importStModernPreset,
  normalizeAuxiliaryPrompts,
  normalizePromptEntries,
  sanitizeForeignObject,
} from './stPresetAdapter'

export {
  BUILTIN_MARKER_LIST,
  BUILTIN_MARKER_META,
  createMarkerEntry,
  detectStModernPreset,
  exportPresetToSillyTavern,
  isBuiltinMarkerId,
  normalizePromptEntries,
  normalizePromptEntry,
  upgradeFlatPresetToModular,
} from './stPresetAdapter'

const VALID_EXAMPLE_MODES = new Set(['always', 'first_turn', 'off'])

const VALID_RESPONSE_LENGTH_HINTS = new Set(['auto', 'brief', 'balanced', 'detailed'])

const VALID_PROMPT_MODES = new Set<PresetPromptMode>(['flat', 'modular'])

const VALID_SOURCE_FORMATS = new Set(['qingyu', 'standard', 'sillytavern'])

/** W10：旧快捷 maxTokens 只用于补篇幅偏好；原正数本身仍作为用户硬上限保留。 */
function inferLegacyResponseLength(maxTokens: number): ResponseLengthMode {
  if (maxTokens <= 0) return 'auto'
  if (maxTokens <= 768) return 'brief'
  if (maxTokens <= 1536) return 'balanced'
  return 'detailed'
}

const NATIVE_PRESET_FIELDS = new Set([
  'id', 'name', 'description', 'systemPrompt', 'jailbreak',
  'maxContext', 'temperature', 'topP', 'maxTokens', 'responseLengthHint',
  'frequencyPenalty', 'presencePenalty', 'isBuiltin',
  'contextTemplate', 'group', 'exampleDialogMode', 'enableThoughtFormat',
  'promptMode', 'promptEntries', 'assistantPrefill', 'skipPrefillOnContinue',
  'promptPostProcessing', 'auxiliaryPrompts', 'sourceFormat', 'foreign',
])

const STANDARD_FIELD_MAP: Record<string, keyof Preset> = {
  main_prompt: 'systemPrompt',
  jailbreak_prompt: 'jailbreak',
  max_context: 'maxContext',
  top_p: 'topP',
  max_tokens: 'maxTokens',
  frequency_penalty: 'frequencyPenalty',
  presence_penalty: 'presencePenalty',
  context_template: 'contextTemplate',
  assistant_prefill: 'assistantPrefill',
}

function finiteNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * Normalize untrusted imported/IPC preset data before it is persisted.
 * Keeps old preset files compatible while preventing invalid values from
 * reaching provider adapters.
 *
 * 约定（content-io golden 契约）：扁平旧预设不包含条目编排字段时一律不补发新键，
 * 确保既有 payload 与 contentHash 字节级不变。
 */
export function normalizePreset(input: unknown): Preset {
  if (!input || typeof input !== 'object') throw new Error('预设格式无效')
  const raw = input as Record<string, unknown>
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!id) throw new Error('预设 ID 不能为空')
  if (!name) throw new Error('预设名称不能为空')

  const preset: Preset = {
    id,
    name: name.slice(0, 100),
    description: typeof raw.description === 'string' ? raw.description : '',
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
    jailbreak: typeof raw.jailbreak === 'string' ? raw.jailbreak : '',
    maxContext: Math.round(finiteNumber(raw.maxContext, 0, 0, 2_000_000)),
    temperature: finiteNumber(raw.temperature, 0.8, 0, 2),
    topP: finiteNumber(raw.topP, 0.95, 0.01, 1),
    // 0 = 自动动态预算；正数 = 用户明确设置的严格硬上限。
    maxTokens: Math.round(finiteNumber(raw.maxTokens, 0, 0, 262_144)),
    frequencyPenalty: finiteNumber(raw.frequencyPenalty, 0, -2, 2),
    presencePenalty: finiteNumber(raw.presencePenalty, 0, -2, 2),
    isBuiltin: raw.isBuiltin === true,
  }

  if (typeof raw.contextTemplate === 'string' && raw.contextTemplate.trim()) {
    preset.contextTemplate = raw.contextTemplate.trim()
  }
  if (typeof raw.group === 'string' && raw.group.trim()) {
    preset.group = raw.group.trim().slice(0, 50)
  }
  if (typeof raw.exampleDialogMode === 'string' && VALID_EXAMPLE_MODES.has(raw.exampleDialogMode)) {
    preset.exampleDialogMode = raw.exampleDialogMode as Preset['exampleDialogMode']
  }
  if (typeof raw.enableThoughtFormat === 'boolean') {
    preset.enableThoughtFormat = raw.enableThoughtFormat
  }
  // 篇幅提示：合法值透传；只有可识别的内置旧预设才把历史快捷值映射为篇幅偏好。
  // 用户保存/导入的旧预设缺字段时按 auto 处理，避免把自定义硬上限误判成篇幅意图；
  // 无论哪种来源，maxTokens 正数都完整保留为严格硬上限。
  preset.responseLengthHint = typeof raw.responseLengthHint === 'string'
    && VALID_RESPONSE_LENGTH_HINTS.has(raw.responseLengthHint)
    ? raw.responseLengthHint as ResponseLengthMode
    : preset.isBuiltin
      ? inferLegacyResponseLength(preset.maxTokens)
      : 'auto'

  // 条目化编排扩展字段（仅存在有效值时下发，保持旧扁平预设 payload 不变）
  const normalizedEntries = normalizePromptEntries(raw.promptEntries)
  if (raw.promptMode === 'modular' || (raw.promptMode === undefined && normalizedEntries.length > 0)) {
    preset.promptMode = 'modular'
    if (normalizedEntries.length > 0) {
      preset.promptEntries = normalizedEntries
    }
  } else if (typeof raw.promptMode === 'string' && VALID_PROMPT_MODES.has(raw.promptMode as PresetPromptMode)) {
    // 显式 flat 无需额外发键，仅当已有条目需要保留时才留 entries
    if (normalizedEntries.length > 0) {
      preset.promptMode = 'flat'
      preset.promptEntries = normalizedEntries
    }
  }

  if (typeof raw.assistantPrefill === 'string' && raw.assistantPrefill.length > 0) {
    preset.assistantPrefill = raw.assistantPrefill
  }
  if (typeof raw.skipPrefillOnContinue === 'boolean') {
    preset.skipPrefillOnContinue = raw.skipPrefillOnContinue
  }
  if (
    typeof raw.promptPostProcessing === 'string'
    && VALID_POST_PROCESSING_MODES.has(raw.promptPostProcessing as PromptPostProcessingMode)
  ) {
    preset.promptPostProcessing = raw.promptPostProcessing as PromptPostProcessingMode
  }
  const aux = normalizeAuxiliaryPrompts(raw.auxiliaryPrompts)
  if (aux) {
    preset.auxiliaryPrompts = aux
  }
  if (typeof raw.sourceFormat === 'string' && VALID_SOURCE_FORMATS.has(raw.sourceFormat)) {
    preset.sourceFormat = raw.sourceFormat as Preset['sourceFormat']
  }
  const foreign = sanitizeForeignObject(raw.foreign)
  if (foreign) {
    preset.foreign = foreign
  }

  return preset
}

/**
 * Convert imported preset JSON into QingYu's native shape before normalization.
 * - Detects SillyTavern modern Chat Completion Presets (`prompts[]` + `prompt_order[]`) first;
 * - Otherwise preserves existing QingYu native & legacy snake_case mapping with zero regression.
 */
export function normalizeImportedPreset(
  input: unknown,
  options: { id: string; fallbackName: string },
): PresetImportResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('预设格式无效')
  }

  const raw = input as Record<string, unknown>

  // 1. 轻语原生条目化预设（含 promptEntries）优先直走原生路径
  const isNativeModular = raw.promptMode === 'modular' || Array.isArray(raw.promptEntries)

  // 2. SillyTavern 现代 Chat Completion Preset（prompts[] + prompt_order[]）
  if (!isNativeModular && detectStModernPreset(raw)) {
    return importStModernPreset(raw, options, normalizePreset)
  }

  const converted: Record<string, unknown> = { ...raw }
  let mappedStandardField = false

  for (const [sourceField, targetField] of Object.entries(STANDARD_FIELD_MAP)) {
    if (!Object.prototype.hasOwnProperty.call(raw, sourceField)) continue
    mappedStandardField = true
    if (converted[targetField] === undefined) converted[targetField] = raw[sourceField]
  }

  const importedName = typeof raw.name === 'string' ? raw.name.trim() : ''
  converted.id = options.id
  converted.name = importedName || options.fallbackName.trim()
  converted.isBuiltin = false

  const recognizedFields = new Set([...NATIVE_PRESET_FIELDS, ...Object.keys(STANDARD_FIELD_MAP)])
  const unsupportedFields = Object.keys(raw)
    .filter((field) => !recognizedFields.has(field))
    .sort((a, b) => a.localeCompare(b))

  const preset = normalizePreset(converted)
  if (preset.promptMode === 'modular') {
    const entries = preset.promptEntries ?? []
    return {
      preset,
      sourceFormat: 'qingyu',
      unsupportedFields,
      summary: {
        totalEntries: entries.length,
        enabledEntries: entries.filter((e) => e.enabled).length,
        inChatEntries: entries.filter((e) => e.injectionPosition === 'in_chat').length,
        hasAssistantPrefill: Boolean(preset.assistantPrefill),
        notices: [],
      },
    }
  }

  return {
    preset,
    sourceFormat: mappedStandardField ? 'standard' : 'qingyu',
    unsupportedFields,
  }
}
