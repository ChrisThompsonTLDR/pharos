import type pg from 'pg'
import { type Role, scheduleActionOf, workflowActionOf } from '../auth/policy'
import { hasControlCharacter } from '../controlCharacters'
import { BodyTooLargeError, InvalidJsonBodyError, readJsonBody } from '../requestBody'
import { recordAudit } from './audit'

const maxIdLength = 1_024

async function targetOf(request: Request): Promise<string[]> {
  try {
    const body: unknown = await readJsonBody(request.clone())
    const fields =
      typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const id = fields.id ?? fields.destinationId ?? fields.name ?? null
    return typeof id === 'string' &&
      id !== '' &&
      id.length <= maxIdLength &&
      !hasControlCharacter(id)
      ? [id]
      : []
  } catch (error) {
    if (error instanceof InvalidJsonBodyError || error instanceof BodyTooLargeError) {
      return []
    }
    throw error
  }
}

export async function auditRefusedByRole(
  pool: pg.Pool,
  who: { userId: string | null; username: string; role: Role },
  required: Role,
  request: Request,
): Promise<void> {
  const pathname = new URL(request.url).pathname
  const action =
    workflowActionOf(request.method, pathname) ?? scheduleActionOf(request.method, pathname)
  if (action === null) {
    return
  }
  await recordAudit(pool, {
    actor: who.username,
    actorId: who.userId,
    actorRole: who.role,
    action,
    connectionId: null,
    connectionName: null,
    targetIds: await targetOf(request),
    parameters: {},
    outcome: 'refused',
    message: `${action} needs the ${required} role; ${who.username} is signed in as ${who.role}.`,
  })
}
