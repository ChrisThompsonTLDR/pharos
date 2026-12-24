import { type AuthDeps, type Principal, principalOf } from '../auth/gate'
import { type CheckFailure, type CheckReport, checkConnection } from '../dbos/check'
import { describeFailure } from '../dbos/errors'
import { closeReadPoolsFor, type GateResult, gateConnection } from '../dbos/gate'
import { indexCoverage } from '../indexes/coverage'
import { InvalidJsonBodyError, readJsonBody } from '../requestBody'
import {
  type ActiveHolder,
  activeConnectionId,
  ConnectionDecryptionError,
  ConnectionInputError,
  ConnectionNotFoundError,
  type ConnectionSummary,
  connectionForEdit,
  createConnection,
  DuplicateConnectionError,
  deleteConnection,
  listConnections,
  parseConnectionInput,
  recordCheck,
  resolveConnectionUrls,
  setActiveConnection,
  updateConnection,
  urlsAfterUpdate,
} from './repository'

export type ConnectionDeps = AuthDeps & {
  encryptionKey: Buffer
  statementTimeoutMs: number
  actionTimeoutMs: number
  poolSize: number
  pollListSeconds: number
  pollOverviewSeconds: number
  indexRecheckSeconds: number
  sortCap: number
  bulkCap: number
  scanRows: number
  facetWorkMemMb: number
  sslRootCertDir?: string | undefined
}

export type ActiveGate =
  | { state: 'none' }
  | { state: 'ok'; connection: string; schemaVersion: number }
  | { state: 'unsupported'; connection: string; schemaVersion: number; message: string }
  | { state: 'unreachable'; connection: string; message: string }
  | { state: 'unusable'; connection: string; message: string }

class CheckRefusedError extends Error {
  readonly failures: CheckFailure[]

  constructor(failures: CheckFailure[]) {
    super(
      `the connection was not saved: the check found ${failures.length} ${failures.length === 1 ? 'problem' : 'problems'}`,
    )
    this.name = 'CheckRefusedError'
    this.failures = failures
  }
}

export class SessionEndedError extends Error {
  constructor() {
    super('Sign in first')
    this.name = 'SessionEndedError'
  }
}

export type ConnectionsView = {
  connections: ConnectionSummary[]
  activeId: string | null
  pollListSeconds: number
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function failure(error: unknown): Response {
  if (error instanceof SessionEndedError) {
    return json(401, { error: 'unauthenticated', message: error.message })
  }
  if (error instanceof ConnectionInputError) {
    return json(400, { error: 'bad_request', message: error.message })
  }
  if (error instanceof ConnectionNotFoundError) {
    return json(404, { error: 'not_found', message: error.message })
  }
  if (error instanceof DuplicateConnectionError) {
    return json(409, { error: 'duplicate_name', message: error.message })
  }
  if (error instanceof ConnectionDecryptionError) {
    return json(409, {
      error: 'key_mismatch',
      message: `${error.message}. Enter every URL of this connection again (the read-only URL and the write URL, or the one URL) so they are encrypted under the current key and checked together.`,
    })
  }
  if (error instanceof CheckRefusedError) {
    return json(422, {
      error: 'connection_check_failed',
      message: error.message,
      failures: error.failures,
    })
  }
  throw error
}

async function readBody(request: Request): Promise<unknown> {
  try {
    return await readJsonBody(request)
  } catch (error) {
    if (error instanceof InvalidJsonBodyError) {
      throw new ConnectionInputError('the request body must be JSON')
    }
    throw error
  }
}

export async function principalFor(deps: AuthDeps, request: Request): Promise<Principal> {
  const principal = await principalOf(deps, request)
  if (principal === null) {
    // The gate saw a live session; another request can end it before this handler reads it again.
    throw new SessionEndedError()
  }
  return principal
}

async function holderOf(deps: AuthDeps, request: Request): Promise<ActiveHolder> {
  const { username } = await principalFor(deps, request)
  return deps.authMode === 'insecure-no-auth' ? { anonymous: true } : { username }
}

export async function connectionsView(
  deps: ConnectionDeps,
  request: Request,
): Promise<ConnectionsView> {
  const holder = await holderOf(deps, request)
  return {
    connections: await listConnections(deps.pool, deps.encryptionKey),
    activeId: await activeConnectionId(deps.pool, holder),
    pollListSeconds: deps.pollListSeconds,
  }
}

export async function listEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  try {
    return json(200, await connectionsView(deps, request))
  } catch (error) {
    return failure(error)
  }
}

export async function createEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  try {
    const input = parseConnectionInput(await readBody(request), {
      sslRootCertDir: deps.sslRootCertDir,
    })
    const actor = await principalFor(deps, request)
    if (input.name === undefined) {
      throw new ConnectionInputError('the name is required')
    }
    if (input.writeUrl === undefined) {
      throw new ConnectionInputError('the write url is required')
    }
    const report = await runCheck(deps, {
      readUrl: input.readUrl ?? null,
      writeUrl: input.writeUrl,
    })
    return json(201, await createConnection(deps.pool, deps.encryptionKey, actor, input, report))
  } catch (error) {
    return failure(error)
  }
}

export async function readEndpoint(deps: ConnectionDeps, id: string): Promise<Response> {
  try {
    return json(200, await connectionForEdit(deps.pool, deps.encryptionKey, id))
  } catch (error) {
    return failure(error)
  }
}

async function readUrlInUse(deps: ConnectionDeps, id: string): Promise<string | null> {
  try {
    return (await resolveConnectionUrls(deps.pool, deps.encryptionKey, id)).readUrl
  } catch (error) {
    if (error instanceof ConnectionDecryptionError || error instanceof ConnectionNotFoundError) {
      return null
    }
    throw error
  }
}

export async function updateEndpoint(
  deps: ConnectionDeps,
  request: Request,
  id: string,
): Promise<Response> {
  try {
    const input = parseConnectionInput(await readBody(request), {
      sslRootCertDir: deps.sslRootCertDir,
    })
    const target = await urlsAfterUpdate(deps.pool, deps.encryptionKey, id, input)
    const report = await runCheck(deps, target)
    const before = await readUrlInUse(deps, id)
    const updated = await updateConnection(
      deps.pool,
      deps.encryptionKey,
      id,
      input,
      report,
      await principalFor(deps, request),
    )
    const after = await readUrlInUse(deps, id)
    if (before !== null && before !== after) {
      await closeReadPoolsFor(before)
    }
    return json(200, updated)
  } catch (error) {
    return failure(error)
  }
}

async function runCheck(
  deps: ConnectionDeps,
  target: { readUrl: string | null; writeUrl: string },
): Promise<CheckReport> {
  const report = await checkConnection(target, { statementTimeoutMs: deps.statementTimeoutMs })
  if (!report.ok) {
    throw new CheckRefusedError(report.failures)
  }
  try {
    await indexCoverage.refresh(target.readUrl ?? target.writeUrl, {
      statementTimeoutMs: deps.statementTimeoutMs,
    })
  } catch (error) {
    throw new CheckRefusedError([
      {
        name: 'check-failed',
        credential: target.readUrl === null ? 'single' : 'read',
        message: `index catalog unreadable: ${describeFailure(error)}`,
      },
    ])
  }
  return report
}

export async function checkEndpoint(deps: ConnectionDeps, id: string): Promise<Response> {
  try {
    const urls = await resolveConnectionUrls(deps.pool, deps.encryptionKey, id)
    const report = await checkConnection(
      { readUrl: urls.usesOneUrl ? null : urls.readUrl, writeUrl: urls.writeUrl },
      { statementTimeoutMs: deps.statementTimeoutMs },
    )
    const summary = await recordCheck(deps.pool, deps.encryptionKey, id, report)
    return json(200, { summary, report })
  } catch (error) {
    return failure(error)
  }
}

export type ActiveReadTarget =
  | { state: 'none' }
  | { state: 'unusable'; connection: string; message: string }
  | { state: 'ready'; connection: string; connectionId: string; readUrl: string }

export type ActiveWriteTarget =
  | { state: 'none' }
  | { state: 'unusable'; connection: string; message: string }
  | {
      state: 'ready'
      connection: string
      connectionId: string
      readUrl: string
      writeUrl: string | null
    }

type Resolved =
  | { state: 'none' }
  | { state: 'unusable'; connection: string; message: string }
  | { state: 'ready'; urls: Awaited<ReturnType<typeof resolveConnectionUrls>> }

async function resolveActive(deps: ConnectionDeps, holder: ActiveHolder): Promise<Resolved> {
  const id = await activeConnectionId(deps.pool, holder)
  if (id === null) {
    return { state: 'none' }
  }
  try {
    return { state: 'ready', urls: await resolveConnectionUrls(deps.pool, deps.encryptionKey, id) }
  } catch (error) {
    if (error instanceof ConnectionNotFoundError) {
      return { state: 'none' }
    }
    if (error instanceof ConnectionDecryptionError) {
      return { state: 'unusable', connection: error.connectionName, message: error.message }
    }
    throw error
  }
}

export async function activeReadTarget(
  deps: ConnectionDeps,
  request: Request,
): Promise<ActiveReadTarget> {
  const resolved = await resolveActive(deps, await holderOf(deps, request))
  if (resolved.state !== 'ready') {
    return resolved
  }
  return {
    state: 'ready',
    connection: resolved.urls.name,
    connectionId: resolved.urls.id,
    readUrl: resolved.urls.readUrl,
  }
}

export async function activeWriteTarget(
  deps: ConnectionDeps,
  principal: Principal,
): Promise<ActiveWriteTarget> {
  const holder: ActiveHolder =
    deps.authMode === 'insecure-no-auth' ? { anonymous: true } : { username: principal.username }
  const resolved = await resolveActive(deps, holder)
  if (resolved.state !== 'ready') {
    return resolved
  }
  const { urls } = resolved
  return {
    state: 'ready',
    connection: urls.name,
    connectionId: urls.id,
    readUrl: urls.readUrl,
    writeUrl: urls.writeUrl === '' ? null : urls.writeUrl,
  }
}

export async function activeGate(deps: ConnectionDeps, request: Request): Promise<ActiveGate> {
  const target = await activeReadTarget(deps, request)
  if (target.state !== 'ready') {
    return target
  }
  const result: GateResult = await gateConnection(target.readUrl, {
    statementTimeoutMs: deps.statementTimeoutMs,
    poolSize: deps.poolSize,
  })
  return { ...result, connection: target.connection }
}

export async function activeGateEndpoint(
  deps: ConnectionDeps,
  request: Request,
): Promise<Response> {
  try {
    return json(200, await activeGate(deps, request))
  } catch (error) {
    return failure(error)
  }
}

export async function deleteEndpoint(
  deps: ConnectionDeps,
  request: Request,
  id: string,
): Promise<Response> {
  try {
    const before = await readUrlInUse(deps, id)
    const deleted = await deleteConnection(deps.pool, id, await principalFor(deps, request))
    if (before !== null) {
      await closeReadPoolsFor(before)
    }
    return json(200, deleted)
  } catch (error) {
    return failure(error)
  }
}

export async function activeEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  try {
    const body = await readBody(request)
    const id =
      typeof body === 'object' && body !== null && 'id' in body && typeof body.id === 'string'
        ? body.id
        : undefined
    if (id === undefined) {
      throw new ConnectionInputError('id is required')
    }
    await setActiveConnection(deps.pool, await holderOf(deps, request), id)
    return json(200, { activeId: id })
  } catch (error) {
    return failure(error)
  }
}
