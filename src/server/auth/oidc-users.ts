import { createHash } from 'node:crypto'
import type pg from 'pg'
import type { OidcIdentity } from './oidc'
import type { Role } from './policy'

export const defaultOidcRole: Role = 'viewer'
const maxNameLength = 55

function sanitize(candidate: string | undefined): string {
  if (candidate === undefined) {
    return ''
  }
  return candidate
    .replaceAll(/[^A-Za-z0-9._@+-]/g, '')
    .replace(/^[^A-Za-z0-9]+/, '')
    .toLowerCase()
    .slice(0, maxNameLength)
}

function marker(identity: OidcIdentity): string {
  const digest = createHash('sha256')
    .update(`${identity.issuer}\n${identity.subject}`)
    .digest('hex')
    .slice(0, 8)
  return `+${digest}`
}

// A preferred_username is often set freely by the person, so it never becomes a bare name: it always carries the +<hash> marker that tells one person from another.
export function oidcUsername(identity: OidcIdentity): string {
  if (identity.emailVerified) {
    const fromEmail = sanitize(identity.email)
    if (fromEmail !== '') {
      return fromEmail
    }
  }
  const fromPreferred = sanitize(identity.preferredUsername)
  if (fromPreferred !== '') {
    return `${fromPreferred}${marker(identity)}`
  }
  const fromSubject = sanitize(identity.subject)
  if (fromSubject !== '') {
    return fromSubject
  }
  throw new Error(`cannot form a user name from OIDC subject ${identity.subject}`)
}

function disambiguated(identity: OidcIdentity, username: string): string {
  return username.endsWith(marker(identity)) ? username : `${username}${marker(identity)}`
}

export type OidcUser = { id: string; disabled: boolean }

async function findByIdentity(
  pool: pg.Pool,
  identity: OidcIdentity,
): Promise<OidcUser | undefined> {
  const found = await pool.query<OidcUser>(
    `SELECT id::text, disabled_at IS NOT NULL AS disabled
       FROM users WHERE oidc_issuer = $1 AND oidc_subject = $2`,
    [identity.issuer, identity.subject],
  )
  return found.rows[0]
}

async function insertUser(
  pool: pg.Pool,
  identity: OidcIdentity,
  username: string,
  role: Role,
): Promise<OidcUser | undefined> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO users (username, role, source, oidc_issuer, oidc_subject)
     VALUES ($1, $2, 'oidc', $3, $4)
     ON CONFLICT DO NOTHING
     RETURNING id::text`,
    [username, role, identity.issuer, identity.subject],
  )
  const id = inserted.rows[0]?.id
  return id === undefined ? undefined : { id, disabled: false }
}

export async function findOrCreateOidcUser(
  pool: pg.Pool,
  identity: OidcIdentity,
  adminSubjects: readonly string[],
): Promise<OidcUser> {
  const existing = await findByIdentity(pool, identity)
  if (existing !== undefined) {
    return existing
  }
  const role = adminSubjects.includes(identity.subject) ? 'admin' : defaultOidcRole
  const wanted = oidcUsername(identity)
  const created =
    (await insertUser(pool, identity, wanted, role)) ??
    (await findByIdentity(pool, identity)) ??
    (await insertUser(pool, identity, disambiguated(identity, wanted), role)) ??
    (await findByIdentity(pool, identity))
  if (created === undefined) {
    throw new Error(`could not create a user for OIDC subject ${identity.subject}`)
  }
  return created
}
