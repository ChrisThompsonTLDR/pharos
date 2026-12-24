import { hasControlCharacter } from '../controlCharacters'

export const auditPageSize = 100
export const maxFilterLength = 200

export type AuditFilters = {
  actor: string | null
  actorId: string | null
  action: string | null
  from: string | null
  to: string | null
  parent: string | null
}

export type AuditCursor = { occurredAt: string; id: string }

export type AuditQuery = { filters: AuditFilters; after: AuditCursor | null }

export class AuditQueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditQueryError'
  }
}

const known = new Set(['actor', 'actorId', 'action', 'from', 'to', 'parent', 'after'])
const instant =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/
const cursorShape = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_(\d{1,19})$/
const maxBigint = 9223372036854775807n
const earliestYear = 1970

function validInstant(value: string): Date | null {
  const match = instant.exec(value)
  if (match === null) {
    return null
  }
  const [year, month, day, hour, minute, second] = match
    .slice(1, 7)
    .map((part) => Number(part ?? 0))
  const zone = match[8] as string
  if (
    (year as number) < earliestYear ||
    (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59))
  ) {
    return null
  }
  const fields = new Date(
    Date.UTC(year as number, (month as number) - 1, day as number, hour, minute, second),
  )
  const same =
    fields.getUTCFullYear() === year &&
    fields.getUTCMonth() === (month as number) - 1 &&
    fields.getUTCDate() === day &&
    fields.getUTCHours() === hour &&
    fields.getUTCMinutes() === minute &&
    fields.getUTCSeconds() === second
  if (!same) {
    return null
  }
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function bigintText(value: string | null, name: string): string | null {
  if (value === null) {
    return null
  }
  if (!/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > maxBigint) {
    throw new AuditQueryError(`${name} must be a whole number from 1 to ${maxBigint}`)
  }
  return value
}

export function formatAuditCursor(cursor: AuditCursor): string {
  return `${cursor.occurredAt}_${cursor.id}`
}

function text(params: URLSearchParams, name: string): string | null {
  const value = params.get(name)
  if (value === null) {
    return null
  }
  if (value === '' || value.length > maxFilterLength || hasControlCharacter(value)) {
    throw new AuditQueryError(
      `${name} must be 1 to ${maxFilterLength} characters without control characters`,
    )
  }
  return value
}

function time(params: URLSearchParams, name: string): string | null {
  const value = params.get(name)
  if (value === null) {
    return null
  }
  const parsed = validInstant(value)
  if (parsed === null) {
    throw new AuditQueryError(
      `${name} must be a real time with its offset, such as 2026-11-20T08:30Z`,
    )
  }
  return parsed.toISOString()
}

export function parseAuditQuery(params: URLSearchParams): AuditQuery {
  for (const name of params.keys()) {
    if (!known.has(name)) {
      throw new AuditQueryError(`${name} is not a filter of the audit log`)
    }
    if (params.getAll(name).length > 1) {
      throw new AuditQueryError(`${name} may be given once`)
    }
  }
  const filters: AuditFilters = {
    actor: text(params, 'actor'),
    actorId: bigintText(params.get('actorId'), 'actorId'),
    action: text(params, 'action'),
    from: time(params, 'from'),
    to: time(params, 'to'),
    parent: bigintText(params.get('parent'), 'parent'),
  }
  if (filters.from !== null && filters.to !== null && filters.from > filters.to) {
    throw new AuditQueryError('from must not be after to')
  }
  const raw = params.get('after')
  let after: AuditCursor | null = null
  if (raw !== null) {
    const match = cursorShape.exec(raw)
    if (match === null || validInstant(match[1] as string) === null) {
      throw new AuditQueryError('after must be a cursor the audit log gave')
    }
    after = {
      occurredAt: match[1] as string,
      id: bigintText(match[2] as string, 'after') as string,
    }
  }
  return { filters, after }
}
