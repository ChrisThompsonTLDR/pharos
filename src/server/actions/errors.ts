import {
  describeFailure,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import { carriesCredential, withheldMessage } from './audit'

export class ClientDeadlineError extends Error {
  readonly inFlight: string | null

  constructor(deadlineMs: number, inFlight: string | null = null) {
    const seconds = Math.round(deadlineMs / 1000)
    super(
      inFlight === null
        ? `The DBOS database did not answer within ${seconds} seconds, and no change was in progress, so nothing was applied.`
        : `The DBOS database did not answer within ${seconds} seconds, so the outcome is unknown: the action may or may not have been applied. Check the workflow before trying again.`,
    )
    this.name = 'ClientDeadlineError'
    this.inFlight = inFlight
  }
}

export function isInDoubt(error: unknown): boolean {
  if (error instanceof ClientDeadlineError) {
    return error.inFlight !== null
  }
  return !(error instanceof Error)
}

export class QueueRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QueueRefusal'
  }
}

export class SchemaVersionRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SchemaVersionRefusal'
  }
}

export type ActionFailureCode =
  | 'bad_request'
  | 'no_active_connection'
  | 'connection_unusable'
  | 'no_write_credential'
  | 'unsupported_schema_version'
  | 'query_timeout'
  | 'pool_busy'
  | 'database_unreachable'
  | 'not_found'
  | 'not_applicable'
  | 'too_many'
  | 'actions_unsupported_schema'
  | 'unknown_step'
  | 'cross_site'
  | 'count_changed'
  | 'connection_changed'
  | 'already_attempted'
  | 'action_failed'
  | 'audit_failed'
  | 'forbidden'
  | 'confirmation_unknown'
  | 'run_active'
  | 'run_unknown'

export type Failure = { status: number; error: ActionFailureCode; message: string }

function sqlState(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined
}

const messageShownForClientCodes: ReadonlySet<number> = new Set([
  5, 6, 16, 18, 20, 21, 22, 23, 24, 25, 27, 29, 30, 31, 32,
])

function clientErrorCode(error: Error): number | undefined {
  const code = (error as { dbosErrorCode?: unknown }).dbosErrorCode
  return typeof code === 'number' ? code : undefined
}

export function describeActionFailure(error: unknown): string {
  if (sqlState(error) === '42501') {
    return 'The write credential of this connection is not allowed to change the DBOS database (permission denied). Grant it the write privileges in the documentation, then try again.'
  }
  if (
    error instanceof ClientDeadlineError ||
    error instanceof QueueRefusal ||
    error instanceof SchemaVersionRefusal
  ) {
    return error.message
  }
  if (error instanceof Error && /^DBOS/.test(error.name)) {
    return carriesCredential(error.message) ? withheldMessage : error.message
  }
  const code = error instanceof Error ? clientErrorCode(error) : undefined
  if (error instanceof Error && code !== undefined) {
    if (!messageShownForClientCodes.has(code)) {
      return `DBOS client error ${code}`
    }
    return carriesCredential(error.message) ? withheldMessage : error.message
  }
  return describeFailure(error)
}

export function readFailureOf(error: unknown): Failure | null {
  if (error instanceof QueryTimeoutError) {
    return { status: 504, error: 'query_timeout', message: error.message }
  }
  if (error instanceof PoolBusyError) {
    return { status: 503, error: 'pool_busy', message: error.message }
  }
  if (error instanceof UnsupportedSchemaVersionError) {
    return { status: 409, error: 'unsupported_schema_version', message: error.message }
  }
  return null
}

export function unreachable(error: unknown): Failure {
  return { status: 502, error: 'database_unreachable', message: describeFailure(error) }
}
