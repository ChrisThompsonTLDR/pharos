import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { connectionSummary, isEncryptedUrl } from './repository'
import { encryptSecret } from './secrets'

const key = randomBytes(32)
const base = 'postgres://writer:pw@db.internal:5432/orders'

function row(writeUrl: string, readUrl: string | null = null, sealWith = key) {
  return {
    id: '7',
    name: 'orders',
    read_url_encrypted:
      readUrl === null ? null : encryptSecret(sealWith, 'connection:7:read_url', readUrl),
    write_url_encrypted: encryptSecret(sealWith, 'connection:7:write_url', writeUrl),
    check_result: null,
    checked_at: null,
  }
}

describe('isEncryptedUrl', () => {
  it.each([
    [base, false],
    [`${base}?sslmode=disable`, false],
    [`${base}?sslmode=`, false],
    [`${base}?sslmode=verify-full`, true],
    [`${base}?sslmode=require`, true],
    [`${base}?sslmode=no-verify`, true],
  ])('%s is %s', (url, expected) => {
    expect(isEncryptedUrl(url)).toBe(expected)
  })
})

describe('the connection summary', () => {
  it('reports encrypted: false for a URL without sslmode', () => {
    expect(connectionSummary(row(base), key).encrypted).toBe(false)
  })

  it('reports encrypted: true when sslmode is set', () => {
    expect(connectionSummary(row(`${base}?sslmode=verify-full`), key).encrypted).toBe(true)
  })

  it('reports false when either of two URLs is not encrypted', () => {
    const secure = `${base}?sslmode=verify-full`
    expect(connectionSummary(row(secure, base), key).encrypted).toBe(false)
    expect(connectionSummary(row(base, secure), key).encrypted).toBe(false)
    expect(connectionSummary(row(secure, secure), key).encrypted).toBe(true)
  })

  it('reports null when the stored URLs cannot be decrypted with the current key', () => {
    expect(connectionSummary(row(base, null, randomBytes(32)), key).encrypted).toBeNull()
  })
})
