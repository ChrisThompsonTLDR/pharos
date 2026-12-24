import { roles } from './config.ts'

export function createRolesSql(passwords: {
  readOnly: string
  write: string
  store: string
}): string {
  return `
CREATE ROLE ${roles.readOnly} LOGIN PASSWORD '${passwords.readOnly}' NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER ROLE ${roles.readOnly} SET default_transaction_read_only = on;
ALTER ROLE ${roles.readOnly} SET statement_timeout = '30s';
CREATE ROLE ${roles.write} LOGIN PASSWORD '${passwords.write}' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE ${roles.store} LOGIN PASSWORD '${passwords.store}' NOSUPERUSER NOCREATEDB NOCREATEROLE;
`
}

const readTables = [
  'application_versions',
  'dbos_migrations',
  'notifications',
  'operation_outputs',
  'queues',
  'streams',
  'workflow_events',
  'workflow_events_history',
  'workflow_input',
  'workflow_output',
  'workflow_schedules',
  'workflow_status',
]

const writeTables: [string, string][] = [
  ['application_versions', 'SELECT, UPDATE'],
  ['notifications', 'SELECT, INSERT, DELETE'],
  ['operation_outputs', 'SELECT, INSERT, DELETE'],
  ['queues', 'SELECT, INSERT, UPDATE, DELETE'],
  ['streams', 'SELECT, INSERT, DELETE'],
  ['workflow_events', 'SELECT, INSERT, DELETE'],
  ['workflow_events_history', 'SELECT, INSERT, DELETE'],
  ['workflow_input', 'SELECT, INSERT, DELETE'],
  ['workflow_output', 'SELECT, DELETE'],
  ['workflow_schedules', 'SELECT, INSERT, UPDATE, DELETE'],
  ['workflow_status', 'SELECT, INSERT, UPDATE, DELETE'],
]

/**
 * The measured grants of the Postgres grants research (docs/research/postgres-versions-and-role-grants.md,
 * branch research/postgres-roles), sections 2.4 and 3.3, for the tables that exist at this schema version.
 * Schema versions 125 and up must have every table; below that (108) the tables that do not exist yet are skipped.
 */
export function grantsSql(schemaVersion: number, existingTables: string[]): string {
  const present = new Set(existingTables)
  const required = ['workflow_status', 'operation_outputs', 'queues', 'dbos_migrations']
  if (schemaVersion >= 125) required.push('workflow_input', 'workflow_output', 'workflow_schedules')
  for (const table of required) {
    if (!present.has(table)) throw new Error(`schema ${schemaVersion} has no dbos.${table}`)
  }
  const ro = roles.readOnly
  const rw = roles.write
  const reads = [...readTables, ...(schemaVersion >= 131 ? ['external_objects'] : [])].filter((t) =>
    present.has(t),
  )
  const lines = [
    `GRANT USAGE ON SCHEMA dbos TO ${ro};`,
    `GRANT SELECT ON ${reads.map((t) => `dbos.${t}`).join(', ')} TO ${ro};`,
    `GRANT USAGE ON SCHEMA dbos TO ${rw};`,
    ...writeTables
      .filter(([t]) => present.has(t))
      .map(([t, p]) => `GRANT ${p} ON dbos.${t} TO ${rw};`),
  ]
  return `${lines.join('\n')}\n`
}
