import { describe, expect, it } from 'vitest'
import { buildContextMessagesFromData } from '../contextBuilder'
import { buildGroupContextMessagesFromData } from '../groupContextBuilder'
import { convertMessages } from '../promptConverters'
import { normalizeImportedPreset } from '../../preset'
import type { ContextBuildData } from '../../contextTypes'
import type { Character, Message, Settings } from '../../types'

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    id: 'char-1',
    name: '苏晚',
    avatar: '',
    description: '冷清书店老板',
    personality: '克制、敏锐',
    scenario: '雨夜旧书店',
    firstMessage: '欢迎光临。',
    exampleDialog: '苏晚：“要喝茶吗？”',
    tags: [],
    lorebookId: null,
    creator: 'test',
    createdAt: 1,
    updatedAt: 1,
    alternateGreetings: [],
    ...overrides,
  }
}

function makeMessages(): Message[] {
  return [
    { id: 'm1', sessionId: 's1', characterId: 'char-1', role: 'assistant', content: '门铃响了一声。', images: [], isEditing: false, timestamp: 100 },
    { id: 'm2', sessionId: 's1', characterId: 'char-1', role: 'user', content: '我收起伞走进店里。', images: [], isEditing: false, timestamp: 200 },
    { id: 'm3', sessionId: 's1', characterId: 'char-1', role: 'assistant', content: '她抬眼看过来。', images: [], isEditing: false, timestamp: 300 },
    { id: 'm4', sessionId: 's1', characterId: 'char-1', role: 'user', content: '今天有新书吗？', images: [], isEditing: false, timestamp: 400 },
  ]
}

function makeBuildData(preset: ContextBuildData['preset'], provider: 'openai' | 'claude' | 'gemini' = 'openai', character = makeCharacter()): ContextBuildData {
  const settings = {
    userName: '林羽',
    userDescription: '常客',
    userPersona: '安静',
    activeModel: provider === 'claude' ? 'claude-3-7-sonnet' : provider === 'gemini' ? 'gemini-2.5-pro' : 'gpt-4o',
    streamOutput: true,
    enableThoughtFormat: true,
    defaultNarrativeMode: 'immersive',
    scenarioInjectionMode: 'always',
    exampleDialogMode: 'always',
    personaInjection: { enabled: true, position: 'system', includeDescription: true, includePersona: true },
    connectionProfiles: [],
    activeProfileId: 'p1',
  } as unknown as Settings

  return {
    settings: {
      settings,
      profile: {
        name: '测试',
        provider,
        apiKey: 'k',
        baseUrl: 'https://example.com',
        model: settings.activeModel,
        maxContext: 32000,
      },
    },
    character,
    preset,
    chat: {
      sessions: [{
        id: 's1',
        characterId: 'char-1',
        title: '测试',
        messageCount: 4,
        lastMessage: '今天有新书吗？',
        memoryEnabled: false,
        memoryMode: 'manual',
        autoMemoryInterval: 10,
        memory: '',
        memoryUpdatedAt: 0,
        createdAt: 1,
        updatedAt: 400,
      }],
      currentSessionId: 's1',
      messages: makeMessages(),
      activeLorebookIds: [],
      semanticLoreHits: [],
      semanticFactsHits: [],
    },
    lorebooks: [],
    regexRules: [],
  }
}

const ST_PRESET_JSON = {
  name: '社区 ST 预设',
  temperature: 0.9,
  top_p: 0.95,
  openai_max_tokens: 2048,
  assistant_prefill: '苏晚轻轻颔首：',
  continue_nudge_prompt: '请紧接着上一句自然续写。',
  prompt_post_processing: 'merge',
  prompts: [
    {
      identifier: 'main',
      name: '主规则',
      role: 'system',
      content: '{{// 隐藏说明}}{{setvar::vibe::雨夜}}氛围={{getvar::vibe}}，角色={{char}}。',
      forbid_overrides: true,
    },
    { identifier: 'charDescription', name: '角色描述', marker: true, role: 'system', content: '' },
    { identifier: 'charPersonality', name: '角色性格', marker: true, role: 'system', content: '' },
    { identifier: 'chatHistory', name: '历史对话', marker: true, role: 'system', content: '' },
    {
      identifier: 'in-chat-depth',
      name: '深度防复读',
      role: 'system',
      content: '[深度约束] 承接{{getvar::vibe}}基调，禁止复述用户台词。',
      injection_position: 1,
      injection_depth: 1,
      injection_order: 50,
      injection_trigger: ['normal', 'regenerate'],
    },
    {
      identifier: 'jailbreak',
      name: '尾部指令',
      role: 'system',
      content: '[后置强化] 保持 {{char}} 口吻。',
    },
  ],
  prompt_order: [
    {
      character_id: 100001,
      order: [
        { identifier: 'main', enabled: true },
        { identifier: 'charDescription', enabled: true },
        { identifier: 'charPersonality', enabled: true },
        { identifier: 'chatHistory', enabled: true },
        { identifier: 'in-chat-depth', enabled: true },
        { identifier: 'jailbreak', enabled: true },
      ],
    },
  ],
}

describe('条目化 Prompt 编排引擎与跨供应商转换（M2）', () => {
  it('按 ST 编排顺序装配消息、展开跨条目宏与深度注入，且默认不注入冲突的轻语正文格式（K2）', () => {
    const { preset } = normalizeImportedPreset(ST_PRESET_JSON, { id: 'p-st', fallbackName: 'ST' })
    const result = buildContextMessagesFromData(makeBuildData(preset, 'openai'))

    const contents = result.messages.map((m) => m.content)
    // 注释消除 + 跨条目变量传递
    expect(contents[0]).toContain('氛围=雨夜，角色=苏晚。')
    expect(contents[0]).not.toContain('隐藏说明')

    // 深度 @1 条目插在倒数第 1 条消息（m4）之前
    const depthIdx = contents.findIndex((c) => c.includes('[深度约束] 承接雨夜基调'))
    const lastUserIdx = contents.findIndex((c) => c === '今天有新书吗？')
    expect(depthIdx).toBeGreaterThan(-1)
    expect(depthIdx).toBeLessThan(lastUserIdx)

    // 尾部指令位于最后一条用户消息之后
    const jbIdx = contents.findIndex((c) => c.includes('[后置强化]'))
    expect(jbIdx).toBeGreaterThan(lastUserIdx)

    // K2：ST 导入预设默认关闭轻语正文格式与 thought 契约
    expect(contents.some((c) => c.includes('【本轮回应范围】'))).toBe(false)
    expect(contents.some((c) => c.includes('【输出格式要求】'))).toBe(false)

    // 末尾 Assistant Prefill 生效
    const lastMsg = result.messages[result.messages.length - 1]
    expect(lastMsg.role).toBe('assistant')
    expect(lastMsg.isPrefill).toBe(true)
    expect(lastMsg.content).toBe('苏晚轻轻颔首：')
    expect(result.appliedPrefill).toBe('苏晚轻轻颔首：')
  })

  it('Claude 在 K3 merge 模式下只将头部连续 system 上提，保留历史中/尾部 system 位置并保留末尾 Prefill', () => {
    const { preset } = normalizeImportedPreset(ST_PRESET_JSON, { id: 'p-claude', fallbackName: 'ST' })
    const result = buildContextMessagesFromData(makeBuildData(preset, 'claude'))

    // 第 1 条是头部合并的 system，不含尾部后置强化或深度约束
    expect(result.messages[0].role).toBe('system')
    expect(result.messages[0].content).toContain('氛围=雨夜')
    expect(result.messages[0].content).not.toContain('[后置强化]')
    expect(result.messages[0].content).not.toContain('[深度约束]')

    // 尾部强化与深度约束均转为 user 留在原位置附近，不再被拉回顶部
    const nonSystem = result.messages.slice(1)
    expect(nonSystem.some((m) => m.role === 'user' && m.content.includes('[后置强化]'))).toBe(true)
    expect(nonSystem.some((m) => m.role === 'user' && m.content.includes('[深度约束]'))).toBe(true)

    // 末尾为 assistant prefill，不追加 [Continue]
    const last = result.messages[result.messages.length - 1]
    expect(last.role).toBe('assistant')
    expect(last.isPrefill).toBe(true)
    expect(last.content).toBe('苏晚轻轻颔首：')
  })

  it('续写模式下跳过默认 Prefill、过滤仅 normal/regenerate 的深度条目并采用 ST continue_nudge_prompt', () => {
    const { preset } = normalizeImportedPreset(ST_PRESET_JSON, { id: 'p-cont', fallbackName: 'ST' })
    const result = buildContextMessagesFromData(makeBuildData(preset, 'openai'), {
      continuation: true,
      generationType: 'continue',
    })

    expect(result.appliedPrefill).toBeUndefined()
    expect(result.messages.some((m) => m.isPrefill)).toBe(false)
    expect(result.messages.some((m) => m.content.includes('[深度约束]'))).toBe(false)
    expect(result.messages.some((m) => m.content.includes('请紧接着上一句自然续写。'))).toBe(true)
  })

  it('forbidOverrides=true 时忽略角色卡 systemPrompt，为 false 时允许覆盖', () => {
    const { preset } = normalizeImportedPreset(ST_PRESET_JSON, { id: 'p-ov', fallbackName: 'ST' })
    const charWithSys = makeCharacter({ systemPrompt: '来自角色卡的系统指令' })
    const resForbid = buildContextMessagesFromData(makeBuildData(preset, 'openai', charWithSys))
    expect(resForbid.messages.some((m) => m.content.includes('来自角色卡的系统指令'))).toBe(false)

    const unlocked = {
      ...preset,
      promptEntries: preset.promptEntries?.map((e) => (e.id === 'main' ? { ...e, forbidOverrides: false } : e)),
    }
    const resAllow = buildContextMessagesFromData(makeBuildData(unlocked, 'openai', charWithSys))
    expect(resAllow.messages.some((m) => m.content.includes('来自角色卡的系统指令'))).toBe(true)
  })

  it('空间画板护栏不可绕过：即使预设禁用 qingyuSpatial 槽位，启用空间上下文时仍强制注入', () => {
    const { preset } = normalizeImportedPreset(ST_PRESET_JSON, { id: 'p-sp', fallbackName: 'ST' })
    const disabledSpatialPreset = {
      ...preset,
      promptEntries: preset.promptEntries?.map((e) =>
        e.markerId === 'qingyuSpatial' ? { ...e, enabled: false } : e,
      ),
    }
    const data = makeBuildData(disabledSpatialPreset, 'openai')
    data.chat.sessions[0] = { ...data.chat.sessions[0], spatialWorldId: 'w1', spatialRuntimeId: 'r1' }
    data.spatialContext = {
      snapshotId: 'snap-12345678',
      text: '【当前空间位置】雨夜旧书店柜台前',
      minimalText: '【空间位置】旧书店',
      tokens: 20,
      minimalTokens: 10,
      cropped: [],
      characterOffstage: false,
      version: {
        worldId: 'w1',
        runtimeId: 'r1',
        bindingEpoch: 'e1',
        runtimeRevision: 1,
        worldFingerprint: 'fp1',
      },
    }
    const res = buildContextMessagesFromData(data)
    expect(res.messages.some((m) => m.content.includes('【当前空间位置】雨夜旧书店柜台前'))).toBe(true)
  })

  it('群聊上下文构建兼容条目化预设的前后段与深度注入', () => {
    const { preset } = normalizeImportedPreset(ST_PRESET_JSON, { id: 'p-grp', fallbackName: 'ST' })
    const out = buildGroupContextMessagesFromData({
      group: { name: '书店聚会', chatMode: 'mention' },
      members: [{ id: 'char-1', name: '苏晚', description: '老板', personality: '冷静' }],
      targetId: 'char-1',
      messages: [
        { characterId: '__user__', content: '大家晚上好。', timestamp: 100 },
        { characterId: 'char-1', content: '请坐。', timestamp: 200 },
        { characterId: '__user__', content: '苏晚你怎么看？', timestamp: 300 },
      ],
      userName: '林羽',
      settings: {},
      preset,
      profile: { provider: 'openai' },
      model: 'gpt-4o',
      maxContext: 32000,
      requestMaxTokens: 1024,
    })

    const contents = out.messages.map((m) => m.content)
    expect(contents.some((c) => c.includes('氛围=雨夜'))).toBe(true)
    expect(contents.some((c) => c.includes('[深度约束] 承接雨夜基调'))).toBe(true)
    expect(contents.some((c) => c.includes('[后置强化]'))).toBe(true)
  })

  it('convertMessages 在 Claude 下对末尾 Prefill 自动裁剪尾部空白且不追加 [Continue]', () => {
    const converted = convertMessages(
      'claude',
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '好的：   \n', isPrefill: true },
      ],
      { charName: '苏晚', userName: '林羽' },
      { postProcessing: 'merge' },
    )
    expect(converted[converted.length - 1]).toMatchObject({
      role: 'assistant',
      content: '好的：',
      isPrefill: true,
    })
  })
})
