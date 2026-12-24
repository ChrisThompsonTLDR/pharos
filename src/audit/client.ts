import type { ChainStatus } from '../server/audit/chain'
import type { AuditLogPage } from '../server/audit/log'

export type { AuditLogEntry, AuditLogPage } from '../server/audit/log'
export type { ChainStatus }

export type AuditFilterValues = {
  actor: string
  actorId: string
  action: string
  from: string
  to: string
  parent: string
}

export const noFilters: AuditFilterValues = {
  actor: '',
  actorId: '',
  action: '',
  from: '',
  to: '',
  parent: '',
}

export class AuditLogError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditLogError'
  }
}

export function auditUrl(filters: AuditFilterValues, after: string | null): string {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(filters)) {
    if (value !== '') {
      params.set(name, value)
    }
  }
  if (after !== null) {
    params.set('after', after)
  }
  const query = params.toString()
  return query === '' ? '/api/audit' : `/api/audit?${query}`
}

export async function fetchAuditPage(
  filters: AuditFilterValues,
  after: string | null,
  signal: AbortSignal,
): Promise<AuditLogPage> {
  const response = await fetch(auditUrl(filters, after), {
    headers: { accept: 'application/json' },
    signal,
  })
  if (response.ok) {
    return response.json()
  }
  const body: unknown = await response.json().catch(() => null)
  const message =
    typeof body === 'object' && body !== null && 'message' in body
      ? String(body.message)
      : `The server answered HTTP ${response.status}.`
  throw new AuditLogError(message)
}

export async function fetchChainStatus(signal: AbortSignal): Promise<ChainStatus> {
  const response = await fetch('/api/audit/chain', {
    headers: { accept: 'application/json' },
    signal,
  })
  if (!response.ok) {
    throw new AuditLogError(`The chain check answered HTTP ${response.status}.`)
  }
  return response.json()
}
