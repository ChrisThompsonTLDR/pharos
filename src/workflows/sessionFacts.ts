import type { ActiveGate } from '../connections/client'
import { type Role, roles } from '../server/auth/policy'

export function schemaVersionOf(gate: ActiveGate | null, screen: string): number {
  if (gate === null || gate.state !== 'ok') {
    throw new Error(`the ${screen} screen was reached without a checked DBOS connection`)
  }
  return gate.schemaVersion
}

export function signedInRole(value: string | undefined, screen: string): Role {
  const found = roles.find((role) => role === value)
  if (found === undefined) {
    throw new Error(`the ${screen} screen was reached without a signed-in role (got ${value})`)
  }
  return found
}
