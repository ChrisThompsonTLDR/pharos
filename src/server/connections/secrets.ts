import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export class EncryptionKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EncryptionKeyError'
  }
}

export class DecryptionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DecryptionError'
  }
}

const keyBytes = 32
const nonceBytes = 12
const tagBytes = 16
const version = 'v1.'
const mask = '••••••••'

export function parseEncryptionKey(value: string, name: string): Buffer {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    throw new EncryptionKeyError(
      `${name} must be base64 text of exactly ${keyBytes} bytes; make one with: openssl rand -base64 32`,
    )
  }
  const key = Buffer.from(value, 'base64')
  if (key.length !== keyBytes) {
    throw new EncryptionKeyError(
      `${name} must be base64 text of exactly ${keyBytes} bytes (it decodes to ${key.length}); make one with: openssl rand -base64 32`,
    )
  }
  return key
}

export function encryptSecret(key: Buffer, context: string, plaintext: string): string {
  const nonce = randomBytes(nonceBytes)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagBytes })
  cipher.setAAD(Buffer.from(context))
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return version + Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64url')
}

export function decryptSecret(key: Buffer, context: string, stored: string): string {
  if (!stored.startsWith(version)) {
    throw new DecryptionError('the stored value is in an unknown format')
  }
  const bytes = Buffer.from(stored.slice(version.length), 'base64url')
  if (bytes.length < nonceBytes + tagBytes) {
    throw new DecryptionError('the stored value is in an unknown format')
  }
  const nonce = bytes.subarray(0, nonceBytes)
  const tag = bytes.subarray(bytes.length - tagBytes)
  const sealed = bytes.subarray(nonceBytes, bytes.length - tagBytes)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagBytes })
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8')
  } catch {
    throw new DecryptionError(
      'the stored value could not be decrypted: the encryption key does not match the key it was saved with, or the value was altered',
    )
  }
}

export function maskUrl(value: string): string {
  const url = new URL(value)
  let userinfo = ''
  if (url.username !== '') {
    userinfo = `${url.username}${url.password === '' ? '' : `:${mask}`}@`
  }
  const query = [...url.searchParams.keys()].map((name) => `${name}=${mask}`).join('&')
  const path = url.pathname === '/' && !value.includes(`${url.host}/`) ? '' : url.pathname
  return `${url.protocol}//${userinfo}${url.host}${path}${query === '' ? '' : `?${query}`}`
}
