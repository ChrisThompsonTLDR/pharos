import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  DecryptionError,
  decryptSecret,
  EncryptionKeyError,
  encryptSecret,
  maskUrl,
  parseEncryptionKey,
} from './secrets'

const key = randomBytes(32)
const url = 'postgres://dbos:s3cret-passw0rd@db.internal:5432/dbos_sys?sslmode=require'

describe('parseEncryptionKey', () => {
  it('accepts a base64 key of exactly 32 bytes', () => {
    expect(parseEncryptionKey(key.toString('base64'), 'PHAROS_ENCRYPTION_KEY')).toEqual(key)
    expect(parseEncryptionKey(key.toString('base64url'), 'PHAROS_ENCRYPTION_KEY')).toEqual(key)
  })

  it('refuses a key of the wrong length, naming the setting and how to make one', () => {
    const attempt = () =>
      parseEncryptionKey(randomBytes(16).toString('base64'), 'PHAROS_ENCRYPTION_KEY')
    expect(attempt).toThrow(EncryptionKeyError)
    expect(attempt).toThrow(/PHAROS_ENCRYPTION_KEY.*32 bytes.*openssl rand -base64 32/)
  })

  it('refuses text that is not base64 without echoing it', () => {
    const attempt = () => parseEncryptionKey('not a key!! hunter2', 'PHAROS_ENCRYPTION_KEY')
    expect(attempt).toThrow(/base64/)
    expect(attempt).not.toThrow(/hunter2/)
  })
})

describe('encryptSecret and decryptSecret', () => {
  it('round-trips a value and never stores it in the clear', () => {
    const stored = encryptSecret(key, 'write_url', url)
    expect(stored).not.toContain('s3cret-passw0rd')
    expect(decryptSecret(key, 'write_url', stored)).toBe(url)
  })

  it('uses a fresh nonce for every value, so equal values encrypt differently', () => {
    expect(encryptSecret(key, 'write_url', url)).not.toBe(encryptSecret(key, 'write_url', url))
  })

  it('fails loudly under a different key', () => {
    const stored = encryptSecret(key, 'write_url', url)
    const attempt = () => decryptSecret(randomBytes(32), 'write_url', stored)
    expect(attempt).toThrow(DecryptionError)
    expect(attempt).toThrow(/does not match the key/)
  })

  it('fails loudly when the stored value was altered', () => {
    const stored = encryptSecret(key, 'write_url', url)
    const bytes = Buffer.from(stored.slice(3), 'base64url')
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1
    expect(() => decryptSecret(key, 'write_url', `v1.${bytes.toString('base64url')}`)).toThrow(
      DecryptionError,
    )
  })

  it('refuses to decrypt a value moved to the other field', () => {
    const stored = encryptSecret(key, 'read_url', url)
    expect(() => decryptSecret(key, 'write_url', stored)).toThrow(DecryptionError)
  })

  it('refuses a value in an unknown format', () => {
    expect(() => decryptSecret(key, 'write_url', 'v9.AAAA')).toThrow(/format/)
    expect(() => decryptSecret(key, 'write_url', 'plain text')).toThrow(/format/)
  })
})

describe('maskUrl', () => {
  it('hides the password and every query value but keeps the rest', () => {
    const masked = maskUrl(url)
    expect(masked).not.toContain('s3cret-passw0rd')
    expect(masked).not.toContain('require')
    expect(masked).toBe('postgres://dbos:••••••••@db.internal:5432/dbos_sys?sslmode=••••••••')
  })

  it('hides a password that is carried in the query string', () => {
    expect(maskUrl('postgres://db.internal/x?user=a&password=hunter2')).not.toContain('hunter2')
  })

  it('shows a url without a password without inventing one', () => {
    expect(maskUrl('postgres://db.internal/x')).toBe('postgres://db.internal/x')
  })
})
