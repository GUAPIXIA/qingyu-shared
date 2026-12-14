import type { FrontendCardSettings, Settings } from './types'

export const DEFAULT_FRONTEND_CARD_SETTINGS: Required<FrontendCardSettings> = {
  nativeStatusCardEnabled: true,
  htmlCardEnabled: true,
  allowSandboxedScripts: true,
  allowRemoteImages: false,
  maxActiveSandboxes: 3,
}

export function resolveFrontendCardSettings(
  raw?: FrontendCardSettings | null,
): Required<FrontendCardSettings> {
  const maxActiveRaw = raw?.maxActiveSandboxes
  const maxActiveSandboxes =
    typeof maxActiveRaw === 'number' && Number.isFinite(maxActiveRaw)
      ? Math.max(1, Math.min(10, Math.round(maxActiveRaw)))
      : DEFAULT_FRONTEND_CARD_SETTINGS.maxActiveSandboxes
  return {
    nativeStatusCardEnabled:
      raw?.nativeStatusCardEnabled ?? DEFAULT_FRONTEND_CARD_SETTINGS.nativeStatusCardEnabled,
    htmlCardEnabled:
      raw?.htmlCardEnabled ?? DEFAULT_FRONTEND_CARD_SETTINGS.htmlCardEnabled,
    allowSandboxedScripts:
      raw?.allowSandboxedScripts ?? DEFAULT_FRONTEND_CARD_SETTINGS.allowSandboxedScripts,
    allowRemoteImages:
      raw?.allowRemoteImages ?? DEFAULT_FRONTEND_CARD_SETTINGS.allowRemoteImages,
    maxActiveSandboxes,
  }
}

export function getDefaultSettings(): Settings {
  return {
    providers: {
      openai: { type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      claude: { type: 'claude', baseUrl: 'https://api.anthropic.com', model: 'claude-3-5-sonnet-20241022' },
      gemini: { type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-1.5-flash' },
      ollama: { type: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3.2' },
      openrouter: { type: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
      vllm: { type: 'vllm', baseUrl: 'http://localhost:8000/v1', model: 'qwen2.5-7b-instruct' },
      lmstudio: { type: 'lmstudio', baseUrl: 'http://localhost:1234/v1', model: 'qwen2.5-7b-instruct' },
      tabby: { type: 'tabby', baseUrl: 'http://localhost:5000/v1', model: 'model' },
      deepseek: { type: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
      groq: { type: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
      siliconflow: { type: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
    },
    connectionProfiles: [],
    activeProfileId: null,
    activeModel: 'gpt-4o-mini',
    activePresetId: 'builtin-default',
    activeCharacterId: null,
    activeSessionId: null,
    theme: 'system',
    themeColor: 'amber',
    fontSize: 'comfortable',
    fontSizeCustom: 0,
    bubbleStyle: 'round',
    messageSpacing: 20,
    messageWidth: 768,
    streamOutput: true,
    spatialBoardEnabled: false,
    autoScroll: true,
    defaultMemoryEnabled: false,
    defaultNarrativeMode: 'immersive',
    continueIntensity: 'active',
    continueLength: 'standard',
    defaultResponseLength: 'auto',
    reasoningEffort: 'auto',
    autoTailRepairEnabled: true,
    ttsEnabled: false,
    ttsModels: [],
    activeTTSModelId: null,
    imageGenModels: [],
    activeImageGenModelId: null,
    visionModels: [],
    activeVisionModelId: null,
    userName: '用户',
    userDescription: '',
    userPersona: '',
    activePersonaId: null,
    defaultPersonaId: null,
    htmlRendering: false,
    // 字符数 chip 默认关闭：阅读流里属开发者视角元信息，可在快捷设置打开
    showTokenCount: false,
    enableThoughtFormat: true,
    autoExpandThought: false,
    exampleDialogMode: 'always',
    // 场景通常描述开场状态；默认仅首轮发送，避免后续剧情被反复拉回初始场景。
    scenarioInjectionMode: 'first_turn',
    coverBlurStrength: 8,
    enableUsageTracking: true,
    promptCachingEnabled: true,
    useCoverAsBackground: false,
    translationTargetLang: '中文',
    coverProxyUrl: '',
    chatProxyUrl: '',
    chatProxyFallbackDirect: true,
    fontFamily: 'system',
    customFontId: null,
    semanticTrigger: {
      enabled: true,
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'nomic-embed-text',
      apiKey: '',
      thresholdMode: 'auto',
      threshold: 0.3,
      maxResults: 3,
    },
    localModels: {
      retrievalMode: 'auto',
      autoIndex: true,
      updatePolicy: 'auto',
      idleOnly: true,
      batchSize: 8,
    },
    personaInjection: {
      enabled: true,
      position: 'system',
      includeDescription: true,
      includePersona: true,
    },
    contextCompression: {
      enabled: true,
      minDropTokens: 2000,
    },
    autoTitle: true,
    // W10：G1 已通过；新安装默认启用，存量明确值由 v3→v4 迁移保留。
    reasoningGateEnabled: true,
    frontendCards: { ...DEFAULT_FRONTEND_CARD_SETTINGS },
    trustedWidgetCharacterIds: [],
  }
}
