/**
 * 代理地址解析、校验、脱敏与本地环回判定（渲染进程与主进程共用）。
 * 支持 http://、https://、socks5://（含 socks5h:// / socks://）。
 */

export type ProxyProtocol = 'http' | 'https' | 'socks5'

export interface ParsedProxyUrl {
  protocol: ProxyProtocol
  host: string
  port: number
  username: string
  password: string
  /** 脱敏后的代理地址（不含用户名密码），用于日志与错误提示 */
  sanitized: string
}

const DEFAULT_PORTS: Record<ProxyProtocol, number> = {
  http: 80,
  https: 443,
  socks5: 1080,
}

function normalizeProxyProtocol(protocol: string): ProxyProtocol | null {
  switch (protocol.toLowerCase()) {
    case 'http:':
      return 'http'
    case 'https:':
      return 'https'
    case 'socks5:':
    case 'socks5h:':
    case 'socks:':
      return 'socks5'
    default:
      return null
  }
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * 解析并校验代理地址。
 * - 空字符串返回 null（表示直连）。
 * - 非法格式或不支持的协议抛出中文可读错误。
 */
export function parseProxyUrl(proxyUrl: string | undefined | null): ParsedProxyUrl | null {
  const trimmed = (proxyUrl ?? '').trim()
  if (!trimmed) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('代理地址格式无效，请使用 http://、https:// 或 socks5:// 开头（例如 http://127.0.0.1:7890）')
  }

  const protocol = normalizeProxyProtocol(parsed.protocol)
  if (!protocol) {
    throw new Error('不支持的代理协议，仅支持 http://、https:// 或 socks5://')
  }

  const rawHost = stripIpv6Brackets(parsed.hostname)
  if (!rawHost) {
    throw new Error('代理地址缺少主机名（例如 http://127.0.0.1:7890）')
  }

  const port = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[protocol]
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('代理地址端口无效（范围应为 1-65535）')
  }

  const displayHost = rawHost.includes(':') ? `[${rawHost}]` : rawHost
  const sanitized = `${protocol}://${displayHost}:${port}`

  let username = ''
  let password = ''
  try {
    username = parsed.username ? decodeURIComponent(parsed.username) : ''
    password = parsed.password ? decodeURIComponent(parsed.password) : ''
  } catch {
    username = parsed.username
    password = parsed.password
  }

  return {
    protocol,
    host: rawHost,
    port,
    username,
    password,
    sanitized,
  }
}

/**
 * 校验代理地址，空值视为合法（表示直连）。
 * 返回错误提示文案；合法时返回 null。
 */
export function validateProxyUrl(proxyUrl: string | undefined | null): string | null {
  try {
    parseProxyUrl(proxyUrl)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : '代理地址格式无效'
  }
}

/** 脱敏代理地址中的用户名和密码，用于安全日志输出。 */
export function sanitizeProxyUrl(proxyUrl: string | undefined | null): string {
  const trimmed = (proxyUrl ?? '').trim()
  if (!trimmed) return ''
  try {
    return parseProxyUrl(trimmed)?.sanitized ?? ''
  } catch {
    return trimmed.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***@')
  }
}

/**
 * 判断目标 URL 是否为本地环回地址（localhost / 127.0.0.0/8 / ::1 / 0.0.0.0 / *.localhost）。
 * 本地模型（Ollama / vLLM / LM Studio / TabbyAPI）默认自动绕过代理直连。
 */
export function isLoopbackTarget(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl)
    const host = stripIpv6Brackets(parsed.hostname.toLowerCase())
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (host === '::1' || host === '0.0.0.0') return true
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
    return false
  } catch {
    return false
  }
}
