import type pg from 'pg'
import { recordChange } from '../audit/changes'
import { inTransaction } from '../transaction'
import type { Principal } from './gate'
import { hashPassword, maxPasswordLength, minPasswordLength } from './password'
import { type Role, roles } from './policy'
import { endSessionsOf } from './sessions'

export type ManagedUser = {
  id: string
  username: string
  role: Role
  source: 'local' | 'oidc'
  disabled: boolean
  createdAt: string
}

export class UserAdminError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'UserAdminError'
  }
}

type Row = {
  id: string
  username: string
  role: Role
  source: 'local' | 'oidc'
  disabled_at: Date | null
  created_at: Date
}

const columns = 'id::text, username, role, source, disabled_at, created_at'

function view(row: Row): ManagedUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    source: row.source,
    disabled: row.disabled_at !== null,
    createdAt: row.created_at.toISOString(),
  }
}

function parseId(id: string): string {
  if (!/^[0-9]{1,18}$/.test(id)) {
    throw new UserAdminError(404, 'not_found', 'No such user')
  }
  return id
}

function parseRole(value: unknown): Role {
  if (typeof value !== 'string' || !(roles as readonly string[]).includes(value)) {
    throw new UserAdminError(400, 'bad_request', `The role must be one of ${roles.join(', ')}`)
  }
  return value as Role
}

const usernamePattern = /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/
const maxUsernameLength = 64

function parseUsername(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (trimmed.length < 1 || trimmed.length > maxUsernameLength || !usernamePattern.test(trimmed)) {
    throw new UserAdminError(
      400,
      'bad_request',
      `The username must be 1 to ${maxUsernameLength} characters: ASCII letters and digits, then letters, digits and . _ @ + -, with no spaces`,
    )
  }
  return trimmed.toLowerCase()
}

export function parseNewPassword(value: unknown): string {
  if (typeof value !== 'string') {
    throw new UserAdminError(400, 'bad_request', 'A password is required')
  }
  if (value.length < minPasswordLength) {
    throw new UserAdminError(
      400,
      'bad_request',
      `The password must be at least ${minPasswordLength} characters`,
    )
  }
  if (value.length > maxPasswordLength) {
    throw new UserAdminError(
      400,
      'bad_request',
      `The password must be at most ${maxPasswordLength} characters`,
    )
  }
  return value
}

export async function listUsers(pool: pg.Pool): Promise<ManagedUser[]> {
  const result = await pool.query<Row>(`SELECT ${columns} FROM users ORDER BY username`)
  return result.rows.map(view)
}

export async function addUser(
  pool: pg.Pool,
  actor: Principal,
  input: { username: unknown; password: unknown; role: unknown },
): Promise<ManagedUser> {
  const username = parseUsername(input.username)
  const password = parseNewPassword(input.password)
  const role = parseRole(input.role)
  const hash = await hashPassword(password)
  return inTransaction(pool, async (client) => {
    const inserted = await client.query<Row>(
      `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)
       ON CONFLICT (username) DO NOTHING RETURNING ${columns}`,
      [username, hash, role],
    )
    const row = inserted.rows[0]
    if (row === undefined) {
      throw new UserAdminError(
        409,
        'duplicate_username',
        `The username "${username}" is already taken`,
      )
    }
    await recordChange(client, actor, {
      action: 'user_create',
      targetIds: [row.id],
      parameters: { username: row.username, role: row.role },
    })
    return view(row)
  })
}

async function lockedTarget(client: pg.PoolClient, id: string): Promise<Row> {
  await client.query(
    `SELECT 1 FROM users WHERE role = 'admin' AND disabled_at IS NULL ORDER BY id FOR UPDATE`,
  )
  const found = await client.query<Row>(`SELECT ${columns} FROM users WHERE id = $1 FOR UPDATE`, [
    parseId(id),
  ])
  const row = found.rows[0]
  if (row === undefined) {
    throw new UserAdminError(404, 'not_found', 'No such user')
  }
  return row
}

async function refuseIfLastAdmin(client: pg.PoolClient, target: Row, what: string) {
  if (target.role !== 'admin' || target.disabled_at !== null) {
    return
  }
  const admins = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL`,
  )
  if (admins.rows[0]?.n === '1') {
    throw new UserAdminError(
      409,
      'last_admin',
      `"${target.username}" is the last admin and cannot be ${what}: make another user an enabled admin first`,
    )
  }
}

export async function updateUser(
  pool: pg.Pool,
  actor: Principal,
  id: string,
  change: { role?: unknown; disabled?: unknown; password?: unknown },
): Promise<ManagedUser> {
  const hasRole = change.role !== undefined
  const hasDisabled = change.disabled !== undefined
  const hasPassword = change.password !== undefined
  if ([hasRole, hasDisabled, hasPassword].filter(Boolean).length !== 1) {
    throw new UserAdminError(
      400,
      'bad_request',
      'Send one of a role, a disabled flag or a new password',
    )
  }
  if (hasPassword) {
    const hash = await hashPassword(parseNewPassword(change.password))
    return inTransaction(pool, async (client) => {
      const target = await lockedTarget(client, id)
      if (target.source !== 'local') {
        throw new UserAdminError(
          409,
          'not_local',
          `"${target.username}" signs in through the identity provider and has no password here`,
        )
      }
      const updated = await client.query<Row>(
        `UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING ${columns}`,
        [target.id, hash],
      )
      await endSessionsOf(client, target.id)
      await recordChange(client, actor, {
        action: 'user_password_reset',
        targetIds: [target.id],
        parameters: { username: target.username },
      })
      return view(updated.rows[0] as Row)
    })
  }
  if (hasRole) {
    const role = parseRole(change.role)
    return inTransaction(pool, async (client) => {
      const target = await lockedTarget(client, id)
      if (role !== 'admin') {
        await refuseIfLastAdmin(client, target, 'demoted')
      }
      const updated = await client.query<Row>(
        `UPDATE users SET role = $2 WHERE id = $1 RETURNING ${columns}`,
        [target.id, role],
      )
      await recordChange(client, actor, {
        action: 'user_role',
        targetIds: [target.id],
        parameters: { username: target.username, from: target.role, to: role },
      })
      return view(updated.rows[0] as Row)
    })
  }
  if (typeof change.disabled !== 'boolean') {
    throw new UserAdminError(400, 'bad_request', 'The disabled flag must be true or false')
  }
  const disabled = change.disabled
  return inTransaction(pool, async (client) => {
    const target = await lockedTarget(client, id)
    if (disabled) {
      await refuseIfLastAdmin(client, target, 'disabled')
    }
    const updated = await client.query<Row>(
      `UPDATE users SET disabled_at = CASE WHEN $2::boolean THEN COALESCE(disabled_at, now()) ELSE NULL END
        WHERE id = $1 RETURNING ${columns}`,
      [target.id, disabled],
    )
    if (disabled) {
      await client.query('DELETE FROM sessions WHERE user_id = $1', [target.id])
    }
    await recordChange(client, actor, {
      action: disabled ? 'user_disable' : 'user_enable',
      targetIds: [target.id],
      parameters: { username: target.username },
    })
    return view(updated.rows[0] as Row)
  })
}

export async function removeUser(pool: pg.Pool, actor: Principal, id: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    const target = await lockedTarget(client, id)
    await refuseIfLastAdmin(client, target, 'deleted')
    await client.query('DELETE FROM users WHERE id = $1', [target.id])
    await recordChange(client, actor, {
      action: 'user_delete',
      targetIds: [target.id],
      parameters: { username: target.username, role: target.role, source: target.source },
    })
  })
}
