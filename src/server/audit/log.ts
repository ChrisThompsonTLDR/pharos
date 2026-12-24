import type pg from 'pg'
import type { AuditOutcome } from '../actions/audit'
import type { Role } from '../auth/policy'
import { type AuditQuery, auditPageSize, formatAuditCursor } from './query'

export const targetPreviewLimit = 20

export type AuditLogEntry = {
  id: string
  occurredAt: string
  actor: string
  actorId: string | null
  actorRole: Role
  action: string
  connectionId: string | null
  connectionName: string | null
  targetIds: string[]
  targetCount: number
  parameters: Record<string, string | number | boolean | null>
  outcome: AuditOutcome
  message: string | null
  parentId: string | null
  detailCount: number
}

export type AuditLogPage = {
  entries: AuditLogEntry[]
  nextCursor: string | null
  pageSize: number
}

type Row = {
  id: string
  occurred_at: string
  actor: string
  actor_id: string | null
  actor_role: Role
  action: string
  connection_id: string | null
  connection_name: string | null
  target_ids: string[]
  target_count: number
  parameters: AuditLogEntry['parameters']
  outcome: AuditOutcome
  message: string | null
  parent_id: string | null
  detail_count: number
}

export const earlierAttemptWindowDays = 7

export async function findEarlierAttempt(
  pool: pg.Pool,
  action: string,
  requestId: string,
): Promise<AuditOutcome | null> {
  const result = await pool.query<{ outcome: AuditOutcome }>(
    `SELECT outcome
       FROM audit_log
      WHERE action = $1
        AND occurred_at > now() - make_interval(days => $2)
        AND parameters ->> 'requestId' = $3
        AND outcome IN ('attempted', 'succeeded', 'failed')
      ORDER BY id DESC
      LIMIT 1`,
    [action, earlierAttemptWindowDays, requestId],
  )
  return result.rows[0]?.outcome ?? null
}

export async function readAuditPage(pool: pg.Pool, query: AuditQuery): Promise<AuditLogPage> {
  const { filters, after } = query
  const where: string[] = []
  const values: unknown[] = []
  const add = (clause: string, value: unknown) => {
    values.push(value)
    where.push(clause.replace('?', `$${values.length}`))
  }
  if (filters.actor !== null) add('a.actor = ?', filters.actor)
  if (filters.actorId !== null) add('a.actor_id = ?::bigint', filters.actorId)
  if (filters.action !== null) add('a.action = ?', filters.action)
  if (filters.from !== null) add('a.occurred_at >= ?::timestamptz', filters.from)
  if (filters.to !== null)
    add("a.occurred_at < ?::timestamptz + interval '1 millisecond'", filters.to)
  if (filters.parent !== null) add('a.parent_entry_id = ?::bigint', filters.parent)
  if (after !== null) {
    values.push(after.occurredAt, after.id)
    where.push(
      `(a.occurred_at, a.id) < ($${values.length - 1}::timestamptz, $${values.length}::bigint)`,
    )
  }
  values.push(auditPageSize + 1)
  const result = await pool.query<Row>(
    `SELECT a.id::text AS id,
            to_char(a.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
            a.actor, a.actor_id::text AS actor_id, a.actor_role, a.action,
            a.connection_id::text AS connection_id, a.connection_name,
            a.target_ids[1:${targetPreviewLimit}] AS target_ids,
            COALESCE(cardinality(a.target_ids), 0)::int AS target_count,
            a.parameters, a.outcome, a.message,
            a.parent_entry_id::text AS parent_id,
            (SELECT count(*) FROM audit_log d WHERE d.parent_entry_id = a.id)::int AS detail_count
       FROM audit_log a
      ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
      ORDER BY a.occurred_at DESC, a.id DESC
      LIMIT $${values.length}`,
    values,
  )
  const page = result.rows.slice(0, auditPageSize)
  const last = page.at(-1)
  return {
    entries: page.map((row) => ({
      id: row.id,
      occurredAt: row.occurred_at,
      actor: row.actor,
      actorId: row.actor_id,
      actorRole: row.actor_role,
      action: row.action,
      connectionId: row.connection_id,
      connectionName: row.connection_name,
      targetIds: row.target_ids,
      targetCount: row.target_count,
      parameters: row.parameters,
      outcome: row.outcome,
      message: row.message,
      parentId: row.parent_id,
      detailCount: row.detail_count,
    })),
    nextCursor:
      result.rows.length > auditPageSize && last !== undefined
        ? formatAuditCursor({ occurredAt: last.occurred_at, id: last.id })
        : null,
    pageSize: auditPageSize,
  }
}
