import { hash, verify } from '@node-rs/argon2'

import { maxPasswordLength, minPasswordLength } from './passwordLimits'

export { maxPasswordLength, minPasswordLength }

const cost = {
  algorithm: 2, // Argon2id: the library's Algorithm is a const enum that verbatimModuleSyntax cannot import
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const

export async function hashPassword(password: string): Promise<string> {
  if (password.length < minPasswordLength) {
    throw new Error(`a password must be at least ${minPasswordLength} characters`)
  }
  if (password.length > maxPasswordLength) {
    throw new Error(`a password must be at most ${maxPasswordLength} characters`)
  }
  return hash(password, cost)
}

export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  if (password.length > maxPasswordLength) {
    return false
  }
  return verify(storedHash, password)
}

const currentCostPrefix = '$argon2id$v=19$m=19456,t=2,p=1$'

// Rehash when a stored hash was made with other parameters than the ones hashPassword uses now.
export function needsRehash(storedHash: string): boolean {
  return !storedHash.startsWith(currentCostPrefix)
}
