/**
 * Prompt 格式转换器
 *
 * 不同 AI 提供商的消息格式要求不同：
 * - OpenAI: 标准 ChatML 格式 (system/user/assistant)
 * - Claude: 顶层 system 单独传，消息必须 user/assistant 交替；支持非空末尾 assistant prefill
 * - Gemini: 顶层 systemInstruction 单独传，不支持连续相同角色；支持末尾 model 续写
 *
 * 扩展（2026-12-09 条目化 Prompt 编排）：
 * - `postProcessing === 'default'`（传统扁平预设）：完全保持既有行为，100% 零回归；
 * - `postProcessing !== 'default'`（条目化预设 / ST 现代预设）：
 *   1. Claude / Gemini 仅将**头部连续 system 前缀**提取为顶层 system（兼顾未来 Prompt Caching）；
 *      位于对话主体中间或尾部的 system 条目按位置转为 `user` 角色块，避免底部强约束漂回顶部（K3）；
 *   2. 末尾带 `isPrefill: true` 且非空的 `assistant` 消息在 Claude 下保留为 Prefill（不再补 `[Continue]`），
 *      并自动裁剪尾部空白避免 Anthropic 400。
 */
import type { PromptDebugSource, PromptPostProcessingMode } from '../types'

interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  /** 图片 data URL 数组（用户消息，供 vision 模型识别） */
  images?: string[]
  keepSeparate?: boolean
  isPrefill?: boolean
  debugSource?: PromptDebugSource
  [key: string]: unknown
}

interface PromptNames {
  charName: string
  userName: string
}

export interface ConvertMessagesOptions {
  /** 消息后处理模式；缺省或 'default' 维持传统行为 */
  postProcessing?: PromptPostProcessingMode
}

function appendMessageContent(target: ChatMessage, addition: ChatMessage): void {
  const prev = target.content ?? ''
  const next = addition.content ?? ''
  target.content = prev && next ? `${prev}\n\n${next}` : (prev || next)
  if (addition.images?.length) {
    target.images = [...(target.images ?? []), ...addition.images]
  }
  if (addition.isPrefill) {
    target.isPrefill = true
  }
}

/** 合并连续同角色消息（保留 keepSeparate 与 isPrefill 边界） */
function mergeAdjacentSameRole(
  messages: ChatMessage[],
  opts: { allowKeepSeparate?: boolean; convertNonLeadingSystemToUser?: boolean; strictFirstUser?: boolean },
): ChatMessage[] {
  const result: ChatMessage[] = []
  let seenNonSystem = false

  for (const raw of messages) {
    let role = raw.role
    if (role !== 'system') {
      seenNonSystem = true
    } else if (seenNonSystem && opts.convertNonLeadingSystemToUser) {
      role = 'user'
    }

    const msg: ChatMessage = { ...raw, role }
    const last = result[result.length - 1]
    if (!last) {
      if (opts.strictFirstUser && msg.role === 'assistant' && !msg.isPrefill) {
        result.push({ role: 'user', content: '[Start]' })
      }
      result.push(msg)
      continue
    }

    const preserveBoundary = opts.allowKeepSeparate && (msg.keepSeparate || last.keepSeparate)
    if (!preserveBoundary && last.role === msg.role) {
      // 若前一条是非 prefill 的普通 assistant，而当前是显式 prefill，直接合并到末尾并保留 isPrefill
      appendMessageContent(last, msg)
    } else {
      result.push(msg)
    }
  }

  return result
}

/** 提取头部连续 system 消息为单条前置 system，剩余对话主体中的 system 按位置转为 user（K3） */
function convertWithLeadingSystemOnly(
  messages: ChatMessage[],
  opts: { ensureTrailingUserUnlessPrefill: boolean; trimPrefillTrailingSpace: boolean; strictFirstUser?: boolean },
): ChatMessage[] {
  if (!messages || messages.length === 0) return []

  const leadingSystems: ChatMessage[] = []
  let bodyStart = 0
  while (bodyStart < messages.length && messages[bodyStart].role === 'system') {
    leadingSystems.push(messages[bodyStart])
    bodyStart++
  }

  const result: ChatMessage[] = []
  if (leadingSystems.length > 0) {
    const mergedSystem = leadingSystems
      .map((m) => m.content ?? '')
      .filter((c) => c.length > 0)
      .join('\n\n')
    if (mergedSystem) {
      result.push({
        role: 'system',
        content: mergedSystem,
        ...(leadingSystems.length === 1 && leadingSystems[0].debugSource
          ? { debugSource: leadingSystems[0].debugSource }
          : { debugSource: { kind: 'protocol', id: 'leading-system', label: '前置系统提示词' } }),
      })
    }
  }

  const body = mergeAdjacentSameRole(messages.slice(bodyStart), {
    allowKeepSeparate: false,
    convertNonLeadingSystemToUser: true,
    strictFirstUser: opts.strictFirstUser,
  })
  result.push(...body)

  // 处理末尾 assistant prefill
  const last = result[result.length - 1]
  if (last && last.role === 'assistant') {
    if (last.isPrefill) {
      if (opts.trimPrefillTrailingSpace) {
        last.content = last.content.replace(/\s+$/, '')
      }
      if (!last.content) {
        // 空 prefill 不可作为末尾 assistant 发送，移除后按常规规则兜底
        result.pop()
      }
    }
  }

  const finalLast = result[result.length - 1]
  if (
    opts.ensureTrailingUserUnlessPrefill
    && finalLast
    && finalLast.role === 'assistant'
    && !finalLast.isPrefill
  ) {
    result.push({ role: 'user', content: '[Continue]' })
  }

  // Claude 要求至少一条非 system 消息
  if (opts.ensureTrailingUserUnlessPrefill && result.every((m) => m.role === 'system')) {
    result.push({ role: 'user', content: '[Continue]' })
  }

  return result
}

/**
 * OpenAI 格式（默认）
 */
export function convertToOpenAI(
  messages: ChatMessage[],
  postProcessing: PromptPostProcessingMode = 'default',
): ChatMessage[] {
  if (!messages || messages.length === 0) return []
  if (postProcessing === 'default' || postProcessing === 'none') {
    return messages
  }
  if (postProcessing === 'merge') {
    return mergeAdjacentSameRole(messages, {
      allowKeepSeparate: true,
      convertNonLeadingSystemToUser: false,
    })
  }
  if (postProcessing === 'semi_strict') {
    return mergeAdjacentSameRole(messages, {
      allowKeepSeparate: false,
      convertNonLeadingSystemToUser: true,
    })
  }
  // strict
  return mergeAdjacentSameRole(messages, {
    allowKeepSeparate: false,
    convertNonLeadingSystemToUser: true,
    strictFirstUser: true,
  })
}

/**
 * Claude 格式转换
 *
 * - `default`：沿用既有逻辑（全部 system 上提合并），额外放行末尾非空 `isPrefill: true`；
 * - `merge / semi_strict / strict / none`：仅头部连续 system 上提，对话内/尾部 system 按位置转 `user`（K3）。
 */
export function convertToClaude(
  messages: ChatMessage[],
  _names: PromptNames,
  postProcessing: PromptPostProcessingMode = 'default',
): ChatMessage[] {
  if (!messages || messages.length === 0) return []

  if (postProcessing !== 'default') {
    return convertWithLeadingSystemOnly(messages, {
      ensureTrailingUserUnlessPrefill: true,
      trimPrefillTrailingSpace: true,
      strictFirstUser: postProcessing === 'strict',
    })
  }

  const result: ChatMessage[] = []
  let systemContent = ''

  // 第一步：收集所有 system 消息并合并
  for (const msg of messages) {
    if (msg.role === 'system') {
      if (systemContent) {
        systemContent += '\n\n'
      }
      systemContent += msg.content ?? ''
    }
  }

  // 添加合并后的 system 消息
  if (systemContent) {
    result.push({ role: 'system', content: systemContent })
  }

  // 第二步：处理非 system 消息，确保交替
  let lastRole: string | null = null

  for (const msg of messages) {
    if (msg.role === 'system') continue

    if (msg.role === lastRole) {
      // 连续相同角色，合并到上一条
      const lastMsg = result[result.length - 1]
      if (lastMsg) {
        appendMessageContent(lastMsg, msg)
      }
    } else {
      // 不同角色，直接添加
      result.push({ ...msg })
      lastRole = msg.role
    }
  }

  // 第三步：末尾为非空 assistant prefill 时保留（去尾空白）；否则确保最后一条是 user 消息
  const last = result[result.length - 1]
  if (last && last.role === 'assistant') {
    if (last.isPrefill && last.content.trim().length > 0) {
      last.content = last.content.replace(/\s+$/, '')
    } else {
      result.push({ role: 'user', content: '[Continue]' })
    }
  }

  return result
}

/**
 * Gemini 格式转换
 *
 * - `default`：沿用既有逻辑（全部 system 提取至最前作为 system_instruction）；
 * - `merge / semi_strict / strict / none`：仅头部连续 system 提取为 system_instruction，对话内/尾部 system 按位置转 `user`（K3）。
 */
export function convertToGemini(
  messages: ChatMessage[],
  postProcessing: PromptPostProcessingMode = 'default',
): ChatMessage[] {
  if (!messages || messages.length === 0) return []

  if (postProcessing !== 'default') {
    return convertWithLeadingSystemOnly(messages, {
      ensureTrailingUserUnlessPrefill: false,
      trimPrefillTrailingSpace: false,
      strictFirstUser: postProcessing === 'strict',
    })
  }

  const result: ChatMessage[] = []
  let lastRole: string | null = null

  // 第一步：收集并合并所有 system 消息（提取到最前）
  let systemContent = ''
  for (const msg of messages) {
    if (msg.role !== 'system') continue
    systemContent = systemContent ? `${systemContent}\n\n${msg.content}` : msg.content
  }
  if (systemContent) {
    result.push({ role: 'system', content: systemContent })
  }

  // 第二步：处理非 system 消息，连续相同角色合并
  for (const msg of messages) {
    if (msg.role === 'system') continue

    if (msg.role === lastRole) {
      // 连续相同角色，合并
      const lastMsg = result[result.length - 1]
      if (lastMsg) {
        appendMessageContent(lastMsg, msg)
      }
    } else {
      result.push({ ...msg })
      lastRole = msg.role
    }
  }

  return result
}

/**
 * 根据提供商选择合适的格式转换器
 */
export function convertMessages(
  provider: string,
  messages: ChatMessage[],
  names: PromptNames = { charName: '', userName: '' },
  options?: ConvertMessagesOptions,
): ChatMessage[] {
  const lowerProvider = provider.toLowerCase()
  const postProcessing = options?.postProcessing ?? 'default'

  if (lowerProvider.includes('claude')) {
    return convertToClaude(messages, names, postProcessing)
  }

  if (lowerProvider.includes('gemini')) {
    return convertToGemini(messages, postProcessing)
  }

  // 默认使用 OpenAI / Ollama 格式
  return convertToOpenAI(messages, postProcessing)
}

/**
 * 添加 Assistant Prefix（续写模式）
 */
export function addAssistantPrefix(
  messages: ChatMessage[],
  prefix?: string,
): ChatMessage[] {
  if (!messages || messages.length === 0) return messages

  const lastMsg = messages[messages.length - 1]
  if (lastMsg.role === 'assistant') {
    return messages
  }

  return [
    ...messages,
    { role: 'assistant', content: prefix || '' },
  ]
}
