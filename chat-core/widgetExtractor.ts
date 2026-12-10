/**
 * 双轨消息小组件提取器（纯函数，无 Electron / React 依赖）
 *
 * 从助手消息原文中确定性分离：
 * - narrativeText：供既有 blocks / markdown 管线渲染的纯叙事正文；
 * - statusCards（轨 A）：```status / ```hud / <status> 结构化动态状态面板；
 * - htmlWidgets（轨 B）：社区 HTML/CSS/可选 JS 前端美化卡；
 * - pendingWidgets：流式期未闭合占位（防半截源码刷屏抖动与重复重载 iframe）。
 *
 * 原则：Message.content 原文绝不被修改；超过安全体积/数量上限的块截断或原样保留。
 */
import {
  buildCardFromInlineStatus,
  parseInlineStatusEntries,
  parseStructuredStatusBody,
  type StructuredStatusCard,
} from './statusWidget'
import { applyDisplayRegexRules } from './regex'
import type { RegexRule } from '../types'

/** 单张前端卡源码体积上限（512KB：兼容 165KB+ 社区完整开场白与重度界面卡，同时阻断恶意 MB 级膨胀） */
export const MAX_WIDGET_SOURCE_BYTES = 512 * 1024
export const MAX_WIDGETS_PER_MESSAGE = 4

export interface HtmlWidgetBlock {
  id: string
  html: string
  /** 是否包含 <script>、on* 事件属性、javascript: URI 或危险嵌套标签 */
  hasScript: boolean
  sourceKind: 'fence' | 'raw_html'
  truncated?: boolean
}

export interface PendingWidgetPlaceholder {
  kind: 'status' | 'html'
  chars: number
}

export interface ExtractMessageWidgetsOptions {
  phase?: 'streaming' | 'final'
  enableNativeStatus?: boolean
  enableHtmlCards?: boolean
}

export interface ExtractedMessageWidgets {
  narrativeText: string
  statusCards: StructuredStatusCard[]
  htmlWidgets: HtmlWidgetBlock[]
  pendingWidgets: PendingWidgetPlaceholder[]
}

/** 静态检测 HTML 片段是否包含脚本执行面（事件属性 / script 标签 / javascript: / 危险嵌入标签） */
export function hasInteractiveScript(html: string): boolean {
  if (!html) return false
  if (/<\s*script\b/i.test(html)) return true
  if (/\son[a-z]{2,24}\s*=/i.test(html)) return true
  if (/(?:href|src|xlink:href|action|formaction)\s*=\s*['"]?\s*(?:javascript|vbscript)\s*:/i.test(html)) {
    return true
  }
  if (/<\s*(?:iframe|object|embed|applet)\b/i.test(html)) return true
  if (/<\s*meta\b[^>]*http-equiv\s*=/i.test(html)) return true
  return false
}

/** 判断 HTML 片段是否具备社区前端美化卡特征（避免误把普通行内 HTML、纯 style 未完成流式块或简短教学示例当作卡片） */
export function looksLikeFrontendHtmlCard(html: string): boolean {
  const trimmed = html.trim()
  if (trimmed.length < 36) return false
  // 剥离 <style> / <script> 后必须仍包含可见内容元素，避免流式期提前提取出仅有 <style> 的空壳卡片
  const withoutStyleScript = trimmed
    .replace(/<\s*style\b[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi, '')
    .replace(/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .trim()
  if (!/<\s*[a-z][a-z0-9-]*/i.test(withoutStyleScript)) return false
  if (/<!doctype\s+html\b|<\s*html\b/i.test(trimmed)) return true
  if (/<\s*style\b/i.test(trimmed)) return true
  if (/<\s*(?:div|section|article|details|table|svg|header|main|aside)\b/i.test(trimmed)) {
    // 带 style= / class= / data-qy-fill 或存在多标签嵌套结构
    if (/\b(?:style|class|data-qy-fill)\s*=/i.test(trimmed)) return true
    const tagMatches = withoutStyleScript.match(/<\s*[a-z][a-z0-9-]*/gi)
    if (tagMatches && tagMatches.length >= 3) return true
  }
  return false
}

function capWidgetSource(raw: string): { text: string; truncated: boolean } {
  if (raw.length <= MAX_WIDGET_SOURCE_BYTES) return { text: raw, truncated: false }
  return { text: raw.slice(0, MAX_WIDGET_SOURCE_BYTES), truncated: true }
}

/** 提取顶层平衡块级 HTML 美化卡（跳过 <thought> 与 markdown 围栏代码块） */
function extractRawTopLevelHtmlBlocks(
  input: string,
  remainingSlots: number,
  onWidget: (block: HtmlWidgetBlock) => void,
  idOffset: number,
): string {
  if (remainingSlots <= 0 || !input.includes('<')) return input

  // 保护已有 markdown 围栏代码块，避免把普通代码块内的 HTML 抽走
  const protectedFences: string[] = []
  const masked = input.replace(/```[\s\S]*?```/g, (m) => {
    const idx = protectedFences.length
    protectedFences.push(m)
    return `\uE000FENCE_${idx}\uE000`
  })

  const OPEN_BLOCK_RE = /(?:^|\n)[ \t]*(?:<!doctype\s+html[^>]*>[ \t\r\n]*)?(<\s*(html|style|div|section|article|details|table|main|aside)\b[^>]*>)/gi
  const ranges: Array<{ start: number; end: number; html: string }> = []
  let searchFrom = 0
  let count = 0

  while (count < remainingSlots && searchFrom < masked.length) {
    OPEN_BLOCK_RE.lastIndex = searchFrom
    const m = OPEN_BLOCK_RE.exec(masked)
    if (!m) break

    const blockStart = m.index + (m[0].startsWith('\n') ? 1 : 0)
    const leadingSpaces = /^[ \t]*/.exec(masked.slice(blockStart))?.[0].length ?? 0
    const outerStart = blockStart + leadingSpaces
    const tagStart = m.index + m[0].indexOf(m[1])
    const cursor = tagStart
    let blockEnd = -1

    // 允许连续的 <style>...</style><div ...>...</div>[<script>...</script>] 合并为同一前端卡
    const consumeBalancedTag = (startPos: number): number => {
      const openHead = /^<\s*([a-z][a-z0-9-]*)\b[^>]*>/i.exec(masked.slice(startPos))
      if (!openHead) return -1
      const tagName = openHead[1].toLowerCase()
      if (openHead[0].endsWith('/>')) return startPos + openHead[0].length

      // style / script 内部不含嵌套同名标签，直接找首个闭合标签
      if (tagName === 'style' || tagName === 'script') {
        const closeRe = new RegExp(`<\\s*/\\s*${tagName}\\s*>`, 'i')
        const cm = closeRe.exec(masked.slice(startPos + openHead[0].length))
        if (!cm) return -1
        return startPos + openHead[0].length + cm.index + cm[0].length
      }

      const tagRe = new RegExp(`<\\s*(\\/?)\\s*${tagName}\\b[^>]*>`, 'gi')
      tagRe.lastIndex = startPos
      let depth = 0
      let tm: RegExpExecArray | null
      while ((tm = tagRe.exec(masked)) !== null) {
        const isClosing = tm[1] === '/'
        const selfClose = !isClosing && tm[0].endsWith('/>')
        if (selfClose) continue
        if (isClosing) {
          depth -= 1
          if (depth === 0) return tm.index + tm[0].length
        } else {
          depth += 1
        }
      }
      return -1
    }

    const firstEnd = consumeBalancedTag(cursor)
    if (firstEnd < 0) {
      searchFrom = tagStart + 1
      continue
    }
    blockEnd = firstEnd
    // 吞并紧邻的关联兄弟标签（如 <style> 后跟 <div>，以及 <div> 后跟 <script>）
    while (blockEnd < masked.length) {
      const tail = masked.slice(blockEnd)
      const ws = /^[ \t\r\n]*/.exec(tail)?.[0].length ?? 0
      const nextStart = blockEnd + ws
      const nextTag = /^<\s*(style|div|section|article|details|table|main|aside|script)\b/i.exec(
        masked.slice(nextStart),
      )
      if (!nextTag) break
      const nextEnd = consumeBalancedTag(nextStart)
      if (nextEnd < 0) break
      blockEnd = nextEnd
    }

    const candidate = masked.slice(outerStart, blockEnd)
    if (looksLikeFrontendHtmlCard(candidate)) {
      ranges.push({ start: outerStart, end: blockEnd, html: candidate })
      count++
      searchFrom = blockEnd
    } else {
      searchFrom = blockEnd
    }
  }

  if (ranges.length === 0) return input

  let out = ''
  let prev = 0
  ranges.forEach((r, idx) => {
    out += masked.slice(prev, r.start)
    prev = r.end
    const restored = r.html.replace(/\uE000FENCE_(\d+)\uE000/g, (_m, i: string) => protectedFences[Number(i)] ?? '')
    const { text, truncated } = capWidgetSource(restored)
    onWidget({
      id: `html-raw-${idOffset + idx + 1}`,
      html: text,
      hasScript: hasInteractiveScript(text),
      sourceKind: 'raw_html',
      ...(truncated ? { truncated: true } : {}),
    })
  })
  out += masked.slice(prev)
  return out.replace(/\uE000FENCE_(\d+)\uE000/g, (_m, i: string) => protectedFences[Number(i)] ?? '')
}

/**
 * 统一双轨提取入口。
 * - phase='streaming' 时截断尾部未闭合状态/前端卡源码并产出轻量 pendingWidgets 占位；
 * - phase='final' 时仅提取已闭合块，无法解析的状态块原样保留，绝不吞字。
 */
export function extractMessageWidgets(
  content: string,
  opts: ExtractMessageWidgetsOptions = {},
): ExtractedMessageWidgets {
  const phase = opts.phase ?? 'final'
  const enableNativeStatus = opts.enableNativeStatus !== false
  const enableHtmlCards = opts.enableHtmlCards !== false
  const statusCards: StructuredStatusCard[] = []
  const htmlWidgets: HtmlWidgetBlock[] = []
  const pendingWidgets: PendingWidgetPlaceholder[] = []

  if (!content) {
    return { narrativeText: '', statusCards, htmlWidgets, pendingWidgets }
  }

  let working = content
  let widgetCounter = 0

  // 保护 <thought> / <think> 块，避免模型思考草稿里的示例状态卡或 HTML 片段被误提取
  const protectedThoughts: string[] = []
  working = working.replace(/<\s*(thought|think)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, (m) => {
    const idx = protectedThoughts.length
    protectedThoughts.push(m)
    return `\uE000THOUGHT_${idx}\uE000`
  })

  // ---- 1. 轨 A：结构化状态块（```status / ```hud / <status>） ----
  if (enableNativeStatus) {
    // 1a. 围栏块 ```status / ```hud
    working = working.replace(
      /```(?:status|hud)[ \t]*\r?\n([\s\S]*?)```/gi,
      (full, body: string) => {
        if (widgetCounter >= MAX_WIDGETS_PER_MESSAGE) return full
        const { text } = capWidgetSource(body)
        const card = parseStructuredStatusBody(text, `status-${widgetCounter + 1}`, full)
        if (!card) return full
        widgetCounter++
        statusCards.push(card)
        return ''
      },
    )

    // 1b. <status>...</status> 标签块
    working = working.replace(
      /<\s*status\b[^>]*>([\s\S]*?)<\s*\/\s*status\s*>/gi,
      (full, body: string) => {
        if (widgetCounter >= MAX_WIDGETS_PER_MESSAGE) return full
        const { text } = capWidgetSource(body)
        const card = parseStructuredStatusBody(text, `status-${widgetCounter + 1}`, full)
        if (!card) return full
        widgetCounter++
        statusCards.push(card)
        return ''
      },
    )

    // 1c. 流式未闭合状态块占位
    if (phase === 'streaming') {
      const unclosedFence = /```(?:status|hud)[ \t]*\r?\n[\s\S]*$/i.exec(working)
      if (unclosedFence) {
        pendingWidgets.push({ kind: 'status', chars: unclosedFence[0].length })
        working = working.slice(0, unclosedFence.index)
      } else {
        const unclosedTag = /<\s*status\b[^>]*>[\s\S]*$/i.exec(working)
        if (unclosedTag) {
          pendingWidgets.push({ kind: 'status', chars: unclosedTag[0].length })
          working = working.slice(0, unclosedTag.index)
        }
      }
    }
  }

  // ---- 2. 轨 B：社区 HTML/CSS/JS 前端美化卡 ----
  if (enableHtmlCards && htmlWidgets.length < MAX_WIDGETS_PER_MESSAGE) {
    // 2a. 围栏 ```html / ```qingyu-widget
    working = working.replace(
      /```(html|qingyu-widget)[ \t]*\r?\n([\s\S]*?)```/gi,
      (full, lang: string, body: string) => {
        if (htmlWidgets.length >= MAX_WIDGETS_PER_MESSAGE) return full
        const forceWidget = lang.toLowerCase() === 'qingyu-widget'
        if (!forceWidget && !looksLikeFrontendHtmlCard(body)) return full
        const { text, truncated } = capWidgetSource(body.trim())
        htmlWidgets.push({
          id: `html-fence-${htmlWidgets.length + 1}`,
          html: text,
          hasScript: hasInteractiveScript(text),
          sourceKind: 'fence',
          ...(truncated ? { truncated: true } : {}),
        })
        return ''
      },
    )

    // 2b. 顶层裸 HTML 美化块
    const remaining = MAX_WIDGETS_PER_MESSAGE - htmlWidgets.length
    if (remaining > 0) {
      working = extractRawTopLevelHtmlBlocks(
        working,
        remaining,
        (block) => htmlWidgets.push(block),
        htmlWidgets.length,
      )
    }

    // 2c. 流式未闭合前端卡占位
    if (phase === 'streaming') {
      const unclosedHtmlFence = /```(?:html|qingyu-widget)[ \t]*\r?\n[\s\S]*$/i.exec(working)
      if (unclosedHtmlFence) {
        pendingWidgets.push({ kind: 'html', chars: unclosedHtmlFence[0].length })
        working = working.slice(0, unclosedHtmlFence.index)
      } else {
        const unclosedStyle = /(?:^|\n)[ \t]*<\s*style\b[^>]*>[\s\S]*$/i.exec(working)
        const unclosedStyledBlock = !unclosedStyle
          ? /(?:^|\n)[ \t]*<\s*(?:div|section|article|table|details)\b[^>]*\b(?:style|class)\s*=[^>]*>[\s\S]*$/i.exec(working)
          : null
        const unclosedRaw = unclosedStyle ?? unclosedStyledBlock
        if (unclosedRaw) {
          pendingWidgets.push({ kind: 'html', chars: unclosedRaw[0].length })
          working = working.slice(0, unclosedRaw.index)
        }
      }
    }
  }

  if (protectedThoughts.length > 0) {
    working = working.replace(
      /\uE000THOUGHT_(\d+)\uE000/g,
      (_m, i: string) => protectedThoughts[Number(i)] ?? '',
    )
  }

  const narrativeText = working
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { narrativeText, statusCards, htmlWidgets, pendingWidgets }
}

/** 提取单条消息中的主状态卡（结构化优先，否则回退行内 [Status: k=v]） */
export function extractPrimaryStatusCard(content: string): StructuredStatusCard | null {
  if (!content) return null
  const { statusCards } = extractMessageWidgets(content, {
    phase: 'final',
    enableNativeStatus: true,
    enableHtmlCards: false,
  })
  if (statusCards.length > 0) return statusCards[statusCards.length - 1]
  const inline = parseInlineStatusEntries(content)
  return buildCardFromInlineStatus(inline)
}

/** 扫描会话历史，提取最新有效状态卡与上一条状态卡（供顶部 StatusBar 与跨轮 diff） */
export function extractLatestStatusPair(
  messages: ReadonlyArray<{ role: string; content: string }>,
): { latest: StructuredStatusCard | null; previous: StructuredStatusCard | null } {
  let latest: StructuredStatusCard | null = null
  let previous: StructuredStatusCard | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'assistant' || !msg.content) continue
    const card = extractPrimaryStatusCard(msg.content)
    if (!card) continue
    if (!latest) {
      latest = card
    } else {
      previous = card
      break
    }
  }
  return { latest, previous }
}

/** 朗读前清洗：移除结构化状态块、行内 [Status:] 与前端美化 HTML 块 */
export function stripWidgetBlocksForTts(text: string): string {
  if (!text) return ''
  const { narrativeText } = extractMessageWidgets(text, {
    phase: 'final',
    enableNativeStatus: true,
    enableHtmlCards: true,
  })
  return narrativeText
    .replace(/\[Status:\s*[^=\]]+?=\s*[^\]]+?\]/gi, ' ')
    .replace(/【状态[：:]\s*[^=】]+?=\s*[^】]+?】/gi, ' ')
}

export interface MessageWidgetWindowInfo {
  /** K4：允许自动挂载活跃沙箱 iframe 的消息 ID 集合（最近 maxActiveSandboxes 条含 HTML 美化卡的助手消息） */
  activeSandboxMessageIds: Set<string>
  /** 每条含状态卡消息对应的上一轮状态卡（用于渲染数值变化 delta） */
  prevStatusCardByMessageId: Map<string, StructuredStatusCard>
  /** 当前会话是否存在任意有效状态卡（供对话页顶栏预留悬浮状态胶囊高度，避免遮挡首条气泡） */
  hasStatusCard: boolean
}

export interface ComputeMessageWidgetWindowOptions {
  /** 单聊直接传入当前角色展示层正则；群聊可传入按消息解析的规则函数 */
  displayRegexRules?: ReadonlyArray<RegexRule>
  getDisplayRegexRules?: (msg: { id: string; role?: string; characterId?: string; content: string }) => ReadonlyArray<RegexRule>
}

/**
 * 一次线性扫描会话消息，计算：
 * 1. K4 活跃沙箱窗口（仅最近 N 条含 HTML 卡片的消息自动挂载 live iframe）；
 * 2. 轨 A 跨轮状态差值对照表（每条含状态卡消息对应的上一轮状态卡）；
 * 3. 会话是否含状态卡（用于顶部状态胶囊留白）。
 * 支持先在展示层非破坏性应用角色级 `markdown` 正则，再提取小组件。
 */
export function computeMessageWidgetWindow(
  messages: ReadonlyArray<{ id: string; role?: string; characterId?: string; content: string }>,
  maxActiveSandboxes: number,
  opts: ComputeMessageWidgetWindowOptions = {},
): MessageWidgetWindowInfo {
  const limit = Math.max(1, Math.min(10, Math.round(maxActiveSandboxes || 3)))
  const htmlWidgetMessageIds: string[] = []
  const prevStatusCardByMessageId = new Map<string, StructuredStatusCard>()
  let lastStatusCard: StructuredStatusCard | null = null
  const total = messages.length

  for (let i = 0; i < total; i++) {
    const msg = messages[i]
    // 跳过用户与系统/自由占位消息
    if (msg.role === 'user' || msg.role === 'system') continue
    if (msg.characterId === '__user__' || msg.characterId === '__free__') continue
    const rawContent = msg.content
    if (!rawContent) continue

    const rules = opts.getDisplayRegexRules ? opts.getDisplayRegexRules(msg) : opts.displayRegexRules
    const content =
      rules && rules.length > 0
        ? applyDisplayRegexRules(rawContent, rules, { depth: total - 1 - i })
        : rawContent

    // 快速路径：纯自然语言消息不含任何围栏、HTML 标签或行内状态标记
    const maybeWidget =
      content.includes('```') ||
      content.includes('<') ||
      content.includes('[Status:') ||
      content.includes('[status:') ||
      content.includes('【状态')
    if (!maybeWidget) continue

    const extracted = extractMessageWidgets(content, {
      phase: 'final',
      enableNativeStatus: true,
      enableHtmlCards: true,
    })

    if (extracted.htmlWidgets.length > 0) {
      htmlWidgetMessageIds.push(msg.id)
    }

    const card =
      extracted.statusCards.length > 0
        ? extracted.statusCards[extracted.statusCards.length - 1]
        : buildCardFromInlineStatus(parseInlineStatusEntries(content))

    if (card) {
      if (lastStatusCard) {
        prevStatusCardByMessageId.set(msg.id, lastStatusCard)
      }
      lastStatusCard = card
    }
  }

  const activeSandboxMessageIds = new Set(htmlWidgetMessageIds.slice(-limit))
  return {
    activeSandboxMessageIds,
    prevStatusCardByMessageId,
    hasStatusCard: lastStatusCard !== null,
  }
}
