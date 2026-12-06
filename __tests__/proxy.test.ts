import { describe, expect, it } from 'vitest'
import { isLoopbackTarget, parseProxyUrl, sanitizeProxyUrl, validateProxyUrl } from '../proxy'

describe('proxy 工具函数', () => {
  it('空字符串视为直连', () => {
    expect(parseProxyUrl('')).toBeNull()
    expect(parseProxyUrl('   ')).toBeNull()
    expect(parseProxyUrl(undefined)).toBeNull()
    expect(validateProxyUrl('')).toBeNull()
  })

  it('正确解析 http / https / socks5 / socks5h 代理与默认端口', () => {
    expect(parseProxyUrl('http://127.0.0.1:7890')).toEqual({
      protocol: 'http',
      host: '127.0.0.1',
      port: 7890,
      username: '',
      password: '',
      sanitized: 'http://127.0.0.1:7890',
    })
    expect(parseProxyUrl('https://proxy.example.com')).toMatchObject({
      protocol: 'https',
      host: 'proxy.example.com',
      port: 443,
      sanitized: 'https://proxy.example.com:443',
    })
    expect(parseProxyUrl('socks5h://user%40a:p%3Ass@127.0.0.1:1080')).toEqual({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      username: 'user@a',
      password: 'p:ss',
      sanitized: 'socks5://127.0.0.1:1080',
    })
    expect(parseProxyUrl('socks5://[::1]:1080')).toMatchObject({
      protocol: 'socks5',
      host: '::1',
      port: 1080,
      sanitized: 'socks5://[::1]:1080',
    })
  })

  it('拒绝非法代理格式与不支持协议', () => {
    expect(validateProxyUrl('127.0.0.1:7890')).toContain('格式无效')
    expect(validateProxyUrl('ftp://127.0.0.1:21')).toContain('不支持的代理协议')
    expect(validateProxyUrl('http://')).toContain('格式无效')
  })

  it('sanitizeProxyUrl 擦除用户名密码', () => {
    expect(sanitizeProxyUrl('http://alice:secret123@127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(sanitizeProxyUrl('socks5://bob:pwd@proxy.local:1080')).toBe('socks5://proxy.local:1080')
    expect(sanitizeProxyUrl('')).toBe('')
  })

  it('isLoopbackTarget 识别本地环回地址并放行远程地址', () => {
    expect(isLoopbackTarget('http://localhost:11434/api/chat')).toBe(true)
    expect(isLoopbackTarget('http://api.localhost:8000/v1')).toBe(true)
    expect(isLoopbackTarget('http://127.0.0.1:1234/v1/chat/completions')).toBe(true)
    expect(isLoopbackTarget('http://127.0.1.5:8080/v1')).toBe(true)
    expect(isLoopbackTarget('http://[::1]:11434/api/tags')).toBe(true)
    expect(isLoopbackTarget('http://0.0.0.0:8000/v1')).toBe(true)

    expect(isLoopbackTarget('https://api.openai.com/v1/chat/completions')).toBe(false)
    expect(isLoopbackTarget('https://192.168.1.10:8000/v1')).toBe(false)
  })
})
