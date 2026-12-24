import { describe, expect, it } from 'vitest'
import type { OidcIdentity } from './oidc'
import { oidcUsername } from './oidc-users'

const marker = /\+[0-9a-f]{8}$/

const allowed = /^[a-z0-9][a-z0-9._@+-]*$/

function identity(overrides: Partial<OidcIdentity>): OidcIdentity {
  return {
    issuer: 'https://idp.example.com',
    subject: 'sub-123',
    email: undefined,
    emailVerified: false,
    preferredUsername: undefined,
    nextPath: '/',
    ...overrides,
  }
}

describe('oidcUsername', () => {
  it('uses a verified email, lowercased', () => {
    expect(oidcUsername(identity({ email: 'Alice@Example.Test', emailVerified: true }))).toBe(
      'alice@example.test',
    )
  })

  it('does not trust an unverified email and uses the preferred username instead', () => {
    expect(
      oidcUsername(
        identity({
          email: 'boss@example.test',
          emailVerified: false,
          preferredUsername: 'Mallory',
        }),
      ),
    ).toMatch(/^mallory\+[0-9a-f]{8}$/)
  })

  it('never gives a preferred username as the bare name, so it cannot borrow an existing or reserved one', () => {
    for (const preferredUsername of ['admin', 'Alice', 'root']) {
      const name = oidcUsername(identity({ preferredUsername }))
      expect(name).not.toBe(preferredUsername.toLowerCase())
      expect(name).toMatch(marker)
    }
  })

  it('gives the same marker for the same issuer and subject, and another for another subject', () => {
    const a = oidcUsername(identity({ preferredUsername: 'alice' }))
    expect(oidcUsername(identity({ preferredUsername: 'alice' }))).toBe(a)
    expect(oidcUsername(identity({ preferredUsername: 'alice', subject: 'sub-456' }))).not.toBe(a)
    expect(
      oidcUsername(identity({ preferredUsername: 'alice', issuer: 'https://other' })),
    ).not.toBe(a)
  })

  it('uses the subject when there is no verified email and no preferred username', () => {
    expect(oidcUsername(identity({ email: 'boss@example.test' }))).toBe('sub-123')
  })

  it('drops characters outside ASCII letters, digits and . _ @ + -', () => {
    expect(oidcUsername(identity({ preferredUsername: 'Zoë Müller/ops' }))).toMatch(/^zomllerops\+/)
    expect(oidcUsername(identity({ preferredUsername: '__.-bob smith' }))).toMatch(/^bobsmith\+/)
  })

  it('drops a character that lower() would turn into two, such as the dotted capital I', () => {
    const name = oidcUsername(identity({ preferredUsername: 'İstanbul' }))
    expect(name).toMatch(/^stanbul\+/)
    expect(name).toMatch(allowed)
  })

  it('falls back to the subject when nothing of the preferred username survives', () => {
    expect(oidcUsername(identity({ preferredUsername: '日本語', subject: 'Sub-9' }))).toBe('sub-9')
  })

  it('keeps names within 55 characters so a collision suffix still fits in 64', () => {
    const name = oidcUsername(identity({ preferredUsername: 'a'.repeat(200) }))
    expect(name).toMatch(/^a{55}\+[0-9a-f]{8}$/)
    expect(name.length).toBeLessThanOrEqual(64)
  })

  it('fails loudly when not even the subject can form a name', () => {
    expect(() => oidcUsername(identity({ subject: '---' }))).toThrow(/cannot form a user name/)
  })
})
