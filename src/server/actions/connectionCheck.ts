import type pg from 'pg'
import { connectionNameOf } from '../connections/repository'
import type { Failure } from './errors'

export const connectionIdShape = /^[1-9][0-9]{0,17}$/

export function bindScope(connectionId: string, hash: string): string {
  return `${connectionId}.${hash}`
}

export function connectionOfScope(scope: string): string | null {
  const dot = scope.indexOf('.')
  const id = dot < 0 ? null : scope.slice(0, dot)
  return id !== null && connectionIdShape.test(id) ? id : null
}

export function claimedConnection(fields: Record<string, unknown>): string | null {
  const value = fields.connectionId
  return typeof value === 'string' && connectionIdShape.test(value) ? value : null
}

export type ActiveConnection = { id: string; name: string }

export async function connectionChanged(
  pool: pg.Pool,
  was: string | null,
  now: ActiveConnection,
): Promise<Failure | null> {
  if (was === null || was === now.id) {
    return null
  }
  const name = await connectionNameOf(pool, was)
  const shown = name === null ? 'a connection that no longer exists' : `the connection ${name}`
  return {
    status: 409,
    error: 'connection_changed',
    message: `This confirmation was made on ${shown}, but the active connection is now ${now.name}. Nothing was changed. Close this panel and open it again on the connection you mean.`,
  }
}
