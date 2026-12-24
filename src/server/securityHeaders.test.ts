import { describe, expect, it } from 'vitest'
import {
  contentSecurityPolicy,
  cspHeaderName,
  newNonce,
  withSecurityHeaders,
} from './securityHeaders'

describe('the Content-Security-Policy', () => {
  it('differs per response and carries the nonce in script-src only', () => {
    const first = newNonce()
    const second = newNonce()
    expect(first).not.toBe(second)
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    const policy = contentSecurityPolicy(first)
    expect(policy).toContain(`script-src 'nonce-${first}' 'strict-dynamic'`)
    expect(policy).not.toContain(second)
  })

  it('forbids other origins, plugins, base rewrites and framing', () => {
    const directives = contentSecurityPolicy('abc').split('; ')
    expect(directives).toEqual(
      expect.arrayContaining([
        "default-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
        "style-src-attr 'unsafe-inline'",
      ]),
    )
  })
})

describe('the headers every response carries', () => {
  it('forbids framing, sniffing and cross-origin referrers, and caching of pages', () => {
    const response = withSecurityHeaders(
      new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    )
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('same-origin')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('keeps a cache policy a route set itself', () => {
    const response = withSecurityHeaders(
      new Response(null, { headers: { 'cache-control': 'private, max-age=60' } }),
    )
    expect(response.headers.get('cache-control')).toBe('private, max-age=60')
  })

  it('sends its Content-Security-Policy as Report-Only, so a violation is reported and nothing is blocked', () => {
    expect(cspHeaderName).toBe('Content-Security-Policy-Report-Only')
  })

  it('applies to JSON replies and redirects', () => {
    expect(withSecurityHeaders(Response.json({})).headers.get('x-frame-options')).toBe('DENY')
    const redirect = withSecurityHeaders(
      new Response(null, { status: 302, headers: { location: '/login' } }),
    )
    expect(redirect.headers.get('x-frame-options')).toBe('DENY')
  })
})
