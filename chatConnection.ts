import type { ConnectionProfile, Settings } from './types'

/** 本次文本请求的内存配置；不得持久化到任务或功能历史。 */
export interface ActiveChatProfile {
  name: string
  provider: ConnectionProfile['provider']
  apiKey: string
  baseUrl: string
  model: string
  maxContext: number
  useInstructTemplate?: boolean
  proxyMode?: ConnectionProfile['proxyMode']
  /** 已按连接覆盖规则解析出的代理地址：'' 表示强制直连或无代理，非空字符串表示使用该代理，undefined 表示由主进程兜底解析 */
  proxyUrl?: string
  capabilityOverride?: ConnectionProfile['capabilityOverride']
}

/**
 * 解析单条对话连接实际应使用的代理地址。
 * - direct：返回 ''（强制直连，忽略全局代理）
 * - custom：返回连接自定义 proxyUrl（去除首尾空白；为空则视作直连 ''）
 * - inherit / 缺省：若传入了全局 chatProxyUrl 则返回其裁剪值；未传入时返回 undefined 交由主进程读盘解析
 */
export function resolveProfileProxyUrl(
  profile: Pick<ConnectionProfile, 'proxyMode' | 'proxyUrl'> | null | undefined,
  globalChatProxyUrl?: string,
): string | undefined {
  if (profile?.proxyMode === 'direct') return ''
  if (profile?.proxyMode === 'custom') return profile.proxyUrl?.trim() ?? ''
  if (globalChatProxyUrl !== undefined) return globalChatProxyUrl.trim()
  return undefined
}

/** 请求执行范围内保留，配置切换后下一次请求重新创建。 */
export interface ChatConfigurationSnapshot {
  settings: Settings
  profile: ActiveChatProfile | null
}

export function snapshotChatConfiguration(settings: Settings): ChatConfigurationSnapshot {
  return { settings: { ...settings }, profile: resolveChatProfile(settings) }
}

/**
 * 主对话和文本功能的唯一有效连接解析规则。
 * 在实际请求开始时调用；内部重试传递此返回值，手动重试重新解析。
 * 不回退到其他档案，也不修改保存的档案默认模型。
 */
export function resolveChatProfile(
  settings: Pick<Settings, 'activeProfileId' | 'activeModel' | 'connectionProfiles'> & Partial<Pick<Settings, 'chatProxyUrl'>>,
): ActiveChatProfile | null {
  if (!settings.activeProfileId) return null
  const profile = settings.connectionProfiles.find(item => item.id === settings.activeProfileId)
  if (!profile) return null
  const proxyUrl = resolveProfileProxyUrl(profile, settings.chatProxyUrl)
  return {
    name: profile.name,
    provider: profile.provider,
    apiKey: profile.apiKey,
    baseUrl: profile.baseUrl,
    model: settings.activeModel || profile.model,
    maxContext: profile.maxContext || 0,
    useInstructTemplate: profile.useInstructTemplate,
    ...(profile.proxyMode ? { proxyMode: profile.proxyMode } : {}),
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    capabilityOverride: profile.capabilityOverride ? { ...profile.capabilityOverride } : undefined,
  }
}
