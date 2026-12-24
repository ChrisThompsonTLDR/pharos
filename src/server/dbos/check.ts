import { DatabaseFailure, describeFailure } from './errors'
import { mergeGrants, readGrantsFor, type TableGrant, writeGrants } from './grants'
import { type ReadOnlySession, type SessionOptions, withReadOnlySession } from './session'
import * as statements from './statements'
import {
  dbosSchema,
  postgresMajorSupported,
  schemaVersionSupported,
  unsupportedPostgresVersionMessage,
  unsupportedSchemaVersionMessage,
} from './window'

export type CredentialKind = 'read' | 'write' | 'single'

export type FailureName =
  | 'unreachable'
  | 'check-failed'
  | 'unsupported-postgres-version'
  | 'unsupported-schema-version'
  | 'schema-missing'
  | 'table-missing'
  | 'missing-privilege'
  | 'excess-privilege'
  | 'different-database'

export type CheckFailure = {
  name: FailureName
  credential: CredentialKind
  message: string
  object?: string
  privilege?: string
}

export type CheckReport = {
  ok: boolean
  failures: CheckFailure[]
  schemaVersion: number | null
  postgresVersions: { credential: CredentialKind; version: string }[]
  checkedAt: string
}

export type CheckTarget = { readUrl: string | null; writeUrl: string }

export type DatabaseIdentity = {
  database: string
  databaseOid: string
  systemIdentifier: string
  schemaOid: string | null
}

const credentialLabel: Record<CredentialKind, string> = {
  read: 'the read-only URL',
  write: 'the write URL',
  single: 'the URL (used for reads and writes)',
}

type Inspection = {
  failures: CheckFailure[]
  schemaVersion: number | null
  postgresVersion: string | null
  schemaUnsupported: boolean
  identity: DatabaseIdentity | null
}

type PrivilegeRow = {
  table_name: string
  privilege: string
  table_exists: boolean
  granted: boolean
}

export function differingFacts(a: DatabaseIdentity, b: DatabaseIdentity): string[] {
  const facts: string[] = []
  if (a.systemIdentifier !== b.systemIdentifier) {
    facts.push('Postgres cluster')
  }
  if (a.database !== b.database || a.databaseOid !== b.databaseOid) {
    facts.push('database')
  }
  if (a.schemaOid !== b.schemaOid) {
    facts.push(`${dbosSchema} schema`)
  }
  return facts
}

async function missingFromSchema(
  session: ReadOnlySession,
  credential: CredentialKind,
  grants: readonly TableGrant[],
  checkUsage: boolean,
): Promise<CheckFailure[]> {
  const failures: CheckFailure[] = []
  const usage = await session.rows<{ usage: boolean }>(statements.schemaUsage, [dbosSchema])
  const present = usage[0]
  if (present === undefined) {
    return [
      {
        name: 'schema-missing',
        credential,
        object: `schema ${dbosSchema}`,
        message: `${credentialLabel[credential]} reaches a database with no "${dbosSchema}" schema, so it is not a DBOS system database`,
      },
    ]
  }
  if (checkUsage && !present.usage) {
    failures.push({
      name: 'missing-privilege',
      credential,
      object: `schema ${dbosSchema}`,
      privilege: 'USAGE',
      message: `${credentialLabel[credential]} lacks USAGE on schema ${dbosSchema}`,
    })
  }
  const wanted = grants.flatMap((grant) =>
    grant.privileges.map((privilege) => ({ table: grant.table, privilege })),
  )
  const rows = await session.rows<PrivilegeRow>(statements.tablePrivileges, [
    wanted.map((w) => w.table),
    wanted.map((w) => w.privilege),
    dbosSchema,
  ])
  const missingTables = new Set<string>()
  for (const row of rows) {
    const object = `${dbosSchema}.${row.table_name}`
    if (!row.table_exists) {
      if (!missingTables.has(row.table_name)) {
        missingTables.add(row.table_name)
        failures.push({
          name: 'table-missing',
          credential,
          object,
          message: `table ${object} does not exist in this database`,
        })
      }
    } else if (!row.granted) {
      failures.push({
        name: 'missing-privilege',
        credential,
        object,
        privilege: row.privilege,
        message: `${credentialLabel[credential]} lacks ${row.privilege} on ${object}`,
      })
    }
  }
  return failures
}

function excess(
  credential: CredentialKind,
  object: string,
  privilege: string,
  why: string,
): CheckFailure {
  return {
    name: 'excess-privilege',
    credential,
    object,
    privilege,
    message: `${credentialLabel[credential]} ${why}`,
  }
}

async function excessFromSchema(
  session: ReadOnlySession,
  credential: CredentialKind,
  contract: readonly TableGrant[],
): Promise<CheckFailure[]> {
  const [role] = await session.rows<{ superuser: boolean }>(statements.roleIsSuperuser)
  if (role?.superuser === true) {
    return [excess(credential, 'role', 'SUPERUSER', 'is a superuser, which it must not be')]
  }
  const failures: CheckFailure[] = []
  const [schema] = await session.rows<{ owned: boolean }>(statements.schemaOwnership, [dbosSchema])
  if (schema?.owned === true) {
    failures.push(
      excess(credential, `schema ${dbosSchema}`, 'OWNERSHIP', `owns schema ${dbosSchema}`),
    )
  }
  const owned = await session.rows<{ table_name: string }>(statements.ownedTables, [dbosSchema])
  for (const { table_name } of owned) {
    failures.push(
      excess(
        credential,
        `${dbosSchema}.${table_name}`,
        'OWNERSHIP',
        `owns ${dbosSchema}.${table_name}, so it can change its definition`,
      ),
    )
  }
  const forbidden =
    credential === 'read' ? ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] : ['TRUNCATE']
  const tables = contract.map((grant) => grant.table)
  const pairs = tables.flatMap((table) => forbidden.map((privilege) => ({ table, privilege })))
  const rows = await session.rows<PrivilegeRow>(statements.tablePrivileges, [
    pairs.map((p) => p.table),
    pairs.map((p) => p.privilege),
    dbosSchema,
  ])
  const ownedNames = new Set(owned.map((o) => o.table_name))
  for (const row of rows) {
    if (row.table_exists && row.granted && !ownedNames.has(row.table_name)) {
      const object = `${dbosSchema}.${row.table_name}`
      failures.push(
        excess(
          credential,
          object,
          row.privilege,
          `holds ${row.privilege} on ${object}, which it must not have`,
        ),
      )
    }
  }
  const functions = await session.rows<{ function_name: string }>(
    statements.explicitFunctionGrants,
    [dbosSchema],
  )
  for (const { function_name } of functions) {
    const object = `${dbosSchema}.${function_name}()`
    failures.push(
      excess(
        credential,
        object,
        'EXECUTE',
        `was granted EXECUTE on ${object}, which it must not have`,
      ),
    )
  }
  return failures
}

export async function readSchemaVersion(session: ReadOnlySession): Promise<number> {
  const rows = await session.rows<{ version: number }>(statements.schemaVersion)
  const only = rows[0]
  if (rows.length !== 1 || only === undefined) {
    throw new DatabaseFailure(
      `${dbosSchema}.dbos_migrations does not hold exactly one schema version row`,
    )
  }
  return only.version
}

async function readIdentity(session: ReadOnlySession): Promise<DatabaseIdentity> {
  const [row] = await session.rows<{
    database: string
    database_oid: string
    system_identifier: string
    schema_oid: string | null
  }>(statements.databaseIdentity, [dbosSchema])
  if (row === undefined) {
    throw new DatabaseFailure('the server did not identify the database')
  }
  return {
    database: row.database,
    databaseOid: row.database_oid,
    systemIdentifier: row.system_identifier,
    schemaOid: row.schema_oid,
  }
}

async function inspectSession(
  session: ReadOnlySession,
  credential: CredentialKind,
): Promise<Inspection> {
  const result: Inspection = {
    failures: [],
    schemaVersion: null,
    postgresVersion: null,
    schemaUnsupported: false,
    identity: null,
  }
  const [server] = await session.rows<{ version_num: number; version: string }>(
    statements.serverVersion,
  )
  if (server === undefined) {
    throw new DatabaseFailure('the server did not report its version')
  }
  const version = server.version.split(' ')[0] ?? server.version
  result.postgresVersion = version
  if (!postgresMajorSupported(Math.floor(server.version_num / 10_000))) {
    result.failures.push({
      name: 'unsupported-postgres-version',
      credential,
      message: unsupportedPostgresVersionMessage(version),
    })
    return result
  }
  result.identity = await readIdentity(session)
  if (credential === 'write') {
    const missing = await missingFromSchema(session, credential, writeGrants, true)
    result.failures.push(...missing)
    if (!missing.some((failure) => failure.name === 'schema-missing')) {
      result.failures.push(...(await excessFromSchema(session, credential, writeGrants)))
    }
    return result
  }
  const forEveryVersion =
    credential === 'single' ? mergeGrants(readGrantsFor(0), writeGrants) : readGrantsFor(0)
  const first = await missingFromSchema(session, credential, forEveryVersion, true)
  const versionUnreadable = first.some(
    (failure) =>
      failure.name === 'schema-missing' ||
      failure.privilege === 'USAGE' ||
      failure.object === `${dbosSchema}.dbos_migrations`,
  )
  if (versionUnreadable) {
    result.failures.push(...first)
    return result
  }
  const schemaVersion = await readSchemaVersion(session)
  result.schemaVersion = schemaVersion
  if (!schemaVersionSupported(schemaVersion)) {
    result.schemaUnsupported = true
    result.failures.push({
      name: 'unsupported-schema-version',
      credential,
      message: unsupportedSchemaVersionMessage(schemaVersion),
    })
    return result
  }
  const needed =
    credential === 'single'
      ? mergeGrants(readGrantsFor(schemaVersion), writeGrants)
      : readGrantsFor(schemaVersion)
  const missing = await missingFromSchema(session, credential, needed, false)
  result.failures.push(...missing)
  result.failures.push(...(await excessFromSchema(session, credential, needed)))
  return result
}

async function inspect(
  credential: CredentialKind,
  url: string,
  options: SessionOptions,
): Promise<Inspection> {
  let established = false
  try {
    return await withReadOnlySession(
      url,
      (session) => {
        established = true
        return inspectSession(session, credential)
      },
      options,
    )
  } catch (error) {
    return {
      failures: [
        {
          name: established ? 'check-failed' : 'unreachable',
          credential,
          message: `${credentialLabel[credential]}: ${describeFailure(error)}`,
        },
      ],
      schemaVersion: null,
      postgresVersion: null,
      schemaUnsupported: false,
      identity: null,
    }
  }
}

export async function checkConnection(
  target: CheckTarget,
  options: SessionOptions = {},
): Promise<CheckReport> {
  const failures: CheckFailure[] = []
  const postgresVersions: CheckReport['postgresVersions'] = []
  let schemaVersion: number | null = null
  const absorb = (credential: CredentialKind, inspection: Inspection) => {
    failures.push(...inspection.failures)
    if (inspection.postgresVersion !== null) {
      postgresVersions.push({ credential, version: inspection.postgresVersion })
    }
    if (inspection.schemaVersion !== null) {
      schemaVersion = inspection.schemaVersion
    }
  }
  if (target.readUrl === null) {
    absorb('single', await inspect('single', target.writeUrl, options))
  } else {
    const read = await inspect('read', target.readUrl, options)
    absorb('read', read)
    if (!read.schemaUnsupported) {
      const write = await inspect('write', target.writeUrl, options)
      absorb('write', write)
      if (read.identity !== null && write.identity !== null) {
        const facts = differingFacts(read.identity, write.identity)
        if (facts.length > 0) {
          failures.push({
            name: 'different-database',
            credential: 'write',
            message: `${credentialLabel.write} does not reach the same database as ${credentialLabel.read}: the ${facts.join(' and the ')} differ`,
          })
        }
      }
    }
  }
  return {
    ok: failures.length === 0,
    failures,
    schemaVersion,
    postgresVersions,
    checkedAt: new Date().toISOString(),
  }
}
