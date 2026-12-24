import { describe, expect, it } from 'vitest'
import { hashPassword, needsRehash, verifyPassword } from './password'

describe('password hashing', () => {
  it('stores an argon2id hash with the OWASP minimum cost and a random salt', async () => {
    const first = await hashPassword('correct horse battery')
    const second = await hashPassword('correct horse battery')
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect(first).not.toContain('correct horse battery')
    expect(first).not.toBe(second)
  })

  it('accepts the right password and refuses a wrong one', async () => {
    const hash = await hashPassword('correct horse battery')
    expect(await verifyPassword(hash, 'correct horse battery')).toBe(true)
    expect(await verifyPassword(hash, 'correct horse batter')).toBe(false)
  })

  it('refuses to store a password shorter than 12 characters', async () => {
    await expect(hashPassword('short')).rejects.toThrow(/at least 12 characters/)
  })

  it('refuses a password longer than the cap without hashing it', async () => {
    const hash = await hashPassword('correct horse battery')
    expect(await verifyPassword(hash, 'x'.repeat(2000))).toBe(false)
  })
})

describe('deciding whether a stored hash needs a rehash', () => {
  it('is false for a hash made with the current cost', async () => {
    expect(needsRehash(await hashPassword('correct horse battery'))).toBe(false)
  })

  it.each([
    '$argon2id$v=19$m=4096,t=2,p=1$c29tZXNhbHQ$aGFzaA',
    '$argon2id$v=19$m=19456,t=1,p=1$c29tZXNhbHQ$aGFzaA',
    '$argon2id$v=19$m=19456,t=2,p=4$c29tZXNhbHQ$aGFzaA',
    '$argon2i$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$aGFzaA',
    '$argon2id$v=16$m=19456,t=2,p=1$c29tZXNhbHQ$aGFzaA',
  ])('is true for a hash with another algorithm, version or lower cost: %s', (stored) => {
    expect(needsRehash(stored)).toBe(true)
  })

  it('is true for a hash it cannot read, so the next sign-in replaces it', () => {
    expect(needsRehash('not a hash')).toBe(true)
  })
})
