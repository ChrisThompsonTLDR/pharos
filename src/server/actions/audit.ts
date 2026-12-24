import type pg from 'pg'
import type { Role } from '../auth/policy'

export type AuditOutcome = 'attempted' | 'succeeded' | 'failed' | 'refused' | 'skipped'

export type AuditParameterValue = string | number | boolean | null

export type AuditEntry = {
  actor: string
  actorId: string | null
  actorRole: Role
  action: string
  connectionId: string | null
  connectionName: string | null
  targetIds: readonly string[]
  parameters: Readonly<Record<string, AuditParameterValue>>
  outcome: AuditOutcome
  message: string | null
  parentEntryId?: string | null
}

export const withheldMessage =
  'the outcome message was withheld because it looked like it held a credential'

export class AuditUnsafeError extends Error {
  readonly field: 'parameters' | 'message'

  constructor(field: 'parameters' | 'message', detail: string) {
    super(detail)
    this.name = 'AuditUnsafeError'
    this.field = field
  }
}

const secretLooking = /(password|passwd|secret|token|credential|api[-_]?key|private[-_]?key|url)/i
const credentialInText = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]*@/i

export function carriesCredential(text: string): boolean {
  return credentialInText.test(text)
}

export function assertAuditSafe(entry: AuditEntry): void {
  for (const [key, value] of Object.entries(entry.parameters)) {
    if (secretLooking.test(key)) {
      throw new AuditUnsafeError(
        'parameters',
        `the audit parameter "${key}" looks like a secret and is never recorded`,
      )
    }
    if (typeof value === 'string' && credentialInText.test(value)) {
      throw new AuditUnsafeError(
        'parameters',
        `the audit parameter "${key}" holds a URL with a password`,
      )
    }
  }
  if (entry.message !== null && credentialInText.test(entry.message)) {
    throw new AuditUnsafeError('message', 'the audit message holds a URL with a password')
  }
}

async function insert(pool: pg.Pool | pg.PoolClient, entry: AuditEntry): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO audit_log
       (actor, actor_id, actor_role, action, connection_id, connection_name, target_ids, parameters, outcome, message, parent_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9, $10, $11)
     RETURNING id::text AS id`,
    [
      entry.actor,
      entry.actorId,
      entry.actorRole,
      entry.action,
      entry.connectionId,
      entry.connectionName,
      [...entry.targetIds],
      JSON.stringify(entry.parameters),
      entry.outcome,
      entry.message,
      entry.parentEntryId ?? null,
    ],
  )
  const id = result.rows[0]?.id
  if (id === undefined) {
    throw new Error('the audit entry was written but the store returned no id')
  }
  return id
}

export async function recordAudit(
  pool: pg.Pool | pg.PoolClient,
  entry: AuditEntry,
): Promise<string> {
  assertAuditSafe(entry)
  return insert(pool, entry)
}

export async function recordOutcome(pool: pg.Pool, entry: AuditEntry): Promise<string> {
  try {
    assertAuditSafe(entry)
  } catch (error) {
    if (!(error instanceof AuditUnsafeError) || error.field !== 'message') {
      throw error
    }
    return insert(pool, { ...entry, message: withheldMessage })
  }
  return insert(pool, entry)
}
