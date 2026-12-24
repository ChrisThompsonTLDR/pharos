import type pg from 'pg'
import { recordChange } from '../audit/changes'
import type { FirstAdmin } from '../config'
import { inTransaction } from '../transaction'
import type { Principal } from './gate'
import { hashPassword, minPasswordLength } from './password'
import type { Role } from './policy'
import { endSessionsOf } from './sessions'

export class FirstAdminError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FirstAdminError'
  }
}

export type UserRow = {
  id: string
  username: string
  password_hash: string | null
  role: Role
  disabled: boolean
}

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase()
}

export async function findUser(pool: pg.Pool, username: string): Promise<UserRow | undefined> {
  const result = await pool.query<UserRow>(
    "SELECT id::text, username, password_hash, role, disabled_at IS NOT NULL AS disabled FROM users WHERE username = $1 AND source = 'local'",
    [normalizeUsername(username)],
  )
  return result.rows[0]
}

export async function createUser(
  pool: pg.Pool,
  username: string,
  password: string,
  role: Role,
): Promise<void> {
  await pool.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
    normalizeUsername(username),
    await hashPassword(password),
    role,
  ])
}

export async function ensureFirstAdmin(
  pool: pg.Pool,
  firstAdmin: FirstAdmin | undefined,
  log: (message: string) => void,
): Promise<void> {
  const existing = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM users')
  if (existing.rows[0]?.n !== '0') {
    return
  }
  if (firstAdmin === undefined) {
    throw new FirstAdminError(
      'the store has no users and PHAROS_AUTH_MODE is local: set PHAROS_ADMIN_USERNAME and PHAROS_ADMIN_PASSWORD (or PHAROS_ADMIN_PASSWORD_FILE) to create the first admin',
    )
  }
  const username = normalizeUsername(firstAdmin.username)
  if (username === '') {
    throw new FirstAdminError('PHAROS_ADMIN_USERNAME must not be empty')
  }
  if (firstAdmin.password.length < minPasswordLength) {
    throw new FirstAdminError(
      `the first admin password must be at least ${minPasswordLength} characters`,
    )
  }
  const hash = await hashPassword(firstAdmin.password)
  const client = await pool.connect()
  let inserted: number | null
  try {
    await client.query('BEGIN')
    await client.query("SELECT pg_advisory_xact_lock(hashtext('dbos-ui first admin'))")
    const result = await client.query(
      `INSERT INTO users (username, password_hash, role)
       SELECT $1, $2, 'admin' WHERE NOT EXISTS (SELECT 1 FROM users)`,
      [username, hash],
    )
    await client.query('COMMIT')
    inserted = result.rowCount
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  if (inserted === 1) {
    log(`created the first admin "${username}" from the environment`)
  }
}

// The new hash, the end of the other sessions and the audit entry happen together or not at all.
export async function replacePassword(
  pool: pg.Pool,
  actor: Principal,
  userId: string,
  passwordHash: string,
  keepToken: string | undefined,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const changed = await client.query<{ username: string }>(
      "UPDATE users SET password_hash = $2 WHERE id = $1 AND source = 'local' RETURNING username",
      [userId, passwordHash],
    )
    const row = changed.rows[0]
    if (row === undefined) {
      return
    }
    await endSessionsOf(client, userId, keepToken)
    await recordChange(client, actor, {
      action: 'user_password_change',
      targetIds: [userId],
      parameters: { username: row.username },
    })
  })
}
