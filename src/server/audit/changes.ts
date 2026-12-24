import type pg from 'pg'
import { type AuditParameterValue, recordAudit } from '../actions/audit'
import type { Principal } from '../auth/gate'

export type Change = {
  action: string
  targetIds: readonly string[]
  parameters?: Readonly<Record<string, AuditParameterValue>>
  connection?: { id: string; name: string }
}

// Writes one succeeded entry for a change to who may do what, through the client of the transaction that makes the change, so the change and its entry stand or fall together.
export async function recordChange(
  db: pg.Pool | pg.PoolClient,
  principal: Principal,
  change: Change,
): Promise<string> {
  return recordAudit(db, {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: change.action,
    connectionId: change.connection?.id ?? null,
    connectionName: change.connection?.name ?? null,
    targetIds: change.targetIds,
    parameters: change.parameters ?? {},
    outcome: 'succeeded',
    message: null,
  })
}
