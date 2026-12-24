import pg from 'pg'

export class UnsupportedSchemaVersionError extends Error {
  readonly version: number

  constructor(version: number, message: string) {
    super(message)
    this.name = 'UnsupportedSchemaVersionError'
    this.version = version
  }
}

export class QueryTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(
      `The query ran past the ${timeoutMs / 1000} second limit and was stopped. Choose a narrower time range and try again.`,
    )
    this.name = 'QueryTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export class PoolBusyError extends Error {
  constructor(size: number) {
    super(
      `All ${size} database connections the app keeps for this DBOS connection stayed busy for too long. The database is reachable; try again in a moment.`,
    )
    this.name = 'PoolBusyError'
  }
}

export class InvalidStoredDataError extends Error {
  constructor(message: string) {
    super(`Stored step times are invalid: ${message}`)
    this.name = 'InvalidStoredDataError'
  }
}

export class ColumnPermissionError extends Error {
  readonly columns: readonly string[]

  constructor(message: string, columns: readonly string[]) {
    super(message)
    this.name = 'ColumnPermissionError'
    this.columns = columns
  }
}

export function isStatementTimeout(error: unknown): boolean {
  return error instanceof pg.DatabaseError && error.code === '57014'
}

export function isPermissionDenied(error: unknown): boolean {
  return error instanceof pg.DatabaseError && error.code === '42501'
}

export class DatabaseFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DatabaseFailure'
  }
}

const tlsCodes = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function nodeCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  if ('code' in error && typeof error.code === 'string') {
    return error.code
  }
  if ('errors' in error && Array.isArray(error.errors)) {
    for (const inner of error.errors) {
      const code = nodeCode(inner)
      if (code !== undefined) {
        return code
      }
    }
  }
  return undefined
}

const serverRefusals: Record<string, string> = {
  '28P01': 'the server refused the password for that user',
  '28000':
    'the server refused the login (the user does not exist, cannot log in, or no access rule allows this connection)',
  '3D000': 'the database named in the URL does not exist',
  '57P03': 'the server is starting up or shutting down and cannot accept connections yet',
  '53300': 'the server has no free connection slots',
  '42501': 'the credential lacks a privilege this check needs',
  '3F000': 'the DBOS schema does not exist in this database, so it is not a DBOS system database',
  '42P01':
    'a DBOS system table does not exist in this database, so it is not a DBOS system database',
  '57014': 'the statement ran past the statement timeout',
}

export function describeFailure(error: unknown): string {
  if (error instanceof pg.DatabaseError) {
    return (
      serverRefusals[error.code ?? ''] ??
      `the database rejected the request (SQLSTATE ${error.code ?? 'unknown'})`
    )
  }
  const code = nodeCode(error)
  if (code === 'ECONNREFUSED') {
    return 'the server refused the connection: nothing is listening at that host and port'
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return 'the host name in the URL could not be resolved'
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return 'the server could not be reached (timed out or no route to the host)'
  }
  if (code === 'ECONNRESET') {
    return 'the server closed the connection'
  }
  if (code !== undefined && (tlsCodes.has(code) || code.startsWith('ERR_TLS'))) {
    return `the server's TLS certificate was refused (${code})`
  }
  const message = error instanceof Error ? error.message : ''
  if (/timeout|timed out/i.test(message)) {
    return 'the server did not answer within the connection timeout'
  }
  if (/\b(ssl|tls)\b/i.test(message)) {
    return 'the TLS negotiation with the server failed'
  }
  if (error instanceof DatabaseFailure) {
    return error.message
  }
  return `unexpected failure (${error instanceof Error ? error.name : typeof error}${code === undefined ? '' : ` ${code}`})`
}
