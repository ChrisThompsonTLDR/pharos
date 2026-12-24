import path from 'node:path'
import type pg from 'pg'
import { recordChange } from '../audit/changes'
import type { Principal } from '../auth/gate'
import { hasControlCharacter } from '../controlCharacters'
import type { CheckReport } from '../dbos/check'
import { inTransaction } from '../transaction'
import { DecryptionError, decryptSecret, encryptSecret, maskUrl } from './secrets'

export class ConnectionInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConnectionInputError'
  }
}

export class DuplicateConnectionError extends Error {
  constructor(name: string) {
    super(`a connection named "${name}" already exists; names are unique regardless of case`)
    this.name = 'DuplicateConnectionError'
  }
}

export class ConnectionNotFoundError extends Error {
  constructor() {
    super('that connection does not exist')
    this.name = 'ConnectionNotFoundError'
  }
}

export class ConnectionDecryptionError extends Error {
  readonly connectionName: string

  constructor(name: string, reason: string) {
    super(`the stored connection strings of "${name}" cannot be used: ${reason}`)
    this.name = 'ConnectionDecryptionError'
    this.connectionName = name
  }
}

export type CheckStatus = 'unchecked' | 'passed' | 'failed'

export type ConnectionSummary = {
  id: string
  name: string
  usesOneUrl: boolean
  status: CheckStatus
  checkedAt: string | null
  schemaVersion: number | null
  encrypted: boolean | null
  failures: { name: string; message: string }[]
}

export type ConnectionForEdit =
  | {
      keyMismatch: false
      id: string
      name: string
      usesOneUrl: boolean
      readUrlMasked: string | null
      writeUrlMasked: string
    }
  | { keyMismatch: true; id: string; name: string; usesOneUrl: boolean; message: string }

export type ConnectionUrls = {
  id: string
  name: string
  readUrl: string
  writeUrl: string
  usesOneUrl: boolean
}

export type ActiveHolder = { anonymous: true } | { username: string }

export type Row = {
  id: string
  name: string
  read_url_encrypted: string | null
  write_url_encrypted: string
  check_result: CheckReport | null
  checked_at: Date | null
}

const maxNameLength = 64
const columns = 'id::text, name, read_url_encrypted, write_url_encrypted, check_result, checked_at'

export function isEncryptedUrl(value: string): boolean {
  const mode = new URL(value).searchParams.get('sslmode')
  return mode !== null && mode !== '' && mode !== 'disable'
}

function encryptionOf(row: Row, key: Buffer): boolean | null {
  try {
    const write = decryptSecret(key, binding(row.id, 'write_url'), row.write_url_encrypted)
    const read =
      row.read_url_encrypted === null
        ? write
        : decryptSecret(key, binding(row.id, 'read_url'), row.read_url_encrypted)
    return isEncryptedUrl(write) && isEncryptedUrl(read)
  } catch (error) {
    if (error instanceof DecryptionError) {
      return null
    }
    throw error
  }
}

export function connectionSummary(row: Row, key: Buffer): ConnectionSummary {
  const report = row.check_result
  const checked = {
    checkedAt: row.checked_at === null ? null : row.checked_at.toISOString(),
    schemaVersion: report?.schemaVersion ?? null,
    encrypted: encryptionOf(row, key),
    failures: (report?.failures ?? []).map(({ name, message }) => ({ name, message })),
  }
  return {
    id: row.id,
    name: row.name,
    usesOneUrl: row.read_url_encrypted === null,
    status: report === null ? 'unchecked' : report.ok ? 'passed' : 'failed',
    ...checked,
  }
}

function binding(id: string, column: 'read_url' | 'write_url'): string {
  return `connection:${id}:${column}`
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw new ConnectionInputError(`${field} must be text`)
  }
  if (hasControlCharacter(value)) {
    throw new ConnectionInputError(`${field} must not contain control characters`)
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function checkedName(value: string): string {
  if (value.length > maxNameLength) {
    throw new ConnectionInputError(`the name must be at most ${maxNameLength} characters`)
  }
  return value
}

function hasSeveralHosts(value: string): boolean {
  const authority = value.slice(value.indexOf('://') + 3).split(/[/?#]/, 1)[0] ?? ''
  return authority.slice(authority.lastIndexOf('@') + 1).includes(',')
}

const allowedParameters = new Set(['sslmode', 'application_name', 'connect_timeout', 'sslrootcert'])

export const sslRootCertDirName = 'PHAROS_SSL_ROOT_CERT_DIR'

export type UrlOptions = { sslRootCertDir?: string | undefined }

function insideDirectory(file: string, directory: string): boolean {
  const root = path.resolve(directory)
  return path.isAbsolute(file) && path.resolve(file).startsWith(root + path.sep)
}

function checkedParameters(url: URL, field: string, options: UrlOptions): void {
  for (const [name, value] of url.searchParams) {
    if (!allowedParameters.has(name)) {
      throw new ConnectionInputError(
        `${field} has the parameter "${name}", which is not allowed; the allowed parameters are ${[...allowedParameters].join(', ')}`,
      )
    }
    if (name === 'sslrootcert') {
      if (options.sslRootCertDir === undefined) {
        throw new ConnectionInputError(
          `${field} has the parameter "sslrootcert", which needs ${sslRootCertDirName} to name the directory that holds the certificate`,
        )
      }
      if (!insideDirectory(value, options.sslRootCertDir)) {
        throw new ConnectionInputError(
          `${field} has a "sslrootcert" outside the directory named by ${sslRootCertDirName}`,
        )
      }
    }
  }
}

function checkedUrl(value: string, field: string, options: UrlOptions): string {
  if (!/^(postgres|postgresql):\/\//.test(value)) {
    throw new ConnectionInputError(`${field} must be a postgres:// or postgresql:// url`)
  }
  if (hasSeveralHosts(value)) {
    throw new ConnectionInputError(
      `${field} lists more than one host: the app connects to one server per connection, so give one host`,
    )
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ConnectionInputError(`${field} is not a valid url`)
  }
  checkedParameters(url, field, options)
  return value
}

export type ConnectionInput = {
  name: string | undefined
  readUrl: string | undefined
  writeUrl: string | undefined
  removeReadUrl: boolean
}

export function parseConnectionInput(body: unknown, options: UrlOptions = {}): ConnectionInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ConnectionInputError('the request body must be a JSON object')
  }
  const fields = body as Record<string, unknown>
  const name = optionalText(fields.name, 'the name')
  const readUrl = optionalText(fields.readUrl, 'the read-only url')
  const writeUrl = optionalText(fields.writeUrl, 'the write url')
  const removeReadUrl = fields.removeReadUrl === true
  if (removeReadUrl && readUrl !== undefined) {
    throw new ConnectionInputError('give a new read-only url or remove it, not both')
  }
  return {
    name: name === undefined ? undefined : checkedName(name),
    readUrl: readUrl === undefined ? undefined : checkedUrl(readUrl, 'the read-only url', options),
    writeUrl: writeUrl === undefined ? undefined : checkedUrl(writeUrl, 'the write url', options),
    removeReadUrl,
  }
}

function pgCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined
}

function validId(id: string): boolean {
  return /^[1-9][0-9]{0,17}$/.test(id)
}

export async function connectionNameOf(pool: pg.Pool, id: string): Promise<string | null> {
  if (!validId(id)) {
    return null
  }
  const result = await pool.query<{ name: string }>('SELECT name FROM connections WHERE id = $1', [
    id,
  ])
  return result.rows[0]?.name ?? null
}

export async function listConnections(pool: pg.Pool, key: Buffer): Promise<ConnectionSummary[]> {
  const result = await pool.query<Row>(`SELECT ${columns} FROM connections ORDER BY lower(name)`)
  return result.rows.map((row) => connectionSummary(row, key))
}

export async function createConnection(
  pool: pg.Pool,
  key: Buffer,
  actor: Principal,
  input: ConnectionInput,
  report: CheckReport,
): Promise<ConnectionSummary> {
  if (input.name === undefined) {
    throw new ConnectionInputError('the name is required')
  }
  if (input.writeUrl === undefined) {
    throw new ConnectionInputError('the write url is required')
  }
  const reserved = await pool.query<{ id: string }>(
    "SELECT nextval(pg_get_serial_sequence('connections', 'id'))::text AS id",
  )
  const id = (reserved.rows[0] as { id: string }).id
  try {
    const name = input.name
    const writeUrl = input.writeUrl
    return await inTransaction(pool, async (client) => {
      const result = await client.query<Row>(
        `INSERT INTO connections
           (id, name, read_url_encrypted, write_url_encrypted, created_by, check_result, checked_at)
         OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)
         RETURNING ${columns}`,
        [
          id,
          name,
          input.readUrl === undefined
            ? null
            : encryptSecret(key, binding(id, 'read_url'), input.readUrl),
          encryptSecret(key, binding(id, 'write_url'), writeUrl),
          actor.username,
          JSON.stringify(report),
          report.checkedAt,
        ],
      )
      await recordChange(client, actor, {
        action: 'connection_create',
        targetIds: [id],
        connection: { id, name },
        parameters: { endpoints: input.readUrl === undefined ? 'one' : 'read and write' },
      })
      return connectionSummary(result.rows[0] as Row, key)
    })
  } catch (error) {
    if (pgCode(error) === '23505') {
      throw new DuplicateConnectionError(input.name)
    }
    throw error
  }
}

async function findRow(pool: pg.Pool, id: string): Promise<Row> {
  if (!validId(id)) {
    throw new ConnectionNotFoundError()
  }
  const result = await pool.query<Row>(`SELECT ${columns} FROM connections WHERE id = $1`, [id])
  const row = result.rows[0]
  if (row === undefined) {
    throw new ConnectionNotFoundError()
  }
  return row
}

export async function resolveConnectionUrls(
  pool: pg.Pool,
  key: Buffer,
  id: string,
): Promise<ConnectionUrls> {
  const row = await findRow(pool, id)
  try {
    const writeUrl = decryptSecret(key, binding(row.id, 'write_url'), row.write_url_encrypted)
    const readUrl =
      row.read_url_encrypted === null
        ? writeUrl
        : decryptSecret(key, binding(row.id, 'read_url'), row.read_url_encrypted)
    return {
      id: row.id,
      name: row.name,
      readUrl,
      writeUrl,
      usesOneUrl: row.read_url_encrypted === null,
    }
  } catch (error) {
    if (error instanceof DecryptionError) {
      throw new ConnectionDecryptionError(row.name, error.message)
    }
    throw error
  }
}

export async function recordCheck(
  pool: pg.Pool,
  key: Buffer,
  id: string,
  report: CheckReport,
): Promise<ConnectionSummary> {
  if (!validId(id)) {
    throw new ConnectionNotFoundError()
  }
  const result = await pool.query<Row>(
    `UPDATE connections SET check_result = $2::jsonb, checked_at = $3::timestamptz
      WHERE id = $1 RETURNING ${columns}`,
    [id, JSON.stringify(report), report.checkedAt],
  )
  const row = result.rows[0]
  if (row === undefined) {
    throw new ConnectionNotFoundError()
  }
  return connectionSummary(row, key)
}

export type UrlPair = { readUrl: string | null; writeUrl: string }

export async function urlsAfterUpdate(
  pool: pg.Pool,
  key: Buffer,
  id: string,
  input: ConnectionInput,
): Promise<UrlPair> {
  const row = await findRow(pool, id)
  const keepsRead =
    row.read_url_encrypted !== null && input.readUrl === undefined && !input.removeReadUrl
  if (input.writeUrl !== undefined && !keepsRead) {
    return { readUrl: input.readUrl ?? null, writeUrl: input.writeUrl }
  }
  const stored = await resolveConnectionUrls(pool, key, id)
  return {
    readUrl: input.removeReadUrl
      ? null
      : (input.readUrl ?? (stored.usesOneUrl ? null : stored.readUrl)),
    writeUrl: input.writeUrl ?? stored.writeUrl,
  }
}

export async function connectionForEdit(
  pool: pg.Pool,
  key: Buffer,
  id: string,
): Promise<ConnectionForEdit> {
  try {
    const urls = await resolveConnectionUrls(pool, key, id)
    return {
      keyMismatch: false,
      id: urls.id,
      name: urls.name,
      usesOneUrl: urls.usesOneUrl,
      readUrlMasked: urls.usesOneUrl ? null : maskUrl(urls.readUrl),
      writeUrlMasked: maskUrl(urls.writeUrl),
    }
  } catch (error) {
    if (error instanceof ConnectionDecryptionError) {
      const row = await findRow(pool, id)
      return {
        keyMismatch: true,
        id: row.id,
        name: row.name,
        usesOneUrl: row.read_url_encrypted === null,
        message: error.message,
      }
    }
    throw error
  }
}

export async function updateConnection(
  pool: pg.Pool,
  key: Buffer,
  id: string,
  input: ConnectionInput,
  report: CheckReport,
  actor: Principal,
): Promise<ConnectionSummary> {
  if (!validId(id)) {
    throw new ConnectionNotFoundError()
  }
  try {
    return await inTransaction(pool, async (client) => {
      const previous = await client.query<{ name: string }>(
        'SELECT name FROM connections WHERE id = $1 FOR UPDATE',
        [id],
      )
      const result = await client.query<Row>(
        `UPDATE connections
          SET name = COALESCE($2::text, name),
              read_url_encrypted = CASE
                WHEN $3::text IS NOT NULL THEN $3::text
                WHEN $5::boolean THEN NULL
                ELSE read_url_encrypted END,
              write_url_encrypted = COALESCE($4::text, write_url_encrypted),
              check_result = $6::jsonb,
              checked_at = $7::timestamptz,
              updated_at = now()
        WHERE id = $1 RETURNING ${columns}`,
        [
          id,
          input.name ?? null,
          input.readUrl === undefined
            ? null
            : encryptSecret(key, binding(id, 'read_url'), input.readUrl),
          input.writeUrl === undefined
            ? null
            : encryptSecret(key, binding(id, 'write_url'), input.writeUrl),
          input.removeReadUrl,
          JSON.stringify(report),
          report.checkedAt,
        ],
      )
      const row = result.rows[0]
      if (row === undefined) {
        throw new ConnectionNotFoundError()
      }
      const changed = [
        input.name !== undefined && input.name !== previous.rows[0]?.name ? 'name' : null,
        input.readUrl !== undefined ? 'read' : null,
        input.removeReadUrl ? 'read removed' : null,
        input.writeUrl !== undefined ? 'write' : null,
      ].filter((part) => part !== null)
      await recordChange(client, actor, {
        action: 'connection_update',
        targetIds: [row.id],
        connection: { id: row.id, name: row.name },
        parameters: {
          changed: changed.join(', '),
          previousName: previous.rows[0]?.name ?? null,
        },
      })
      return connectionSummary(row, key)
    })
  } catch (error) {
    if (pgCode(error) === '23505') {
      throw new DuplicateConnectionError(input.name ?? 'that name')
    }
    throw error
  }
}

export async function deleteConnection(
  pool: pg.Pool,
  id: string,
  actor: Principal,
): Promise<{ name: string }> {
  if (!validId(id)) {
    throw new ConnectionNotFoundError()
  }
  return inTransaction(pool, async (client) => {
    const result = await client.query<{ name: string }>(
      'DELETE FROM connections WHERE id = $1 RETURNING name',
      [id],
    )
    const row = result.rows[0]
    if (row === undefined) {
      throw new ConnectionNotFoundError()
    }
    await recordChange(client, actor, {
      action: 'connection_delete',
      targetIds: [id],
      connection: { id, name: row.name },
    })
    return { name: row.name }
  })
}

export async function activeConnectionId(
  pool: pg.Pool,
  holder: ActiveHolder,
): Promise<string | null> {
  const result =
    'anonymous' in holder
      ? await pool.query<{ id: string }>(
          'SELECT connection_id::text AS id FROM active_connections WHERE anonymous',
        )
      : await pool.query<{ id: string }>(
          `SELECT a.connection_id::text AS id
             FROM active_connections a JOIN users u ON u.id = a.user_id
            WHERE u.username = $1`,
          [holder.username],
        )
  return result.rows[0]?.id ?? null
}

export async function setActiveConnection(
  pool: pg.Pool,
  holder: ActiveHolder,
  id: string,
): Promise<void> {
  if (!validId(id)) {
    throw new ConnectionNotFoundError()
  }
  try {
    const result =
      'anonymous' in holder
        ? await pool.query(
            `INSERT INTO active_connections (anonymous, connection_id) VALUES (true, $1)
             ON CONFLICT (anonymous) WHERE anonymous
             DO UPDATE SET connection_id = EXCLUDED.connection_id`,
            [id],
          )
        : await pool.query(
            `INSERT INTO active_connections (user_id, connection_id)
             SELECT id, $2 FROM users WHERE username = $1
             ON CONFLICT (user_id) DO UPDATE SET connection_id = EXCLUDED.connection_id`,
            [holder.username, id],
          )
    if (result.rowCount !== 1) {
      throw new Error('the signed-in user no longer exists')
    }
  } catch (error) {
    if (pgCode(error) === '23503') {
      throw new ConnectionNotFoundError()
    }
    throw error
  }
}
