import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type ResearchGrants = {
  readTables: string[]
  externalObjectsSince131: boolean
  write: [string, string[]][]
}

export function readTablesFor(grants: ResearchGrants, version: number): string[] {
  return version >= 131 && grants.externalObjectsSince131
    ? [...grants.readTables, 'external_objects']
    : grants.readTables
}

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter((statement) => statement !== '')
}

export function parseResearchGrants(sql: string): ResearchGrants {
  const readTables: string[] = []
  let externalObjects = false
  const write: [string, string[]][] = []
  for (const statement of statements(sql)) {
    const match = /^GRANT (.+) ON (.+) TO (dbosui_ro|dbosui_rw)$/.exec(statement)
    if (match === null) {
      continue
    }
    if ((match[2] as string).startsWith('SCHEMA ')) {
      continue
    }
    const privileges = (match[1] as string).split(',').map((p) => p.trim())
    const tables = (match[2] as string).split(',').map((t) => t.trim().replace(/^dbos\./, ''))
    if (match[3] === 'dbosui_ro') {
      if (privileges.join() !== 'SELECT') {
        throw new Error(`the research gives the read-only role ${privileges.join()}, not SELECT`)
      }
      for (const table of tables) {
        if (table === 'external_objects') {
          externalObjects = true
        } else {
          readTables.push(table)
        }
      }
    } else {
      for (const table of tables) {
        write.push([table, privileges])
      }
    }
  }
  if (readTables.length === 0 || write.length === 0) {
    throw new Error('the research grants file holds no grants')
  }
  return { readTables, externalObjectsSince131: externalObjects, write }
}

export function loadResearchGrants(): ResearchGrants {
  return parseResearchGrants(
    readFileSync(join(import.meta.dirname, 'postgres-roles-grants.sql'), 'utf8'),
  )
}
