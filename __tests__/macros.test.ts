import { describe, expect, it } from 'vitest'
import { expandMacros } from '../chat-core/macros'

describe('macros（含 ST 现代预设高频宏兼容）', () => {
  const baseCtx = { userName: '林羽', charName: '苏晚' }

  it('消除单行与跨行 {{// ...}} 注释宏', () => {
    const out = expandMacros('开头{{// 隐藏注释\n第二行注释}}正文{{//尾注}}', baseCtx)
    expect(out).toBe('开头正文')
  })

  it('支持同段内及跨条目共享 vars 的 setvar / getvar / addvar', () => {
    const vars = new Map<string, string>()
    const first = expandMacros('{{setvar::mood::冷静}}{{setvar::count::2}}状态：{{getvar::mood}}', {
      ...baseCtx,
      vars,
    })
    expect(first).toBe('状态：冷静')

    const second = expandMacros('{{addvar::count::3}}计数={{getvar::count}}，风格={{getvar::mood}}', {
      ...baseCtx,
      vars,
    })
    expect(second).toBe('计数=5，风格=冷静')
  })

  it('支持 {{trim}} 消除紧邻空白与换行', () => {
    const out = expandMacros('第一行\n  {{trim}}  \n第二行', baseCtx)
    expect(out).toBe('第一行第二行')
  })

  it('支持 {{weekday}} 并保留未注册宏原样', () => {
    const out = expandMacros('今天是{{weekday}}，保留{{not_a_macro}}', baseCtx)
    expect(out).toMatch(/^今天是星期[日一二三四五六]，保留\{\{not_a_macro\}\}$/)
  })
})
