import { describe, expect, it } from 'vitest'
import {
  detectStModernPreset,
  exportPresetToSillyTavern,
  normalizeImportedPreset,
  normalizePreset,
  upgradeFlatPresetToModular,
} from '../preset'

const SAMPLE_ST_PRESET = {
  name: '莫比乌斯测试预设',
  temperature: 1.05,
  top_p: 0.96,
  frequency_penalty: 0.15,
  presence_penalty: 0.2,
  openai_max_context: 32768,
  openai_max_tokens: 4096,
  assistant_prefill: '好的，接下来进入剧情：',
  continue_nudge_prompt: '请顺着最后一句自然续写。',
  impersonation_prompt: '以 {{user}} 的视角续写下一句。',
  personality_format: 'Personality: {{personality}}',
  scenario_format: 'Scenario: {{scenario}}',
  wi_format: '[World Info]\n{0}',
  prompt_post_processing: 'semi',
  custom_vendor_flag: 'keep-for-roundtrip',
  prompts: [
    {
      identifier: 'main',
      name: 'Main Prompt',
      role: 'system',
      content: '{{// 注释不该发给模型}}{{setvar::tone::冷峻}}Write {{char}} reply in {{getvar::tone}} tone.',
      system_prompt: true,
      marker: false,
      forbid_overrides: true,
    },
    {
      identifier: 'worldInfoBefore',
      name: 'World Info (before)',
      role: 'system',
      content: '',
      system_prompt: true,
      marker: true,
    },
    {
      identifier: 'charDescription',
      name: 'Char Description',
      role: 'system',
      content: '',
      system_prompt: true,
      marker: true,
    },
    {
      identifier: 'chatHistory',
      name: 'Chat History',
      role: 'system',
      content: '',
      system_prompt: true,
      marker: true,
    },
    {
      identifier: 'depth-style-rule',
      name: '深度文风规则',
      role: 'system',
      content: '保持克制短句，禁止总结。',
      injection_position: 1,
      injection_depth: 2,
      injection_order: 80,
      injection_trigger: ['normal', 'regenerate'],
    },
    {
      identifier: 'jailbreak',
      name: 'Post-History Instructions',
      role: 'system',
      content: 'Stay in character as {{char}}.',
      system_prompt: true,
      marker: false,
    },
    {
      identifier: 'orphan-module',
      name: '未在顺序表中的备用模块',
      role: 'user',
      content: '备用开关内容',
    },
  ],
  prompt_order: [
    {
      character_id: 100000,
      order: [
        { identifier: 'main', enabled: true },
        { identifier: 'charDescription', enabled: true },
        { identifier: 'chatHistory', enabled: true },
      ],
    },
    {
      character_id: 100001,
      order: [
        { identifier: 'main', enabled: true },
        { identifier: 'worldInfoBefore', enabled: true },
        { identifier: 'charDescription', enabled: true },
        { identifier: 'personaDescription', enabled: true },
        { identifier: 'chatHistory', enabled: true },
        { identifier: 'depth-style-rule', enabled: true },
        { identifier: 'jailbreak', enabled: false },
      ],
    },
  ],
}

describe('ST 现代预设适配器与条目归一化', () => {
  it('准确识别 SillyTavern 现代预设而非扁平预设', () => {
    expect(detectStModernPreset(SAMPLE_ST_PRESET)).toBe(true)
    expect(detectStModernPreset({ name: '扁平', main_prompt: 'hi' })).toBe(false)
    expect(detectStModernPreset({ name: '空数组', prompts: [] })).toBe(false)
  })

  it('导入 ST 现代预设时优先命中 character_id=100001 并落实 K1/K2/K3 决策', () => {
    const imported = normalizeImportedPreset(SAMPLE_ST_PRESET, {
      id: 'st-1',
      fallbackName: 'fallback',
    })

    expect(imported.sourceFormat).toBe('sillytavern')
    expect(imported.preset.promptMode).toBe('modular')
    expect(imported.preset.name).toBe('莫比乌斯测试预设')
    expect(imported.preset.maxContext).toBe(32768)
    // K1：默认置 0 沿用轻语动态预算，并在 summary / notices 中告知原上限
    expect(imported.preset.maxTokens).toBe(0)
    expect(imported.summary?.originalMaxTokens).toBe(4096)
    expect(imported.summary?.notices.some((n) => n.includes('4096'))).toBe(true)
    // K2：默认关闭轻语正文格式与心理描写契约防冲突
    expect(imported.preset.enableThoughtFormat).toBe(false)
    const entries = imported.preset.promptEntries ?? []
    expect(entries.find((e) => e.markerId === 'qingyuBodyFormat')?.enabled).toBe(false)
    expect(entries.find((e) => e.markerId === 'qingyuThoughtContract')?.enabled).toBe(false)
    expect(entries.find((e) => e.markerId === 'qingyuSpatial')?.enabled).toBe(true)
    expect(entries.find((e) => e.markerId === 'qingyuMemory')?.enabled).toBe(true)
    // K3 / post processing
    expect(imported.preset.promptPostProcessing).toBe('semi_strict')
    expect(imported.preset.assistantPrefill).toBe('好的，接下来进入剧情：')
    expect(imported.preset.auxiliaryPrompts?.continueNudge).toBe('请顺着最后一句自然续写。')

    // 顺序与启用态校验（100001 覆盖 100000）
    expect(imported.summary?.matchedOrderScope).toBe(100001)
    expect(entries.find((e) => e.id === 'main')?.forbidOverrides).toBe(true)
    expect(entries.find((e) => e.id === 'jailbreak')?.enabled).toBe(false)
    // prompt_order 提及的 personaDescription 自动补为 marker
    expect(entries.find((e) => e.id === 'personaDescription')?.marker).toBe(true)
    // 孤立条目追加在后且默认关闭（不丢数据）
    const orphan = entries.find((e) => e.id === 'orphan-module')
    expect(orphan).toBeDefined()
    expect(orphan?.enabled).toBe(false)
    expect(orphan?.role).toBe('user')

    // 深度条目字段保留
    const depthRule = entries.find((e) => e.id === 'depth-style-rule')
    expect(depthRule?.injectionPosition).toBe('in_chat')
    expect(depthRule?.injectionDepth).toBe(2)
    expect(depthRule?.injectionOrder).toBe(80)
    expect(depthRule?.injectionTrigger).toEqual(['normal', 'regenerate'])

    // 未支持顶层字段保留于 foreign 且不误报已支持字段
    expect(imported.unsupportedFields).toEqual(['custom_vendor_flag'])
    expect(imported.preset.foreign).toEqual({ custom_vendor_flag: 'keep-for-roundtrip' })
  })

  it('无 prompt_order 时回退 prompts[] 顺序，缺 chatHistory 时自动补充', () => {
    const imported = normalizeImportedPreset(
      {
        prompts: [
          { identifier: 'main', name: 'Main', content: 'Hello', role: 'system' },
          { identifier: 'extra', name: 'Extra', content: 'World', role: 'user', enabled: false },
        ],
      },
      { id: 'st-no-order', fallbackName: '无序预设' },
    )
    expect(imported.sourceFormat).toBe('sillytavern')
    expect(imported.preset.name).toBe('无序预设')
    expect(imported.summary?.matchedOrderScope).toBe('array_fallback')
    const entries = imported.preset.promptEntries ?? []
    expect(entries.some((e) => e.markerId === 'chatHistory')).toBe(true)
    expect(entries.find((e) => e.id === 'extra')?.enabled).toBe(false)
    expect(imported.preset.promptPostProcessing).toBe('merge')
  })

  it('导出为 ST 兼容 JSON 后再导入能往返保留核心条目、顺序、深度与扩展字段', () => {
    const first = normalizeImportedPreset(SAMPLE_ST_PRESET, { id: 'rt-1', fallbackName: 'RT' })
    const exported = exportPresetToSillyTavern(first.preset)

    expect(Array.isArray(exported.prompts)).toBe(true)
    expect(Array.isArray(exported.prompt_order)).toBe(true)
    // 不导出仅轻语内部使用的 qingyu* 槽位
    const exportedIds = (exported.prompts as Array<{ identifier: string }>).map((p) => p.identifier)
    expect(exportedIds.some((id) => id.startsWith('qingyu'))).toBe(false)
    expect(exported.custom_vendor_flag).toBe('keep-for-roundtrip')

    const second = normalizeImportedPreset(exported, { id: 'rt-2', fallbackName: 'RT2' })
    expect(second.sourceFormat).toBe('sillytavern')
    expect(second.preset.assistantPrefill).toBe(first.preset.assistantPrefill)
    expect(second.preset.promptPostProcessing).toBe('semi_strict')
    const secondDepth = second.preset.promptEntries?.find((e) => e.id === 'depth-style-rule')
    expect(secondDepth).toMatchObject({
      injectionPosition: 'in_chat',
      injectionDepth: 2,
      injectionOrder: 80,
      injectionTrigger: ['normal', 'regenerate'],
    })
  })

  it('扁平预设一键升级为条目编排后保留原提示词与思考开关', () => {
    const flat = normalizePreset({
      id: 'flat-1',
      name: '我的预设',
      systemPrompt: '主系统内容',
      jailbreak: '破限内容',
      enableThoughtFormat: false,
    })
    expect(flat.promptMode).toBeUndefined()
    const modular = upgradeFlatPresetToModular(flat)
    expect(modular.promptMode).toBe('modular')
    const entries = modular.promptEntries ?? []
    expect(entries.find((e) => e.id === 'main')?.content).toBe('主系统内容')
    expect(entries.find((e) => e.id === 'jailbreak')?.content).toBe('破限内容')
    expect(entries.find((e) => e.id === 'jailbreak')?.enabled).toBe(true)
    expect(entries.find((e) => e.markerId === 'qingyuThoughtContract')?.enabled).toBe(false)
    expect(entries.find((e) => e.markerId === 'qingyuBodyFormat')?.enabled).toBe(true)
    expect(entries.find((e) => e.markerId === 'qingyuSpatial')?.enabled).toBe(true)
  })
})
