/**
 * 轨 A：轻语原生结构化动态状态面板解析器（纯函数，零外部依赖）
 *
 * 兼容三种状态表达形态：
 * 1. 既有行内语法：`[Status: key=value]` / `【状态: key=value】`
 * 2. 结构化 JSON 围栏/标签块（容错尾随逗号）
 * 3. 轻量类 YAML 键值对块（大模型输出最稳、最省 Token）
 */

export interface StatusMeterItem {
  kind: 'meter'
  key: string
  value: number
  max: number
  unit?: string
  /** 与上一条含状态消息的同名指标差值（自动计算） */
  delta?: number
}

export interface StatusTextItem {
  kind: 'text'
  key: string
  value: string
}

export interface StatusTagsItem {
  kind: 'tags'
  key: string
  tags: string[]
}

export type StatusField = StatusMeterItem | StatusTextItem | StatusTagsItem

export interface StatusSection {
  title: string
  fields: StatusField[]
}

export interface StatusQuickAction {
  label: string
  fillText: string
}

export interface StructuredStatusCard {
  id: string
  title?: string
  subtitle?: string
  sections: StatusSection[]
  actions: StatusQuickAction[]
  /** 原始源码（供切换“查看源码”使用） */
  rawSource: string
}

const MAX_ACTIONS = 6
const MAX_ACTION_TEXT_LEN = 300
const MAX_FIELDS = 48
const MAX_TAGS_PER_FIELD = 16

const TAG_KEY_PATTERN = /^(?:tags?|标签|状态标签|状态|效果|buff|debuff|items?|inventory|背包|物品|道具|任务|quests?|线索|clues?)$/i
const ACTION_KEY_PATTERN = /^(?:action|actions|选项|互动|行动|快捷互动)$/i
const TITLE_KEY_PATTERN = /^(?:title|标题|名称|角色|name)$/i
const SUBTITLE_KEY_PATTERN = /^(?:subtitle|副标题|时间地点|场景|header)$/i

/** 解析行内 `[Status: key=value]` 或 `【状态: key=value】` */
export function parseInlineStatusEntries(text: string): Array<{ key: string; value: string }> {
  if (!text) return []
  const map = new Map<string, string>()
  const regexBracket = /\[Status:\s*([^=\]]+?)\s*=\s*([^\]]+?)\s*\]/gi
  const regexCJK = /【状态[：:]\s*([^=】]+?)\s*=\s*([^】]+?)\s*】/gi
  let match: RegExpExecArray | null
  while ((match = regexBracket.exec(text)) !== null) {
    const k = match[1].trim()
    const v = match[2].trim()
    if (k && v) map.set(k, v)
  }
  while ((match = regexCJK.exec(text)) !== null) {
    const k = match[1].trim()
    const v = match[2].trim()
    if (k && v) map.set(k, v)
  }
  return [...map.entries()].map(([key, value]) => ({ key, value }))
}

/** 将单个键值对分类为 meter（进度条）/ tags（标签组）/ text（文本） */
export function classifyStatusField(key: string, rawVal: string): StatusField {
  const val = rawVal.trim()

  // 1. a/b 进度条（如 72/100、3 / 5、80/100 MP）
  const ratio = /^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(?:\s*([^\s]{1,12}))?$/.exec(val)
  if (ratio) {
    const value = Number(ratio[1])
    const max = Number(ratio[2])
    if (Number.isFinite(value) && Number.isFinite(max) && max > 0) {
      return {
        kind: 'meter',
        key,
        value,
        max,
        ...(ratio[3] ? { unit: ratio[3] } : {}),
      }
    }
  }

  // 2. 百分比进度条（如 65%、82.5%）
  const pct = /^(-?\d+(?:\.\d+)?)\s*%$/.exec(val)
  if (pct) {
    const value = Number(pct[1])
    if (Number.isFinite(value)) {
      return { kind: 'meter', key, value, max: 100, unit: '%' }
    }
  }

  // 3. 标签/物品列表（命中共识键名且含分隔符，或方括号列表）
  if (TAG_KEY_PATTERN.test(key) || (/^\[.+\]$/.test(val) && /[,，、]/.test(val))) {
    const inner = val.replace(/^\[|\]$/g, '')
    const tags = inner
      .split(/[,，、;；|]+/)
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
      .slice(0, MAX_TAGS_PER_FIELD)
    if (tags.length > 0) {
      return { kind: 'tags', key, tags }
    }
  }

  return { kind: 'text', key, value: val }
}

function parseActionPair(raw: string): StatusQuickAction | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const pipeIdx = trimmed.indexOf('|')
  if (pipeIdx > 0) {
    const label = trimmed.slice(0, pipeIdx).trim().slice(0, 40)
    const fillText = trimmed.slice(pipeIdx + 1).trim().slice(0, MAX_ACTION_TEXT_LEN)
    if (label && fillText) return { label, fillText }
  }
  const clean = trimmed.slice(0, MAX_ACTION_TEXT_LEN)
  return { label: clean.slice(0, 24), fillText: clean }
}

function tryParseJsonStatus(body: string, id: string, rawSource: string): StructuredStatusCard | null {
  const trimmed = body.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  let parsed: unknown
  try {
    // 容错大模型常见的尾随逗号
    const cleaned = trimmed.replace(/,\s*([}\]])/g, '$1')
    parsed = JSON.parse(cleaned)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>

  let title: string | undefined
  let subtitle: string | undefined
  const sections: StatusSection[] = []
  const rootFields: StatusField[] = []
  const actions: StatusQuickAction[] = []
  let fieldCount = 0

  const pushField = (target: StatusField[], key: string, val: unknown) => {
    if (fieldCount >= MAX_FIELDS || val === null || val === undefined) return
    if (typeof val === 'string' && val.trim()) {
      target.push(classifyStatusField(key, val))
      fieldCount++
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      target.push({ kind: 'text', key, value: String(val) })
      fieldCount++
    } else if (typeof val === 'boolean') {
      target.push({ kind: 'text', key, value: val ? '是' : '否' })
      fieldCount++
    } else if (Array.isArray(val)) {
      const tags = val
        .map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x).trim() : ''))
        .filter(Boolean)
        .slice(0, MAX_TAGS_PER_FIELD)
      if (tags.length > 0) {
        target.push({ kind: 'tags', key, tags })
        fieldCount++
      }
    } else if (typeof val === 'object') {
      const rec = val as Record<string, unknown>
      if (typeof rec.value === 'number' && typeof rec.max === 'number' && rec.max > 0) {
        target.push({
          kind: 'meter',
          key,
          value: rec.value,
          max: rec.max,
          ...(typeof rec.unit === 'string' && rec.unit.trim() ? { unit: rec.unit.trim().slice(0, 12) } : {}),
        })
        fieldCount++
      }
    }
  }

  for (const [key, val] of Object.entries(obj)) {
    if (TITLE_KEY_PATTERN.test(key) && typeof val === 'string' && val.trim() && !title) {
      title = val.trim().slice(0, 80)
      continue
    }
    if (SUBTITLE_KEY_PATTERN.test(key) && typeof val === 'string' && val.trim() && !subtitle) {
      subtitle = val.trim().slice(0, 120)
      continue
    }
    if (ACTION_KEY_PATTERN.test(key) && Array.isArray(val)) {
      for (const item of val) {
        if (actions.length >= MAX_ACTIONS) break
        if (typeof item === 'string') {
          const act = parseActionPair(item)
          if (act) actions.push(act)
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>
          const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 40) : ''
          const rawText = typeof rec.fillText === 'string'
            ? rec.fillText
            : typeof rec.text === 'string'
              ? rec.text
              : typeof rec.content === 'string'
                ? rec.content
                : ''
          const fillText = rawText.trim().slice(0, MAX_ACTION_TEXT_LEN)
          if (label && fillText) actions.push({ label, fillText })
        }
      }
      continue
    }
    if (key === 'sections' && Array.isArray(val)) {
      for (const sec of val) {
        if (!sec || typeof sec !== 'object') continue
        const srec = sec as Record<string, unknown>
        const secTitle = typeof srec.title === 'string' && srec.title.trim() ? srec.title.trim().slice(0, 40) : '状态'
        const secFields: StatusField[] = []
        if (srec.fields && typeof srec.fields === 'object' && !Array.isArray(srec.fields)) {
          for (const [fk, fv] of Object.entries(srec.fields as Record<string, unknown>)) {
            pushField(secFields, fk, fv)
          }
        }
        if (secFields.length > 0) sections.push({ title: secTitle, fields: secFields })
      }
      continue
    }
    // 嵌套纯对象（非 meter 对象）视为独立分组
    if (
      val
      && typeof val === 'object'
      && !Array.isArray(val)
      && !('value' in val && 'max' in val)
    ) {
      const secFields: StatusField[] = []
      for (const [fk, fv] of Object.entries(val as Record<string, unknown>)) {
        pushField(secFields, fk, fv)
      }
      if (secFields.length > 0) sections.push({ title: key.slice(0, 40), fields: secFields })
      continue
    }
    pushField(rootFields, key, val)
  }

  if (rootFields.length > 0) {
    sections.unshift({ title: '概览', fields: rootFields })
  }
  if (!title && !subtitle && sections.length === 0 && actions.length === 0) return null
  return { id, title, subtitle, sections, actions, rawSource }
}

/** 解析轻量类 YAML / 键值对状态块 */
function parseKeyValueStatus(body: string, id: string, rawSource: string): StructuredStatusCard | null {
  const lines = body.split(/\r?\n/)
  let title: string | undefined
  let subtitle: string | undefined
  const sections: StatusSection[] = []
  let currentSection: StatusSection = { title: '概览', fields: [] }
  const actions: StatusQuickAction[] = []
  let fieldCount = 0

  const flushSection = () => {
    if (currentSection.fields.length > 0) {
      sections.push(currentSection)
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') && !/^#{1,4}\s+\S/.test(line)) continue

    // 分组标题：[基础数值] / 【基础数值】 / ### 基础数值
    const bracketSec = /^[[【]([^\]】]{1,36})[\]】]$/.exec(line)
    const headingSec = /^#{1,4}\s+(.{1,36})$/.exec(line)
    if (bracketSec || headingSec) {
      const nextTitle = (bracketSec?.[1] ?? headingSec?.[1] ?? '').trim()
      if (nextTitle) {
        flushSection()
        currentSection = { title: nextTitle, fields: [] }
        continue
      }
    }

    // 列表项：- 选项 | 文本 或 - 物品名
    const bulletMatch = /^[-*•]\s+(.+)$/.exec(line)
    if (bulletMatch) {
      const itemText = bulletMatch[1].trim()
      if (ACTION_KEY_PATTERN.test(currentSection.title) && actions.length < MAX_ACTIONS) {
        const act = parseActionPair(itemText)
        if (act) actions.push(act)
        continue
      }
      // 列表项若带 key: value 则按常规字段解析，否则收进该分组的 tags
      if (!/^[^:：\s][^:：]{0,28}[:：]\s*.+$/.test(itemText)) {
        const last = currentSection.fields[currentSection.fields.length - 1]
        if (last && last.kind === 'tags' && last.key === currentSection.title) {
          if (last.tags.length < MAX_TAGS_PER_FIELD) last.tags.push(itemText)
        } else if (fieldCount < MAX_FIELDS) {
          currentSection.fields.push({ kind: 'tags', key: currentSection.title, tags: [itemText] })
          fieldCount++
        }
        continue
      }
    }

    const effective = bulletMatch ? bulletMatch[1].trim() : line
    const kv = /^([^:：]{1,32})[:：]\s*(.+)$/.exec(effective)
    if (!kv) continue
    const key = kv[1].trim()
    const val = kv[2].trim()
    if (!key || !val) continue

    if (TITLE_KEY_PATTERN.test(key) && !title && sections.length === 0 && currentSection.fields.length === 0) {
      title = val.slice(0, 80)
      continue
    }
    if (SUBTITLE_KEY_PATTERN.test(key) && !subtitle && sections.length === 0 && currentSection.fields.length === 0) {
      subtitle = val.slice(0, 120)
      continue
    }
    if (ACTION_KEY_PATTERN.test(key)) {
      if (actions.length < MAX_ACTIONS) {
        const act = parseActionPair(val)
        if (act) actions.push(act)
      }
      continue
    }
    if (fieldCount < MAX_FIELDS) {
      currentSection.fields.push(classifyStatusField(key, val))
      fieldCount++
    }
  }

  flushSection()
  if (!title && !subtitle && sections.length === 0 && actions.length === 0) return null
  return { id, title, subtitle, sections, actions, rawSource }
}

/** 统一入口：解析单个结构化状态块正文 */
export function parseStructuredStatusBody(
  body: string,
  id: string,
  rawSource: string,
): StructuredStatusCard | null {
  if (!body || !body.trim()) return null
  return tryParseJsonStatus(body, id, rawSource) ?? parseKeyValueStatus(body, id, rawSource)
}

/** 将行内 `[Status: k=v]` 条目转为标准 StructuredStatusCard（用于顶部 StatusBar 统一渲染） */
export function buildCardFromInlineStatus(
  entries: ReadonlyArray<{ key: string; value: string }>,
  id = 'inline-status',
): StructuredStatusCard | null {
  if (entries.length === 0) return null
  return {
    id,
    sections: [
      {
        title: '当前状态',
        fields: entries.slice(0, MAX_FIELDS).map((e) => classifyStatusField(e.key, e.value)),
      },
    ],
    actions: [],
    rawSource: entries.map((e) => `[Status: ${e.key}=${e.value}]`).join('\n'),
  }
}

/** 对比上一轮同名 meter 指标，附加数值变化 delta */
export function attachStatusMeterDeltas(
  card: StructuredStatusCard,
  prevCard: StructuredStatusCard | null | undefined,
): StructuredStatusCard {
  if (!prevCard) return card
  const prevValues = new Map<string, number>()
  for (const sec of prevCard.sections) {
    for (const f of sec.fields) {
      if (f.kind === 'meter') prevValues.set(f.key, f.value)
    }
  }
  if (prevValues.size === 0) return card

  return {
    ...card,
    sections: card.sections.map((sec) => ({
      ...sec,
      fields: sec.fields.map((f) => {
        if (f.kind !== 'meter') return f
        const prevVal = prevValues.get(f.key)
        if (prevVal === undefined) return f
        const diff = Math.round((f.value - prevVal) * 100) / 100
        return diff !== 0 ? { ...f, delta: diff } : f
      }),
    })),
  }
}
