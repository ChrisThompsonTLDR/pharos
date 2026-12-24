import { describe, expect, it } from 'vitest'
import { readCookie, safeNext, serializeCookie } from './cookies'

describe('cookies', () => {
  it('reads a named cookie and returns nothing for a missing header or cookie', () => {
    expect(readCookie('a=1; b=two%20words; c=', 'b')).toBe('two words')
    expect(readCookie('a=1; c=', 'c')).toBe('')
    expect(readCookie('a=1', 'b')).toBeUndefined()
    expect(readCookie(null, 'a')).toBeUndefined()
  })

  it('treats an undecodable value as absent and does not let it break other cookies', () => {
    expect(readCookie('other=%; __Host-s=abc', '__Host-s')).toBe('abc')
    expect(readCookie('__Host-s=%; other=1', '__Host-s')).toBeUndefined()
    expect(readCookie('__Host-s=%E0%A4%A', '__Host-s')).toBeUndefined()
  })

  it('serializes a cookie that is Secure, HttpOnly and SameSite=Lax by default', () => {
    expect(serializeCookie('__Host-x', 'v')).toBe(
      '__Host-x=v; Path=/; HttpOnly; Secure; SameSite=Lax',
    )
  })

  it('serializes an expired cookie to clear it', () => {
    expect(serializeCookie('__Host-x', '', { expire: true })).toBe(
      '__Host-x=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
    )
  })
})

describe('safeNext', () => {
  it('keeps a same-site path with its query', () => {
    expect(safeNext('/workflows?status=error')).toBe('/workflows?status=error')
  })

  it.each([
    null,
    '',
    'workflows',
    '//evil.example',
    '/\\evil.example',
    'https://evil.example/',
    '/login',
    '/login/',
    '/login/?next=/x',
    '/login?next=/x',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r/evil.example',
    '/\u0000/evil.example',
    '/\u007f/evil.example',
    '/%09/evil.example',
    '/%0a/evil.example',
    '/%0D/evil.example',
    '/%2f/evil.example',
    '/%5cevil.example',
    '/%',
    '/a\tb',
  ])('sends %s to the overview instead', (value) => {
    expect(safeNext(value)).toBe('/')
  })
})
