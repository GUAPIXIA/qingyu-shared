/**
 * 条目化 Prompt 编排引擎（纯函数，无 Electron / React 依赖）
 *
 * 职责：
 * 1. 单聊完整编排（`composeModularSingleChat`）：按 `Preset.promptEntries` 的
 *    relative 顺序与 `in_chat @ depth` 深度注入规则组装上下文，完整衔接既有
 *    世界书、长记忆、空间画板、动态预算历史裁剪与跨供应商转换；
 * 2. 群聊分桶提取（`extractModularPromptBuckets`）：将条目化预设静态项按
 *    chatHistory 前 / 对话内深度 / chatHistory 后三段导出，供群聊在不破坏
 *    成员名单、共同场景与轮转规则的前提下复用同一套 ST 预设。
 */
import type {
  BuiltinPromptMarkerId,
  Character,
  Preset,
  PromptDebugSource,
  PromptEntry,
  PromptGenerationTrigger,
} from '../types'
import type { ContextMessage } from './chatTypes'
import { applyDepthInserts, type DepthInsertItem } from './contextShared'
import { expandMacros, type MacroContext } from './macros'
import { replaceVariables } from './variables'
import { estimateTokens } from './tokenCounter'

export type ModularGenerationType = PromptGenerationTrigger

/** 判断一条 PromptEntry 在当前生成类型下是否应激活 */
export function matchesPromptTrigger(
  entry: Pick<PromptEntry, 'enabled' | 'injectionTrigger'>,
  generationType: ModularGenerationType,
): boolean {
  if (!entry.enabled) return false
  if (!entry.injectionTrigger || entry.injectionTrigger.length === 0) return true
  return entry.injectionTrigger.includes(generationType)
}

/** 按模板包装字段（支持 ST 风格的 {{personality}}/{{scenario}}/{0} 占位符） */
export function formatWithAuxiliaryTemplate(
  value: string,
  template: string | undefined,
  placeholderKey: 'personality' | 'scenario' | 'wi',
  fallbackPrefix?: string,
): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (template && template.trim()) {
    const t = template
    if (placeholderKey === 'wi') {
      return t.includes('{0}') ? t.replace(/\{0\}/g, trimmed) : `${t}\n${trimmed}`
    }
    const token = `{{${placeholderKey}}}`
    if (t.includes(token)) return t.replace(new RegExp(`\\{\\{${placeholderKey}\\}\\}`, 'gi'), trimmed)
    if (t.includes('{0}')) return t.replace(/\{0\}/g, trimmed)
    return `${t}\n${trimmed}`
  }
  return fallbackPrefix ? `${fallbackPrefix}${trimmed}` : trimmed
}

/** 判断预设是否激活了条目化编排 */
export function isModularPreset(preset: Preset | null | undefined): preset is Preset & { promptEntries: PromptEntry[] } {
  return Boolean(
    preset
    && preset.promptMode === 'modular'
    && Array.isArray(preset.promptEntries)
    && preset.promptEntries.length > 0,
  )
}

/** 检查条目化预设是否启用了某个轻语内置槽位 */
export function isModularMarkerEnabled(
  preset: Preset | null | undefined,
  markerId: BuiltinPromptMarkerId,
  fallback: boolean,
): boolean {
  if (!isModularPreset(preset)) return fallback
  const found = preset.promptEntries.find((e) => e.marker && (e.markerId === markerId || e.id === markerId))
  if (!found) return fallback
  return found.enabled
}

/** 构造已展开变量的单条静态文本 */
function renderEntryText(
  rawText: string,
  userName: string,
  charName: string,
  macroCtx: MacroContext,
): string {
  if (!rawText) return ''
  const withVars = replaceVariables(rawText, userName, charName)
  return expandMacros(withVars, macroCtx)
}

// ===================== 单聊条目化编排 =====================

export interface ModularSlotPayloads {
  worldInfoBefore: string[]
  personaDescription: string
  charDescription: string
  charPersonality: string
  scenario: string
  worldInfoAfter: string[]
  dialogueExamples: string[]
  qingyuMemory: string
  qingyuPostHistory: string
  qingyuNarrativeMode: string
  qingyuThoughtContract: string
  qingyuBodyFormat: string
  qingyuSpatial: string
}

export interface ModularPlanPreparationInput {
  preset: Preset & { promptEntries: PromptEntry[] }
  character: Character
  userName: string
  charName: string
  generationType: ModularGenerationType
  continuation: boolean
  macroCtx: MacroContext
  slots: ModularSlotPayloads
  /** 角色卡 authorNote（position='top' 紧跟头部；middle/bottom 走深度插入） */
  authorNoteTopTexts: string[]
  authorNoteMiddleOrBottom?: { content: string; depth: number; order: number } | null
  lorebookAtDepth: DepthInsertItem[]
  lorebookAuthorsNoteBottom: string[]
  defaultContinuationInstruction: string
  model: string
}

export interface PreparedModularSegment {
  /** chatHistory 槽位之前的全部消息 */
  beforeHistory: ContextMessage[]
  /** chatHistory 槽位之后的全部消息（不含续写指令与末尾 prefill） */
  afterHistory: ContextMessage[]
  /** 合并后的深度插入项（世界书 at_depth + 作者注 + 预设 in_chat 条目） */
  depthInserts: DepthInsertItem[]
  /** 续写指令（仅 continuation=true 时非空） */
  continuationMessage: ContextMessage | null
  /** 最终启用的回复预填消息（skipPrefillOnContinue 或空串时为 null） */
  prefillMessage: ContextMessage | null
  /** 已展开的非空 prefill 正文（供流式层与正文落盘拼接） */
  appliedPrefill: string | undefined
  /** 除历史消息正文外的固定上下文估算 Token（供 cropHistory 计算剩余预算） */
  fixedTokens: number
}

function materializeMarkerMessages(
  entry: PromptEntry,
  slots: ModularSlotPayloads,
  macroCtx: MacroContext,
  userName: string,
  charName: string,
): ContextMessage[] {
  const markerId = entry.markerId
  if (!markerId || markerId === 'chatHistory') return []

  const makeMsg = (content: string, kind: PromptDebugSource['kind'] = 'marker'): ContextMessage => ({
    role: entry.role,
    content: expandMacros(content, macroCtx),
    keepSeparate: true,
    debugSource: { kind, id: entry.id, label: `槽位：${entry.name}` },
  })

  switch (markerId) {
    case 'worldInfoBefore':
      return slots.worldInfoBefore
        .filter((s) => s.trim().length > 0)
        .map((s) => makeMsg(s, 'lorebook'))
    case 'personaDescription':
      return slots.personaDescription.trim() ? [makeMsg(slots.personaDescription)] : []
    case 'charDescription':
      return slots.charDescription.trim() ? [makeMsg(slots.charDescription)] : []
    case 'charPersonality':
      return slots.charPersonality.trim() ? [makeMsg(slots.charPersonality)] : []
    case 'scenario':
      return slots.scenario.trim() ? [makeMsg(slots.scenario)] : []
    case 'worldInfoAfter':
      return slots.worldInfoAfter
        .filter((s) => s.trim().length > 0)
        .map((s) => makeMsg(s, 'lorebook'))
    case 'dialogueExamples':
      return slots.dialogueExamples
        .filter((s) => s.trim().length > 0)
        .map((s) => makeMsg(s))
    case 'qingyuMemory':
      return slots.qingyuMemory.trim() ? [makeMsg(slots.qingyuMemory, 'protocol')] : []
    case 'qingyuPostHistory':
      return slots.qingyuPostHistory.trim()
        ? [makeMsg(replaceVariables(slots.qingyuPostHistory, userName, charName), 'protocol')]
        : []
    case 'qingyuNarrativeMode':
      return slots.qingyuNarrativeMode.trim() ? [makeMsg(slots.qingyuNarrativeMode, 'protocol')] : []
    case 'qingyuThoughtContract':
      return slots.qingyuThoughtContract.trim() ? [makeMsg(slots.qingyuThoughtContract, 'protocol')] : []
    case 'qingyuBodyFormat':
      return slots.qingyuBodyFormat.trim() ? [makeMsg(slots.qingyuBodyFormat, 'protocol')] : []
    case 'qingyuSpatial':
      return slots.qingyuSpatial.trim() ? [makeMsg(slots.qingyuSpatial, 'protocol')] : []
    default:
      return []
  }
}

/**
 * 第一阶段：按条目顺序物化除 chatHistory 外的全部段、深度项与 Prefill，
 * 产出精确 `fixedTokens` 供既有 `cropHistory` 裁剪历史。
 */
export function prepareModularSegments(input: ModularPlanPreparationInput): PreparedModularSegment {
  const {
    preset,
    character,
    userName,
    charName,
    generationType,
    continuation,
    slots,
    model,
  } = input

  // 单次请求内共享变量表（按顺序在 relative → in_chat → prefill 间传递）
  const sharedVars = input.macroCtx.vars ?? new Map<string, string>()
  const macroCtx: MacroContext = { ...input.macroCtx, vars: sharedVars }

  const relativeEntries = preset.promptEntries.filter((e) => e.injectionPosition !== 'in_chat')
  const inChatEntries = preset.promptEntries.filter(
    (e) => e.injectionPosition === 'in_chat' && !e.marker && matchesPromptTrigger(e, generationType),
  )

  const hasExplicitPostHistoryMarker = relativeEntries.some(
    (e) => e.enabled && e.marker && e.markerId === 'qingyuPostHistory',
  )

  const beforeHistory: ContextMessage[] = []
  const afterHistory: ContextMessage[] = []
  let seenChatHistory = false
  let injectedSpatial = false

  for (const entry of relativeEntries) {
    if (entry.marker && entry.markerId === 'chatHistory') {
      seenChatHistory = true
      continue
    }
    if (!matchesPromptTrigger(entry, generationType)) {
      // 空间护栏：即使用户把 qingyuSpatial 关掉，会话激活空间画板时下方兜底仍会保证注入
      continue
    }

    const bucket = seenChatHistory ? afterHistory : beforeHistory

    if (entry.marker) {
      if (entry.markerId === 'qingyuSpatial' && slots.qingyuSpatial.trim()) {
        injectedSpatial = true
      }
      const msgs = materializeMarkerMessages(entry, slots, macroCtx, userName, charName)
      bucket.push(...msgs)
      continue
    }

    // 静态提示词条目：处理 ST 标准 main / jailbreak 与角色卡覆盖逻辑
    let rawContent = entry.content
    if (entry.id === 'main' && !entry.forbidOverrides && character.systemPrompt?.trim()) {
      rawContent = character.systemPrompt
    } else if (
      entry.id === 'jailbreak'
      && !entry.forbidOverrides
      && !hasExplicitPostHistoryMarker
      && character.postHistoryInstructions?.trim()
    ) {
      rawContent = character.postHistoryInstructions
    }

    const rendered = renderEntryText(rawContent, userName, charName, macroCtx)
    if (!rendered.trim()) continue
    bucket.push({
      role: entry.role,
      content: rendered,
      keepSeparate: true,
      debugSource: {
        kind: 'preset_entry',
        id: entry.id,
        label: `预设：${entry.name}`,
      },
    })
  }

  // 头部 authorNoteTop / 世界书 authorsNoteTop：追加到 chatHistory 之前
  for (const text of input.authorNoteTopTexts) {
    if (!text.trim()) continue
    beforeHistory.push({
      role: 'system',
      content: text,
      keepSeparate: true,
      debugSource: { kind: 'author_note', id: 'author-note-top', label: '作者注释（顶部）' },
    })
  }

  // 空间画板强制护栏：会话开启了空间位置但编排表缺失或禁用了 qingyuSpatial 槽位时，仍在尾部兜底注入
  if (slots.qingyuSpatial.trim() && !injectedSpatial) {
    afterHistory.push({
      role: 'system',
      content: slots.qingyuSpatial,
      keepSeparate: true,
      debugSource: { kind: 'protocol', id: 'qingyuSpatial', label: '槽位：轻语空间画板位置' },
    })
  }

  // 汇总深度注入项：世界书 at_depth + 世界书 authorsNoteBottom + 角色作者注释 + 预设 in_chat
  const depthInserts: DepthInsertItem[] = input.lorebookAtDepth.map((item, idx) => ({
    ...item,
    debugSource: item.debugSource ?? {
      kind: 'lorebook',
      id: `lore-depth-${idx}`,
      label: `世界书 @深度${item.depth}`,
      depth: item.depth,
    },
  }))

  input.lorebookAuthorsNoteBottom.forEach((content, index) => {
    if (!content.trim()) return
    depthInserts.push({
      content,
      depth: 0,
      order: -2_000 + index,
      role: 'system',
      debugSource: { kind: 'lorebook', id: `lore-an-bottom-${index}`, label: '世界书（作者注底）', depth: 0 },
    })
  })

  if (input.authorNoteMiddleOrBottom && input.authorNoteMiddleOrBottom.content.trim()) {
    depthInserts.push({
      content: input.authorNoteMiddleOrBottom.content,
      depth: input.authorNoteMiddleOrBottom.depth,
      order: input.authorNoteMiddleOrBottom.order,
      role: 'system',
      debugSource: {
        kind: 'author_note',
        id: 'author-note-depth',
        label: `作者注释 @深度${input.authorNoteMiddleOrBottom.depth}`,
        depth: input.authorNoteMiddleOrBottom.depth,
      },
    })
  }

  // 预设 in_chat 条目按 (depth desc, order asc) 先展开宏再入列，保证变量求值顺序与最终出现位置一致
  const sortedInChat = [...inChatEntries].sort(
    (a, b) => ((b.injectionDepth ?? 4) - (a.injectionDepth ?? 4))
      || ((a.injectionOrder ?? 100) - (b.injectionOrder ?? 100)),
  )
  for (const entry of sortedInChat) {
    const rendered = renderEntryText(entry.content, userName, charName, macroCtx)
    if (!rendered.trim()) continue
    const depth = entry.injectionDepth ?? 4
    depthInserts.push({
      content: rendered,
      depth,
      order: entry.injectionOrder ?? 100,
      role: entry.role,
      debugSource: {
        kind: 'preset_entry',
        id: entry.id,
        label: `预设 @深度${depth}：${entry.name}`,
        depth,
      },
    })
  }

  // 续写指令（优先使用 ST continue_nudge_prompt）
  let continuationMessage: ContextMessage | null = null
  if (continuation) {
    const rawContinue = preset.auxiliaryPrompts?.continueNudge?.trim()
      ? renderEntryText(preset.auxiliaryPrompts.continueNudge, userName, charName, macroCtx)
      : input.defaultContinuationInstruction
    continuationMessage = {
      role: 'user',
      content: rawContinue,
      keepSeparate: true,
      debugSource: { kind: 'protocol', id: 'continuation', label: '续写指令' },
    }
  }

  // 回复预填（Assistant Prefill）：续写模式默认跳过
  let prefillMessage: ContextMessage | null = null
  let appliedPrefill: string | undefined
  const allowPrefill = !continuation || preset.skipPrefillOnContinue === false
  if (allowPrefill) {
    if (preset.assistantPrefill && preset.assistantPrefill.length > 0) {
      const renderedPrefill = renderEntryText(preset.assistantPrefill, userName, charName, macroCtx)
      if (renderedPrefill.trim().length > 0) {
        appliedPrefill = renderedPrefill
        prefillMessage = {
          role: 'assistant',
          content: renderedPrefill,
          isPrefill: true,
          keepSeparate: true,
          debugSource: { kind: 'prefill', id: 'assistant-prefill', label: '回复预填' },
        }
      }
    } else if (afterHistory.length > 0) {
      // 兼容 ST 常见写法：将一条 role='assistant' 静态条目直接放在列表最末尾作为预填
      const tail = afterHistory[afterHistory.length - 1]
      if (tail.role === 'assistant' && tail.debugSource?.kind === 'preset_entry' && tail.content.trim().length > 0) {
        tail.isPrefill = true
        appliedPrefill = tail.content
      }
    }
  }

  // 计算除历史正文外的固定 Token 占用
  const tokenOfMessages = (list: ContextMessage[]) =>
    list.reduce((sum, m) => sum + estimateTokens(m.content, model), 0)
  const depthTokens = depthInserts.reduce((sum, d) => sum + estimateTokens(d.content, model), 0)
  const fixedTokens = tokenOfMessages(beforeHistory)
    + tokenOfMessages(afterHistory)
    + depthTokens
    + (continuationMessage ? estimateTokens(continuationMessage.content, model) : 0)
    + (prefillMessage ? estimateTokens(prefillMessage.content, model) : 0)

  return {
    beforeHistory,
    afterHistory,
    depthInserts,
    continuationMessage,
    prefillMessage,
    appliedPrefill,
    fixedTokens,
  }
}

/** 第二阶段：合并裁剪后的历史段与深度插入，拼出最终未转换消息序列 */
export function assembleModularMessages(
  prepared: PreparedModularSegment,
  historySegment: ContextMessage[],
): ContextMessage[] {
  const depthInjected = applyDepthInserts(
    historySegment,
    prepared.depthInserts,
    (content) => ({ role: 'system' as const, content, keepSeparate: true }),
    (content, role, debugSource) => ({
      role: (role ?? 'system') as 'system' | 'user' | 'assistant',
      content,
      keepSeparate: true,
      ...(debugSource ? { debugSource } : {}),
    }),
  )

  const combined: ContextMessage[] = [
    ...prepared.beforeHistory,
    ...depthInjected,
    ...prepared.afterHistory,
  ]
  if (prepared.continuationMessage) combined.push(prepared.continuationMessage)
  if (prepared.prefillMessage) combined.push(prepared.prefillMessage)
  return combined
}

// ===================== 群聊分桶提取（单/群聊共用规则） =====================

export interface ModularGroupPromptBuckets {
  /** chatHistory 之前的静态启用条目（保留原始 role 与 label） */
  beforeHistory: ContextMessage[]
  /** in_chat @ depth 条目 */
  inChat: DepthInsertItem[]
  /** chatHistory 之后的静态启用条目 */
  afterHistory: ContextMessage[]
  /** 已展开的回复预填（调用方可按模式决定是否启用） */
  assistantPrefill?: string
  /** 是否开启轻语心理描写契约（跟随 qingyuThoughtContract 槽位） */
  thoughtContractEnabled?: boolean
}

/**
 * 为群聊提取条目化预设中的静态条目（历史前 / 对话内深度 / 历史后），
 * 保留群聊自身成员卡、共同场景与轮转规则的主导结构。
 */
export function extractModularPromptBuckets(
  preset: Preset | null | undefined,
  opts: {
    userName: string
    charName: string
    generationType?: ModularGenerationType
    macroCtx: MacroContext
  },
): ModularGroupPromptBuckets | null {
  if (!isModularPreset(preset)) return null
  const generationType = opts.generationType ?? 'normal'
  const sharedVars = opts.macroCtx.vars ?? new Map<string, string>()
  const macroCtx: MacroContext = { ...opts.macroCtx, vars: sharedVars }

  const beforeHistory: ContextMessage[] = []
  const afterHistory: ContextMessage[] = []
  const inChat: DepthInsertItem[] = []
  let seenChatHistory = false

  const relativeEntries = preset.promptEntries.filter((e) => e.injectionPosition !== 'in_chat')
  for (const entry of relativeEntries) {
    if (entry.marker && entry.markerId === 'chatHistory') {
      seenChatHistory = true
      continue
    }
    if (entry.marker || !matchesPromptTrigger(entry, generationType)) continue
    const rendered = renderEntryText(entry.content, opts.userName, opts.charName, macroCtx)
    if (!rendered.trim()) continue
    const target = seenChatHistory ? afterHistory : beforeHistory
    target.push({
      role: entry.role,
      content: rendered,
      keepSeparate: true,
      debugSource: { kind: 'preset_entry', id: entry.id, label: `预设：${entry.name}` },
    })
  }

  const inChatEntries = preset.promptEntries
    .filter((e) => e.injectionPosition === 'in_chat' && !e.marker && matchesPromptTrigger(e, generationType))
    .sort(
      (a, b) => ((b.injectionDepth ?? 4) - (a.injectionDepth ?? 4))
        || ((a.injectionOrder ?? 100) - (b.injectionOrder ?? 100)),
    )
  for (const entry of inChatEntries) {
    const rendered = renderEntryText(entry.content, opts.userName, opts.charName, macroCtx)
    if (!rendered.trim()) continue
    const depth = entry.injectionDepth ?? 4
    inChat.push({
      content: rendered,
      depth,
      order: entry.injectionOrder ?? 100,
      role: entry.role,
      debugSource: { kind: 'preset_entry', id: entry.id, label: `预设 @深度${depth}：${entry.name}`, depth },
    })
  }

  let assistantPrefill: string | undefined
  if (preset.assistantPrefill && preset.assistantPrefill.length > 0) {
    const rendered = renderEntryText(preset.assistantPrefill, opts.userName, opts.charName, macroCtx)
    if (rendered.trim().length > 0) assistantPrefill = rendered
  }

  const thoughtEntry = preset.promptEntries.find((e) => e.marker && e.markerId === 'qingyuThoughtContract')

  return {
    beforeHistory,
    inChat,
    afterHistory,
    ...(assistantPrefill ? { assistantPrefill } : {}),
    ...(thoughtEntry ? { thoughtContractEnabled: thoughtEntry.enabled } : {}),
  }
}
