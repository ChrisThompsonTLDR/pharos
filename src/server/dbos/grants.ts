export type Privilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'

export type TableGrant = { table: string; privileges: readonly Privilege[] }

export const externalObjectsSince = 131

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
] as const

export const writeGrants: readonly TableGrant[] = [
  { table: 'application_versions', privileges: ['SELECT', 'UPDATE'] },
  { table: 'notifications', privileges: ['SELECT', 'INSERT', 'DELETE'] },
  { table: 'operation_outputs', privileges: ['SELECT', 'INSERT', 'DELETE'] },
  { table: 'queues', privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
  { table: 'streams', privileges: ['SELECT', 'INSERT', 'DELETE'] },
  { table: 'workflow_events', privileges: ['SELECT', 'INSERT', 'DELETE'] },
  { table: 'workflow_events_history', privileges: ['SELECT', 'INSERT', 'DELETE'] },
  { table: 'workflow_input', privileges: ['SELECT', 'INSERT', 'DELETE'] },
  { table: 'workflow_output', privileges: ['SELECT', 'DELETE'] },
  { table: 'workflow_schedules', privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
  { table: 'workflow_status', privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
]

export function readGrantsFor(schemaVersion: number): TableGrant[] {
  const tables: string[] = [...readTables]
  if (schemaVersion >= externalObjectsSince) {
    tables.push('external_objects')
  }
  return tables.map((table) => ({ table, privileges: ['SELECT'] }))
}

export function mergeGrants(...sets: readonly (readonly TableGrant[])[]): TableGrant[] {
  const merged = new Map<string, Set<Privilege>>()
  for (const set of sets) {
    for (const grant of set) {
      const privileges = merged.get(grant.table) ?? new Set<Privilege>()
      for (const privilege of grant.privileges) {
        privileges.add(privilege)
      }
      merged.set(grant.table, privileges)
    }
  }
  return [...merged].map(([table, privileges]) => ({ table, privileges: [...privileges] }))
}
