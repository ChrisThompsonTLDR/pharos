import { hasControlCharacter } from '../controlCharacters'

export function readCookie(header: string | null, name: string): string | undefined {
  if (header === null) {
    return undefined
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1 || part.slice(0, separator).trim() !== name) {
      continue
    }
    try {
      return decodeURIComponent(part.slice(separator + 1).trim())
    } catch {
      return undefined
    }
  }
  return undefined
}

export function serializeCookie(
  name: string,
  value: string,
  options: { expire?: boolean; maxAgeSeconds?: number } = {},
): string {
  const base = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax`
  if (options.expire === true) {
    return `${base}; Max-Age=0`
  }
  return options.maxAgeSeconds === undefined ? base : `${base}; Max-Age=${options.maxAgeSeconds}`
}

const sameSitePath = /^\/(?:[^/\\]|$)/
const loginPath = /^\/login\/?(?:[?#]|$)/

function isSameSitePath(value: string): boolean {
  return !hasControlCharacter(value) && sameSitePath.test(value)
}

export function safeNext(value: string | null): string {
  if (value === null || !isSameSitePath(value) || loginPath.test(value)) {
    return '/'
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return '/'
  }
  return isSameSitePath(decoded) ? value : '/'
}
