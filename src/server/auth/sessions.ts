import { createHash, randomBytes } from 'node:crypto'
import type pg from 'pg'
import type { Role } from './policy'

export type SessionInfo = { userId: string; username: string; role: Role; csrfToken: string }

export function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token).digest()
}

export function newToken(): string {
  return randomBytes(32).toString('base64url')
}

export async function createSession(
  pool: pg.Pool,
  userId: string,
  idleTimeoutHours: number,
  maxHours: number,
): Promise<{ token: string; csrfToken: string }> {
  const token = newToken()
  const csrfToken = newToken()
  await pool.query(
    `DELETE FROM sessions
      WHERE last_seen_at <= now() - make_interval(hours => $1::int)
         OR created_at <= now() - make_interval(hours => $2::int)`,
    [idleTimeoutHours, maxHours],
  )
  await pool.query('INSERT INTO sessions (token_hash, user_id, csrf_token) VALUES ($1, $2, $3)', [
    tokenHash(token),
    userId,
    csrfToken,
  ])
  return { token, csrfToken }
}

export async function touchSession(
  pool: pg.Pool,
  token: string,
  idleTimeoutHours: number,
  maxHours: number,
  renew: boolean,
): Promise<SessionInfo | undefined> {
  const result = await pool.query<{
    user_id: string
    username: string
    role: Role
    csrf_token: string
  }>(
    `WITH found AS (
       SELECT s.token_hash, u.id::text AS user_id, u.username, u.role, s.csrf_token
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1
          AND u.disabled_at IS NULL
          AND s.last_seen_at > now() - make_interval(hours => $2::int)
          AND s.created_at > now() - make_interval(hours => $3::int)
     ), renewed AS (
       UPDATE sessions SET last_seen_at = now()
        WHERE $4::boolean AND token_hash IN (SELECT token_hash FROM found)
     )
     SELECT user_id, username, role, csrf_token FROM found`,
    [tokenHash(token), idleTimeoutHours, maxHours, renew],
  )
  const row = result.rows[0]
  return row === undefined
    ? undefined
    : { userId: row.user_id, username: row.username, role: row.role, csrfToken: row.csrf_token }
}

export async function endSessionsOf(
  db: pg.Pool | pg.PoolClient,
  userId: string,
  exceptToken?: string,
): Promise<void> {
  await db.query(
    'DELETE FROM sessions WHERE user_id = $1 AND ($2::bytea IS NULL OR token_hash <> $2::bytea)',
    [userId, exceptToken === undefined ? null : tokenHash(exceptToken)],
  )
}

export async function deleteSession(pool: pg.Pool, token: string): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token)])
}
