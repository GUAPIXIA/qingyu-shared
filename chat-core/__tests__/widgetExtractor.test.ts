import { describe, it, expect } from 'vitest'
import {
  attachStatusMeterDeltas,
  buildCardFromInlineStatus,
  classifyStatusField,
  parseInlineStatusEntries,
  parseStructuredStatusBody,
} from '../statusWidget'
import {
  computeMessageWidgetWindow,
  extractLatestStatusPair,
  extractMessageWidgets,
  extractPrimaryStatusCard,
  hasInteractiveScript,
  looksLikeFrontendHtmlCard,
  MAX_WIDGET_SOURCE_BYTES,
  MAX_WIDGETS_PER_MESSAGE,
  stripWidgetBlocksForTts,
} from '../widgetExtractor'
import { resolveFrontendCardSettings } from '../../defaults'

describe('statusWidget（轨 A 原生状态面板解析）', () => {
  it('解析轻量类 YAML / 键值对状态块（含分组、进度条、标签、互动项）', () => {
    const body = [
      'title: 苏晚 · 状态面板',
      'subtitle: 21:30 · 旧城区雨夜咖啡馆',
      '[基础状态]',
      '好感度: 72/100',
      '警觉度: 25%',
      '心情: 表面平静，实则紧张',
      '[背包]',
      '物品: 旧钥匙, 浸湿的信封, 折刀',
      '[互动]',
      'action: 递出热咖啡 | 我将温热的咖啡推到她面前，轻声说「先暖暖手。」',
      '- 询问信封 | 我目光落在她衣袋边角露出的信封上。',
    ].join('\n')

    const card = parseStructuredStatusBody(body, 'status-1', body)
    expect(card).not.toBeNull()
    expect(card?.title).toBe('苏晚 · 状态面板')
    expect(card?.subtitle).toBe('21:30 · 旧城区雨夜咖啡馆')
    expect(card?.sections).toHaveLength(2)
    expect(card?.sections[0].title).toBe('基础状态')
    expect(card?.sections[0].fields).toEqual([
      { kind: 'meter', key: '好感度', value: 72, max: 100 },
      { kind: 'meter', key: '警觉度', value: 25, max: 100, unit: '%' },
      { kind: 'text', key: '心情', value: '表面平静，实则紧张' },
    ])
    expect(card?.sections[1].fields).toEqual([
      { kind: 'tags', key: '物品', tags: ['旧钥匙', '浸湿的信封', '折刀'] },
    ])
    expect(card?.actions).toEqual([
      { label: '递出热咖啡', fillText: '我将温热的咖啡推到她面前，轻声说「先暖暖手。」' },
      { label: '询问信封', fillText: '我目光落在她衣袋边角露出的信封上。' },
    ])
  })

  it('容错解析 JSON 状态块（允许尾随逗号、嵌套分组与对象 meter）', () => {
    const body = `{
      "title": "冒险状态",
      "体力": { "value": 80, "max": 100, "unit": "HP" },
      "属性": {
        "魔力": "45/60 MP",
        "状态": ["湿透", "微寒",],
      },
      "actions": [
        { "label": "生火取暖", "fillText": "我找来干柴点燃篝火。" },
      ],
    }`
    const card = parseStructuredStatusBody(body, 'status-json', body)
    expect(card).not.toBeNull()
    expect(card?.title).toBe('冒险状态')
    expect(card?.sections.some((s) => s.title === '概览')).toBe(true)
    expect(card?.sections.some((s) => s.title === '属性')).toBe(true)
    const overview = card!.sections.find((s) => s.title === '概览')!
    expect(overview.fields[0]).toEqual({ kind: 'meter', key: '体力', value: 80, max: 100, unit: 'HP' })
    expect(card?.actions).toEqual([{ label: '生火取暖', fillText: '我找来干柴点燃篝火。' }])
  })

  it('兼容既有行内 [Status: k=v] 与 【状态: k=v】 并支持转为结构化卡', () => {
    const text = '她转身望向窗外。[Status: 好感度=65/100] 【状态: 心情=平静】'
    const entries = parseInlineStatusEntries(text)
    expect(entries).toEqual([
      { key: '好感度', value: '65/100' },
      { key: '心情', value: '平静' },
    ])
    const card = buildCardFromInlineStatus(entries)
    expect(card?.sections[0].fields[0]).toEqual({ kind: 'meter', key: '好感度', value: 65, max: 100 })
  })

  it('跨轮对比计算同名 meter 数值变化 delta', () => {
    const prev = parseStructuredStatusBody('好感度: 60/100\n体力: 80/100', 'p', '')
    const curr = parseStructuredStatusBody('好感度: 68/100\n体力: 75/100\n信任: 50%', 'c', '')
    const diffed = attachStatusMeterDeltas(curr!, prev)
    const fields = diffed.sections[0].fields
    expect(fields[0]).toMatchObject({ kind: 'meter', key: '好感度', value: 68, delta: 8 })
    expect(fields[1]).toMatchObject({ kind: 'meter', key: '体力', value: 75, delta: -5 })
    expect(fields[2]).toMatchObject({ kind: 'meter', key: '信任', value: 50 })
    expect('delta' in fields[2]).toBe(false)
  })

  it('classifyStatusField 正确区分非法 0 分母，不产生 NaN', () => {
    expect(classifyStatusField('比例', '10/0')).toEqual({ kind: 'text', key: '比例', value: '10/0' })
  })
})

describe('widgetExtractor（双轨小组件提取与安全静态检测）', () => {
  it('提取 ```status 围栏与 <status> 标签并保留干净叙事正文', () => {
    const content = [
      '雨点敲打着玻璃窗。',
      '',
      '```status',
      'title: 夜雨档案',
      '好感度: 70/100',
      '```',
      '',
      '她轻轻抬起眼眸。',
    ].join('\n')

    const res = extractMessageWidgets(content)
    expect(res.narrativeText).toBe('雨点敲打着玻璃窗。\n\n她轻轻抬起眼眸。')
    expect(res.statusCards).toHaveLength(1)
    expect(res.statusCards[0].title).toBe('夜雨档案')
    expect(res.htmlWidgets).toHaveLength(0)

    const xmlRes = extractMessageWidgets('正文\n<status>\n体力: 90/100\n</status>')
    expect(xmlRes.narrativeText).toBe('正文')
    expect(xmlRes.statusCards).toHaveLength(1)
  })

  it('提取社区 ```html 围栏与裸顶层 <style>+<div> 美化卡，不误伤普通代码块或短标签', () => {
    const cardHtml = [
      '<style>.card{padding:12px;border:1px solid #444}</style>',
      '<div class="card"><h3>角色档案</h3><p>体力 80/100</p></div>',
    ].join('\n')
    const rawMsg = `她推开门走进来。\n\n${cardHtml}\n\n随后合上了雨伞。`
    const res = extractMessageWidgets(rawMsg)
    expect(res.narrativeText).toBe('她推开门走进来。\n\n随后合上了雨伞。')
    expect(res.htmlWidgets).toHaveLength(1)
    expect(res.htmlWidgets[0].sourceKind).toBe('raw_html')
    expect(res.htmlWidgets[0].hasScript).toBe(false)

    // 普通短 html 示例不应误提取为美化卡
    const codeExample = '示例代码：\n```html\n<b>hello</b>\n```\n结束'
    const res2 = extractMessageWidgets(codeExample)
    expect(res2.htmlWidgets).toHaveLength(0)
    expect(res2.narrativeText).toContain('<b>hello</b>')

    // 非 html 围栏内的 HTML 不应被裸块扫描抽走
    const jsCode = '```ts\nconst s = `<style>.a{}</style><div class="box"><span>1</span><span>2</span></div>`\n```'
    const res3 = extractMessageWidgets(jsCode)
    expect(res3.htmlWidgets).toHaveLength(0)
    expect(res3.narrativeText).toContain('const s =')
  })

  it('保护 <thought> 块内的示例状态块与 HTML 片段不被误提取', () => {
    const content = [
      '<thought>考虑输出 ```status\n好感度: 10/100\n``` 和 <div class="x"><p>a</p><p>b</p></div></thought>',
      '她安静地看着你。',
    ].join('\n')
    const res = extractMessageWidgets(content)
    expect(res.statusCards).toHaveLength(0)
    expect(res.htmlWidgets).toHaveLength(0)
    expect(res.narrativeText).toContain('<thought>')
  })

  it('hasInteractiveScript 精准拦截 script / on* 事件 / javascript: / 危险嵌入标签', () => {
    expect(hasInteractiveScript('<style>.a{}</style><div class="a"><p>静态</p></div>')).toBe(false)
    expect(hasInteractiveScript('<div class="a"></div><script>alert(1)</script>')).toBe(true)
    expect(hasInteractiveScript('<button onclick="alert(1)">点我</button>')).toBe(true)
    expect(hasInteractiveScript('<img src=x onerror=fetch(1)>')).toBe(true)
    expect(hasInteractiveScript('<a href="javascript:alert(1)">link</a>')).toBe(true)
    expect(hasInteractiveScript('<iframe src="https://evil.test"></iframe>')).toBe(true)
    expect(hasInteractiveScript('<meta http-equiv="refresh" content="0;url=https://evil.test">')).toBe(true)
  })

  it('流式期对未闭合状态块与未闭合 HTML 卡产出 pendingWidgets 占位并避免半截源码暴露', () => {
    const streamingStatus = '她叹了口气。\n```status\n好感度: 75/100\n心情: '
    const r1 = extractMessageWidgets(streamingStatus, { phase: 'streaming' })
    expect(r1.narrativeText).toBe('她叹了口气。')
    expect(r1.pendingWidgets).toHaveLength(1)
    expect(r1.pendingWidgets[0].kind).toBe('status')

    const streamingHtml = '雨夜寂静。\n<style>.hud{color:red;padding:12px;border:1px solid #333;background:#111}</style><div class="hud">加载中'
    const r2 = extractMessageWidgets(streamingHtml, { phase: 'streaming' })
    expect(r2.narrativeText).toBe('雨夜寂静。')
    expect(r2.htmlWidgets).toHaveLength(0)
    expect(r2.pendingWidgets).toHaveLength(1)
    expect(r2.pendingWidgets[0].kind).toBe('html')
  })

  it('强制执行单块体积上限（128KB）与单消息小组件数量上限（4）', () => {
    const huge = `<style>.a{}</style><div class="a">${'x'.repeat(MAX_WIDGET_SOURCE_BYTES + 2048)}</div>`
    const rHuge = extractMessageWidgets(`\`\`\`qingyu-widget\n${huge}\n\`\`\``)
    expect(rHuge.htmlWidgets).toHaveLength(1)
    expect(rHuge.htmlWidgets[0].truncated).toBe(true)
    expect(rHuge.htmlWidgets[0].html.length).toBe(MAX_WIDGET_SOURCE_BYTES)

    const many = Array.from({ length: MAX_WIDGETS_PER_MESSAGE + 2 }, (_, i) =>
      `\`\`\`qingyu-widget\n<div class="c">card-${i}</div>\n\`\`\``).join('\n\n')
    const rMany = extractMessageWidgets(many)
    expect(rMany.htmlWidgets).toHaveLength(MAX_WIDGETS_PER_MESSAGE)
  })

  it('extractLatestStatusPair 从历史中提取最新与上一轮状态卡（混合结构化与行内）', () => {
    const msgs = [
      { role: 'assistant', content: '开场白 [Status: 好感度=50/100]' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '回应\n```status\n好感度: 62/100\n心情: 开心\n```' },
    ]
    const pair = extractLatestStatusPair(msgs)
    expect(pair.latest).not.toBeNull()
    expect(pair.previous).not.toBeNull()
    const withDelta = attachStatusMeterDeltas(pair.latest!, pair.previous)
    expect(withDelta.sections[0].fields[0]).toMatchObject({ key: '好感度', value: 62, delta: 12 })
    expect(extractPrimaryStatusCard('普通消息无状态')).toBeNull()
  })

  it('stripWidgetBlocksForTts 剔除状态面板、行内 Status 与 HTML 美化卡，保留自然语言', () => {
    const raw = [
      '「今晚风很大。」',
      '```status',
      '好感度: 80/100',
      '```',
      '<style>.box{padding:8px}</style><div class="box"><p>背包：铁剑</p></div>',
      '[Status: 心情=愉快] 【状态: 地点=城门】',
      '她把披风裹紧了些。',
    ].join('\n')
    const cleaned = stripWidgetBlocksForTts(raw)
    expect(cleaned).toContain('今晚风很大')
    expect(cleaned).toContain('她把披风裹紧了些')
    expect(cleaned).not.toContain('好感度')
    expect(cleaned).not.toContain('铁剑')
    expect(cleaned).not.toContain('城门')
  })

  it('looksLikeFrontendHtmlCard 过滤过短片段并识别典型美化卡', () => {
    expect(looksLikeFrontendHtmlCard('<div>hi</div>')).toBe(false)
    expect(looksLikeFrontendHtmlCard('<div style="padding:8px"><span>角色状态</span><b>80/100</b></div>')).toBe(true)
  })

  it('resolveFrontendCardSettings 钳位 maxActiveSandboxes 到 [1, 10] 并应用默认值', () => {
    expect(resolveFrontendCardSettings(undefined)).toEqual({
      nativeStatusCardEnabled: true,
      htmlCardEnabled: true,
      allowSandboxedScripts: true,
      allowRemoteImages: false,
      maxActiveSandboxes: 3,
    })
    expect(resolveFrontendCardSettings({ maxActiveSandboxes: 0 }).maxActiveSandboxes).toBe(1)
    expect(resolveFrontendCardSettings({ maxActiveSandboxes: 99 }).maxActiveSandboxes).toBe(10)
  })

  it('computeMessageWidgetWindow 执行 K4 活跃沙箱窗口上限并映射跨轮状态对照卡', () => {
    const htmlCard = '<style>.c{padding:4px}</style><div class="c"><b>卡</b><p>内容</p></div>'
    const msgs = [
      { id: 'm1', role: 'assistant', content: `轮次1\n${htmlCard}\n\`\`\`status\n好感度: 50/100\n\`\`\`` },
      { id: 'm2', role: 'user', content: htmlCard },
      { id: 'm3', role: 'assistant', content: `轮次2\n${htmlCard}\n\`\`\`status\n好感度: 58/100\n\`\`\`` },
      { id: 'm4', role: 'assistant', content: `轮次3\n${htmlCard}` },
      { id: 'm5', role: 'assistant', content: `轮次4\n${htmlCard}` },
    ]
    const win = computeMessageWidgetWindow(msgs, 2)
    expect([...win.activeSandboxMessageIds]).toEqual(['m4', 'm5'])
    expect(win.activeSandboxMessageIds.has('m1')).toBe(false)
    expect(win.activeSandboxMessageIds.has('m2')).toBe(false)
    expect(win.prevStatusCardByMessageId.has('m1')).toBe(false)
    expect(win.prevStatusCardByMessageId.get('m3')?.sections[0].fields[0]).toMatchObject({
      key: '好感度',
      value: 50,
    })
  })

  it('支持裸 <!DOCTYPE html><html>...</html> 提取及展示层正则前置联动 K4 活跃窗口', () => {
    const docHtml = '<!DOCTYPE html><html lang="zh-CN"><head><style>body{margin:0}</style></head><body><div>完整文档卡</div></body></html>'
    const res = extractMessageWidgets(`正文前\n\n${docHtml}\n\n正文后`)
    expect(res.narrativeText).toBe('正文前\n\n正文后')
    expect(res.htmlWidgets).toHaveLength(1)
    expect(res.htmlWidgets[0].html).toContain('完整文档卡')

    const displayRules = [
      {
        id: 'open-rx',
        name: '开场白',
        pattern: '【大凉龙虎传】',
        flags: 'gi',
        replacement: `\`\`\`html\n${docHtml}\n\`\`\``,
        enabled: true,
        scope: 'output' as const,
        stage: 'markdown' as const,
      },
    ]
    const win = computeMessageWidgetWindow(
      [{ id: 'm-open', role: 'assistant', content: '【大凉龙虎传】' }],
      3,
      { displayRegexRules: displayRules },
    )
    expect(win.activeSandboxMessageIds.has('m-open')).toBe(true)
  })
})
