import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { firstActionSchema } from '../src/server/actions/availability'
import { bulkBatchSize } from '../src/server/actions/bulk'
import {
  confirmationsPerPerson,
  confirmationTtlMs,
  listedLimit,
  retainedConfirmations,
} from '../src/server/actions/bulkRuns'
import { maxBatchDeadlineMs, verifyChunk } from '../src/server/actions/client'
import { maxPortableChars } from '../src/server/actions/portable'
import {
  maxQueueNameLength,
  maxStoredQueueNameLength,
  reservedQueuePrefix,
} from '../src/server/actions/queueParameters'
import {
  backfillCap,
  backfillMaxDays,
  type ScheduleActionName,
  scheduleActionLabel,
  scheduleActionNames,
  scheduleActionRole,
} from '../src/server/actions/scheduleRules'
import { minPasswordLength } from '../src/server/auth/password'
import { classify } from '../src/server/auth/policy'
import { authModes } from '../src/server/config'
import {
  applicationScanCap,
  defaultFacetWorkMemMb,
  defaultScanRows,
  facetExpandedLimit,
  facetTopLimit,
  unindexedFields,
} from '../src/server/dbos/filters'
import { mergeGrants, readGrantsFor, writeGrants } from '../src/server/dbos/grants'
import {
  type CatalogIndex,
  detectableFields,
  indexRecipes,
  recognizeIndexCoverage,
  recognizeTrigramIndex,
} from '../src/server/dbos/indexRecipes'
import { maxLoadedPayloadBytes } from '../src/server/dbos/limits'
import {
  containsLimitMs,
  maxSortCap,
  minTrigramRun,
  stepsSortCap,
} from '../src/server/dbos/listOrder'
import {
  countCap,
  executorScanCap,
  executorWindowMs,
  queueWaitingCap,
} from '../src/server/dbos/read'
import {
  applicationSampleSize,
  communicationPageBudgetBytes,
  communicationPageSize,
  inlinePayloadLimitBytes,
  queueCap,
  queueDepthScanCap,
  relatedPageSize,
  scheduleCap,
  stepPageSize,
} from '../src/server/dbos/statements'
import { supportedPostgresMajors, supportedSchemaVersions } from '../src/server/dbos/window'
import { pageSize } from '../src/server/workflows/endpoints'
import {
  loadResearchGrants,
  parseResearchGrants,
  readTablesFor,
} from '../tests/e2e/research/grants.ts'

const root = join(import.meta.dirname, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

const readme = read('README.md')
const operations = read('docs/operations.md')
const roles = read('docs/database-roles.md')
const recipes = read('docs/index-recipes.md')
const proxy = read('docs/reverse-proxy.md')
const compose = read('compose.example.yaml')
const proxyCompose = read('compose.proxy.example.yaml')
const nginx = read('docs/nginx.example.conf')
const dockerfile = read('Dockerfile')
const configSource = read('src/server/config.ts')

const format = (value: number) => value.toLocaleString('en-US')

function sqlBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1] as string)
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

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`)
  expect(start, `README section ${heading}`).toBeGreaterThanOrEqual(0)
  const rest = markdown.slice(start + 1)
  const next = rest.indexOf('\n## ', 1)
  return next === -1 ? rest : rest.slice(0, next)
}

function settingNames(source: string): string[] {
  return [
    ...new Set(
      [...source.matchAll(/PHAROS_[A-Z0-9]+(?:_[A-Z0-9]+)*/g)].map((match) =>
        match[0].replace(/_FILE$/, ''),
      ),
    ),
  ].sort()
}

describe('the documented settings are the settings in src/server/config.ts', () => {
  const configuration = section(readme, 'Configuration')
  const inCode = settingNames(configSource)

  it('finds the settings in the source', () => {
    expect(inCode).toContain('PHAROS_STORE_URL')
    expect(inCode).toContain('PHAROS_SORT_CAP')
    expect(inCode).toContain('PHAROS_OIDC_CLIENT_SECRET')
  })

  it.each(inCode)('documents %s in the README configuration table', (name) => {
    expect(configuration).toContain(`\`${name}\``)
  })

  it('documents no setting the code does not read', () => {
    expect(settingNames(configuration).filter((name) => !inCode.includes(name))).toEqual([])
  })

  it('states the default the code has for every integer setting', () => {
    const settings = [
      ...configSource.matchAll(/env: '(PHAROS_[A-Z_]+)',\s*default: ([0-9_]+)/g),
    ].map((match) => ({
      env: match[1] as string,
      value: Number((match[2] as string).replaceAll('_', '')),
    }))
    expect(settings.length).toBeGreaterThanOrEqual(10)
    for (const { env, value } of settings) {
      const row = configuration.split('\n').find((line) => line.includes(`\`${env}\``))
      expect(row, `a table row for ${env}`).toBeDefined()
      const cells = (row as string).split('|')
      const defaults = (cells[2] as string).split('/').map((part) => part.replace(/\s/g, ''))
      const names = [...new Set((row as string).match(/PHAROS_POLL_[A-Z]+_SECONDS/g) ?? [])]
      const position = defaults.length === 1 ? 0 : names.indexOf(env)
      expect(position, `${env} has a place in its combined row`).toBeGreaterThanOrEqual(0)
      expect(defaults[position], `the default of ${env}`).toBe(String(value))
    }
  })

  it('names every secret setting with its _FILE form in the operations guide', () => {
    for (const name of [
      'PHAROS_STORE_URL',
      'PHAROS_ENCRYPTION_KEY',
      'PHAROS_ADMIN_PASSWORD',
      'PHAROS_OIDC_CLIENT_SECRET',
    ]) {
      expect(configSource).toContain(`'${name}'`)
      expect(operations).toContain(`\`${name}\``)
    }
  })
})

describe('the documented versions and limits are the ones in the code', () => {
  it('states the schema and Postgres windows of src/server/dbos/window.ts', () => {
    expect(operations).toContain(
      `${supportedSchemaVersions.min} to ${supportedSchemaVersions.max} for reads`,
    )
    expect(operations).toContain(
      `| ${supportedPostgresMajors.min} to ${supportedPostgresMajors.max} |`,
    )
    expect(readme).toContain(`${supportedSchemaVersions.min} to ${supportedSchemaVersions.max}`)
  })

  it('states Node 26 for the image the Dockerfile builds', () => {
    expect(dockerfile).toMatch(/^FROM node:26-slim@sha256:[0-9a-f]{64} AS build$/m)
    expect(dockerfile).toMatch(/^FROM node:26-slim@sha256:[0-9a-f]{64}$/m)
    expect(operations).toContain('`node:26-slim`')
  })

  it('states the numeric limits of the read and action modules', () => {
    expect(operations).toContain(`Exact up to ${format(countCap)}, then \`${format(countCap)}+\``)
    expect(operations).toContain(format(defaultScanRows))
    expect(operations).toContain(format(applicationScanCap))
    expect(operations).toContain(format(executorScanCap))
    expect(operations).toContain(`(${format(inlinePayloadLimitBytes)} bytes)`)
    expect(operations).toContain(`over ${maxLoadedPayloadBytes / 1_048_576} MiB`)
    expect(operations).toContain(format(maxSortCap))
    expect(operations).toContain(format(maxPortableChars))
    expect(operations).toMatch(new RegExp(`\\| Rows in one list page \\| ${pageSize} `))
  })
})

const actionCalls = [
  'cancelWorkflow',
  'resumeWorkflow',
  'forkWorkflow',
  'rewindWorkflow',
  'deleteWorkflow',
  'enqueuePortable',
  'send',
  'registerQueue',
  'deleteQueue',
  'createSchedule',
  'pauseSchedule',
  'resumeSchedule',
  'updateSchedule',
  'deleteSchedule',
  'triggerSchedule',
  'backfillSchedule',
]

describe('the documented grants are the measured grants', () => {
  const blocks = sqlBlocks(roles)
  const research = readFileSync(join(root, 'tests/e2e/research/postgres-roles-grants.sql'), 'utf8')

  it('has the read-only block, the write block and the connect block', () => {
    expect(blocks).toHaveLength(3)
  })

  it('is, statement for statement, the research SQL', () => {
    expect(statements(`${blocks[0]}\n${blocks[1]}`)).toEqual(statements(research))
  })

  it('gives the tables and privileges that src/server/dbos/grants.ts checks', () => {
    const documented = parseResearchGrants(`${blocks[0]}\n${blocks[1]}`)
    expect(documented).toEqual(loadResearchGrants())
    for (const version of [125, 130, 131, 132, supportedSchemaVersions.max]) {
      expect(readGrantsFor(version).map((grant) => grant.table)).toEqual(
        readTablesFor(documented, version),
      )
    }
    expect(writeGrants.map((grant) => [grant.table, [...grant.privileges]])).toEqual(
      documented.write,
    )
    expect(mergeGrants(writeGrants)).toHaveLength(11)
    expect(documented.readTables).toHaveLength(12)
  })

  it('grants no TRUNCATE and no function privilege to either role', () => {
    const sql = `${blocks[0]}\n${blocks[1]}`
    expect(sql).not.toMatch(/TRUNCATE|EXECUTE|ALL PRIVILEGES/i)
  })

  it('documents the connect grant with a database placeholder', () => {
    expect(statements(blocks[2] as string)).toEqual([
      'GRANT CONNECT ON DATABASE <database> TO pharos_ro, pharos_rw',
    ])
  })

  it('lists, per documented action, the tables the research measured', () => {
    for (const call of actionCalls) {
      expect(roles).toContain(`\`${call}\``)
    }
    const clientSource = read('src/server/actions/client.ts')
    for (const call of actionCalls) {
      expect(clientSource, `the action module calls client.${call}`).toContain(`client.${call}(`)
    }
  })
})

describe('the documented index recipes match what index detection recognizes', () => {
  const recipeStatements = statements(sqlBlocks(recipes)[0] as string)
  const parsed = recipeStatements.map((statement) => {
    const match =
      /^CREATE INDEX CONCURRENTLY (\w+) ON dbos\.workflow_status \((\w+), created_at DESC\)(?: WHERE (\w+) IS NOT NULL)?$/.exec(
        statement,
      )
    expect(match, statement).not.toBeNull()
    return { column: match?.[2] as string, predicateColumn: match?.[3] }
  })

  it('documents six recipes: name, executor, application version, status, queue, user', () => {
    expect(parsed.map((recipe) => recipe.column)).toEqual([
      'name',
      'executor_id',
      'application_version',
      'status',
      'queue_name',
      'authenticated_user',
    ])
    expect(parsed.filter((recipe) => recipe.predicateColumn !== undefined)).toEqual([
      { column: 'queue_name', predicateColumn: 'queue_name' },
      { column: 'authenticated_user', predicateColumn: 'authenticated_user' },
    ])
  })

  it('documents the same four recognized columns as indexRecipes, and no other', () => {
    const recognized = parsed
      .map((recipe) => recipe.column)
      .filter((column) => indexRecipes.some((recipe) => recipe.column === column))
    expect(recognized.sort()).toEqual(indexRecipes.map((recipe) => recipe.column).sort())
    expect(detectableFields).toHaveLength(4)
    expect(recipes).toContain('**name, executor, application version and user**')
  })

  it('lifts the limit for each documented recipe the code recognizes and for no other', () => {
    for (const recipe of parsed) {
      const index: CatalogIndex = {
        key_columns: [recipe.column, 'created_at'],
        key_defaults: [true, true],
        key_prefix: [false, false],
        key_trigram: [false, false],
        predicate: recipe.predicateColumn === undefined ? null : `(${recipe.column} IS NOT NULL)`,
        access_method: 'btree',
        valid: true,
        ready: true,
        live: true,
      }
      const coverage = recognizeIndexCoverage([index])
      const found = Object.values(coverage).filter((value) => value !== 'none')
      const known = indexRecipes.find((candidate) => candidate.column === recipe.column)
      if (known === undefined) {
        expect(found, `${recipe.column} is documented as not recognized`).toEqual([])
      } else {
        expect(coverage[known.field]).toBe(
          recipe.predicateColumn === undefined ? 'full' : 'set-values',
        )
        expect(found).toHaveLength(1)
      }
    }
  })

  it('documents the trigram index as the seventh recipe, in the form the code recognizes', () => {
    const blocks = sqlBlocks(recipes)
    expect(blocks).toHaveLength(4)
    expect(statements(blocks[2] as string)).toEqual(['CREATE EXTENSION IF NOT EXISTS pg_trgm'])
    const [statement, ...others] = statements(blocks[3] as string)
    expect(others).toEqual([])
    const match =
      /^CREATE INDEX CONCURRENTLY \w+ ON dbos\.workflow_status USING (\w+) \((\w+) (\w+)\)$/.exec(
        statement as string,
      )
    expect(match?.[3]).toBe('gin_trgm_ops')
    expect(
      recognizeTrigramIndex([
        {
          key_columns: [match?.[2] as string],
          key_defaults: [false],
          key_prefix: [false],
          key_trigram: [true],
          predicate: null,
          access_method: match?.[1] as string,
          valid: true,
          ready: true,
          live: true,
        },
      ]),
    ).toBe(true)
  })

  it('states the text a contains-search needs where it states the limit', () => {
    const rule = `at least ${minTrigramRun} letters (a to z) or digits in a row`
    for (const text of [readme, operations, recipes]) {
      expect(text).toContain(rule)
    }
    expect(recipes).toContain('10 million rows were not measured')
  })

  it('states the measured write cost of each recipe and of all six', () => {
    expect(recipes).not.toMatch(/write cost[^.]*was not measured/)
    const [, cost = ''] = recipes.split("### What they cost your application's writes")
    const wal = (label: string) => {
      const found = new RegExp(`^\\| ${label} \\| ([0-9,]+) bytes \\| (?:([0-9]+)%)?`, 'm').exec(
        cost,
      )
      expect(found, label).not.toBeNull()
      return { bytes: Number(found?.[1]?.replace(',', '')), added: Number(found?.[2] ?? 0) }
    }
    const base = wal("The SDK's only").bytes
    for (const recipe of [
      'user',
      'queue',
      'name',
      'status',
      'application version',
      'executor',
      'all six',
    ]) {
      const { bytes, added } = wal(`With ${recipe}`)
      expect(added, recipe).toBe(Math.round((bytes / base - 1) * 100))
    }
  })

  it('states the measured sizes, their total and the build times', () => {
    const rows = recipes
      .split('\n')
      .filter((line) => /^\| (name|executor|application version|status|queue|user) \|/.test(line))
    expect(rows).toHaveLength(6)
    const sizes = rows.map((row) => Number(/\| ([0-9,]+) MB \|/.exec(row)?.[1]?.replace(',', '')))
    expect(sizes.every(Number.isFinite)).toBe(true)
    const total = Number(/add ([0-9,]+) MB to the/.exec(recipes)?.[1]?.replace(',', ''))
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(total)
    for (const row of rows) {
      expect(row).toMatch(/\| [0-9.]+ s \|/)
    }
  })
})

describe('the documented limits are the constants in the code', () => {
  it('bounds a filter on the unindexed columns and a prefix search to 50,000 rows, and contains-search to 1 hour', () => {
    expect(defaultScanRows).toBe(50_000)
    expect(defaultFacetWorkMemMb).toBe(64)
    expect(readme).toMatch(/`PHAROS_SCAN_ROWS`\s*\|\s*50000\s*\|/)
    expect(readme).toMatch(/`PHAROS_FACET_WORK_MEM_MB`\s*\|\s*64\s*\|/)
    expect(containsLimitMs).toBe(3_600_000)
    expect(stepsSortCap).toBe(1_000)
    expect(operations).toContain('| **Sorting by step count** | Inside the newest 1,000 matching')
    expect([...unindexedFields].sort()).toEqual([
      'application',
      'applicationVersion',
      'executor',
      'name',
      'user',
    ])
    expect(operations).toContain('workflow name, executor, application version or user')
    expect(operations).toContain('A filter on application name is always limited')
    expect(operations).toContain('| **Filter bounded to the newest 50,000 workflows**')
    expect(operations).toContain('| **Prefix search bounded to the newest 50,000 workflows**')
    expect(operations).toContain('| Contains-search inside a name | The last 1 hour |')
  })

  it('states the facet, schedule, executor and page sizes', () => {
    expect(operations).toContain(
      `each facet shows its ${facetTopLimit} largest values (up to ${facetExpandedLimit} with`,
    )
    expect(operations).toContain(`The first ${format(scheduleCap)} by name`)
    expect(executorWindowMs).toBe(3_600_000)
    expect(operations).toContain('created or started in the last hour')
    for (const size of [stepPageSize, relatedPageSize, communicationPageSize]) {
      expect(size).toBe(200)
    }
    expect(operations).toContain('Pages of 200.')
    expect(communicationPageBudgetBytes).toBe(1_048_576)
    expect(operations).toContain('until it reaches 1 MiB')
  })

  it('states the schema floor of actions and the password minimum', () => {
    expect(operations).toContain(
      `${firstActionSchema} to ${supportedSchemaVersions.max} for actions`,
    )
    expect(minPasswordLength).toBe(12)
    expect(operations).toContain('at least 12 characters')
  })

  it('has a row for every sign-in mode', () => {
    for (const mode of authModes) {
      expect(operations).toContain(`| \`${mode}\` |`)
    }
  })
})

describe('the documented queue and schedule behavior is the behavior in the code', () => {
  it('states the queue caps and the queue name rules', () => {
    expect(queueCap).toBe(1000)
    expect(queueDepthScanCap).toBe(100_000)
    expect(queueWaitingCap).toBe(10_000)
    expect(operations).toContain(`The first ${format(queueCap)} queues by name are read`)
    expect(operations).toContain(`first ${format(queueDepthScanCap)} such rows`)
    expect(operations).toContain(`up to ${format(queueWaitingCap)}, then "more than`)
    expect(maxQueueNameLength).toBe(256)
    expect(maxStoredQueueNameLength).toBe(1024)
    expect(reservedQueuePrefix).toBe('_dbos_')
    expect(operations).toContain(`1 to ${maxQueueNameLength} characters`)
    expect(operations).toContain(`never starting with \`${reservedQueuePrefix}\``)
    expect(operations).toContain(
      `up to ${format(maxStoredQueueNameLength)} characters can be deleted`,
    )
    expect(operations).toContain('**Not registered**')
    expect(operations).toContain('**Settings not loaded**')
  })

  it('states the backfill and language-sample limits', () => {
    expect(backfillCap).toBe(1000)
    expect(backfillMaxDays).toBe(366)
    expect(operations).toContain(
      `at most ${format(backfillCap)} runs over at most ${backfillMaxDays} days`,
    )
    expect(applicationSampleSize).toBe(5000)
    expect(operations).toContain(`(the latest ${format(applicationSampleSize)})`)
  })

  it('gives each schedule action the role the code gives it, in the table and in the route policy', () => {
    const rows = operations
      .split('\n')
      .filter((line) => /^\| [A-Z][A-Za-z, ]+ \| (operator|admin) \| /.test(line))
    const byLabel = new Map(scheduleActionNames.map((name) => [scheduleActionLabel(name), name]))
    const documented = new Map<ScheduleActionName, string>()
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim())
      for (const label of (cells[1] as string).split(', ')) {
        const name = byLabel.get(label === 'Create' ? 'Create schedule' : label)
        if (name !== undefined) {
          documented.set(name, cells[2] as string)
        }
      }
    }
    expect([...documented.keys()].sort()).toEqual([...scheduleActionNames].sort())
    for (const name of scheduleActionNames) {
      expect(documented.get(name), name).toBe(scheduleActionRole(name))
      expect(classify('POST', `/api/schedule-actions/${name}`), name).toEqual({
        role: scheduleActionRole(name),
      })
    }
  })

  it('gives the queue and workflow actions the roles the roles table says', () => {
    for (const action of ['cancel', 'resume', 'fork', 'rewind', 'enqueue', 'send']) {
      expect(classify('POST', `/api/workflow-actions/${action}`)).toEqual({ role: 'operator' })
    }
    expect(classify('POST', '/api/workflow-actions/delete')).toEqual({ role: 'admin' })
    expect(classify('POST', '/api/queues/orders/enqueue')).toEqual({ role: 'operator' })
    for (const action of ['register', 'delete']) {
      expect(classify('POST', `/api/queue-actions/${action}`)).toEqual({ role: 'admin' })
    }
    expect(classify('GET', '/api/queue-actions/delete-scope')).toEqual({ role: 'admin' })
    expect(classify('GET', '/api/queues')).toEqual({ role: 'viewer' })
    expect(operations).toContain('register and delete queues, delete, edit and create schedules')
    expect(operations).toContain('pause, resume, trigger and backfill schedules')
  })
})

describe('the documented bulk action behavior is the behavior in the code', () => {
  const bulk = operations.slice(
    operations.indexOf('## Bulk actions'),
    operations.indexOf('## Limits that keep your database safe'),
  )

  it('gives each bulk route the role the roles table says', () => {
    for (const action of ['cancel', 'resume']) {
      for (const step of ['scope', 'start']) {
        expect(classify('POST', `/api/bulk-actions/${action}/${step}`)).toEqual({
          role: 'operator',
        })
      }
    }
    for (const step of ['scope', 'start']) {
      expect(classify('POST', `/api/bulk-actions/delete/${step}`)).toEqual({ role: 'admin' })
    }
    expect(operations).toContain('bulk cancel and bulk resume')
    expect(operations).toContain('delete workflows (one, or bulk delete)')
    expect(bulk).toContain(
      'Bulk cancel and bulk resume are for operators, bulk delete is for admins',
    )
  })

  it('states the cap, the batch size, the re-read group, the listing limit and the confirmation limits', () => {
    expect(bulkBatchSize).toBe(100)
    expect(verifyChunk).toBe(20)
    expect(listedLimit).toBe(500)
    expect(confirmationsPerPerson).toBe(3)
    expect(confirmationTtlMs).toBe(15 * 60_000)
    expect(maxBatchDeadlineMs).toBe(10 * 60_000)
    expect(bulk).toContain('`PHAROS_BULK_CAP` (10,000 by default)')
    expect(bulk).toContain(`${bulkBatchSize} workflows per batch`)
    expect(bulk).toContain(`each group of ${verifyChunk} workflows`)
    expect(bulk).toContain(`the first ${listedLimit} of each list`)
    expect(bulk).toContain('kept for 15 minutes, at most 3 per person')
    expect(bulk).toContain('at most 10 minutes')
    expect(operations).toContain(
      '| Workflows in one bulk action | `PHAROS_BULK_CAP` (10,000 by default)',
    )
    expect(configSource).toContain(
      "bulkCap: { env: 'PHAROS_BULK_CAP', default: 10_000, max: maxBulkCap }",
    )
  })

  it('states the same numbers in the README bulk section', () => {
    const section = readme.slice(
      readme.indexOf('- **Bulk actions**'),
      readme.indexOf('- **Cross-site requests.**'),
    )
    expect(retainedConfirmations).toBe(20)
    expect(section).toContain(
      `at most ${confirmationsPerPerson} per person, ${retainedConfirmations} in all`,
    )
    expect(section).toContain(
      `The first ${listedLimit} of each list`.toLowerCase().replace('the first', 'the first'),
    )
    expect(section).toContain(`batches of ${bulkBatchSize} ids`)
    expect(section).toContain(`each group of ${verifyChunk} ids`)
    expect(section).toContain(`writes ${format(10_000 + 2)} rows`)
    expect(section).toContain('at most 10 minutes')
    expect(section).toContain('`PHAROS_BULK_CAP` (10,000 by default)')
    expect(section).toContain('uses a fake client')
    expect(section).toContain('up to one batch (100 workflows)')
  })

  it('names the audit entries a run writes', () => {
    for (const name of ['bulk-cancel', 'bulk-resume', 'bulk-delete', 'bulk-<action>-finished']) {
      expect(bulk).toContain(`\`${name}\``)
    }
  })
})

describe('the example files are what the documentation says', () => {
  const quickStart =
    /<!-- quick-start:begin -->\n```sh\n([\s\S]*?)```\n<!-- quick-start:end -->/.exec(readme)?.[1]

  it('has a quick start block in the README that refuses to overwrite an earlier .env', () => {
    expect(quickStart).toBeDefined()
    expect(quickStart).toContain('set -C')
    expect(quickStart).toContain('> .env')
    expect(quickStart).toContain(
      'docker compose -f compose.example.yaml up -d --wait --wait-timeout 300',
    )
    expect(readme).toContain('down --volumes && rm .env')
  })

  it('passes the four secrets from the environment, writes each in the quick start, and mounts no host path', () => {
    const variables = [...compose.matchAll(/environment: (PHAROS_SECRET_[A-Z_]+)/g)].map(
      (match) => match[1] as string,
    )
    expect(variables.sort()).toEqual([
      'PHAROS_SECRET_ADMIN_PASSWORD',
      'PHAROS_SECRET_DB_PASSWORD',
      'PHAROS_SECRET_ENCRYPTION_KEY',
      'PHAROS_SECRET_STORE_URL',
    ])
    for (const name of variables) {
      expect(quickStart, name).toContain(`echo "${name}=`)
      expect(operations, name).toContain(`\`${name}\``)
    }
    expect(compose).not.toMatch(/^\s+file:/m)
    expect(compose).not.toMatch(/\.\/|type: bind/)
    expect(proxyCompose).not.toMatch(/^\s+file:/m)
    expect(proxyCompose).not.toMatch(/\.\/|type: bind/)
  })

  it('passes every app secret as a _FILE file and names only settings the app reads', () => {
    const names = [...compose.matchAll(/^\s+(PHAROS_[A-Z_]+):/gm)].map(
      (match) => match[1] as string,
    )
    expect(names.sort()).toEqual([
      'PHAROS_ADMIN_PASSWORD_FILE',
      'PHAROS_ADMIN_USERNAME',
      'PHAROS_AUTH_MODE',
      'PHAROS_ENCRYPTION_KEY_FILE',
      'PHAROS_STORE_URL_FILE',
    ])
    const inCode = settingNames(configSource)
    for (const name of names) {
      expect(inCode).toContain(name.replace(/_FILE$/, ''))
    }
    expect(compose).toContain('PHAROS_AUTH_MODE: local')
  })

  it('publishes the port the image listens on and documents the compose variables', () => {
    expect(dockerfile).toContain('ENV PORT=3000')
    expect(compose).toContain('127.0.0.1:3000}:3000')
    for (const name of ['PHAROS_IMAGE', 'PHAROS_PUBLISH', 'PHAROS_PROXY_PUBLISH']) {
      expect(operations).toContain(`\`${name}\``)
    }
  })

  it('limits the memory of every service to the same size for memory and swap', () => {
    for (const text of [compose, proxyCompose]) {
      const services = text.slice(
        text.indexOf('services:'),
        text.indexOf('\nsecrets:') > 0 ? text.indexOf('\nsecrets:') : text.indexOf('\nconfigs:'),
      )
      const count = (services.match(/^ {4}image:|^ {4}build:/gm) ?? []).length
      const limits = [...services.matchAll(/mem_limit: (\w+)\n\s+memswap_limit: (\w+)/g)]
      expect(limits.length, 'a memory limit per service').toBe(text === compose ? 2 : 1)
      expect(count).toBeGreaterThan(0)
      for (const limit of limits) {
        expect(limit[1]).toBe(limit[2])
      }
    }
  })

  it('runs a Postgres inside the supported window, mounts its volume where that major wants it and uses the pin of the image check', () => {
    const image = /image: (postgres:(\d+)\.\d+-alpine@sha256:[0-9a-f]{64})/.exec(compose)
    expect(image).not.toBeNull()
    const major = Number(image?.[2])
    expect(major).toBeGreaterThanOrEqual(supportedPostgresMajors.min)
    expect(major).toBeLessThanOrEqual(supportedPostgresMajors.max)
    const volume =
      major >= 18 ? 'store-data:/var/lib/postgresql\n' : 'store-data:/var/lib/postgresql/data\n'
    expect(compose).toContain(volume)
    expect(read('scripts/verify-image.sh')).toContain(`postgres_image="${image?.[1]}"`)
    expect(operations).toContain(`a Postgres ${major} for its own store`)
  })

  it('waits for the store with the TCP address, not the first-start socket', () => {
    expect(compose).toContain('pg_isready -h 127.0.0.1 ')
  })

  it('keeps secrets out of the build context', () => {
    const ignored = read('.dockerignore').split('\n')
    for (const pattern of [
      '.env',
      'secrets',
      '**/secrets',
      '**/.env',
      '**/.env.*',
      '**/*.pem',
      '**/*.key',
      '**/.claude',
    ]) {
      expect(ignored).toContain(pattern)
    }
    expect(read('.gitignore').split('\n')).toContain('.env')
  })

  it('carries the nginx example inline, equal to the standalone file, and restarts the proxy with the app', () => {
    const content = /content: \|\n([\s\S]*)$/.exec(proxyCompose)?.[1]
    expect(content).toBeDefined()
    const inline = (content as string)
      .split('\n')
      .map((line) => line.replace(/^ {6}/, ''))
      .join('\n')
      .replaceAll('$$', '$')
    expect(inline).toBe(nginx)
    expect(proxyCompose).toContain('target: /etc/nginx/conf.d/default.conf')
    expect(proxyCompose).toContain('condition: service_healthy\n        restart: true')
    expect(nginx).toContain('server app:3000;')
    expect(nginx).toContain('proxy_set_header Host $http_host;')
    expect(proxy).toContain('proxy_set_header Host $http_host')
    expect(nginx).not.toMatch(/gzip|proxy_buffering/)
  })
})

describe('the release policy names only commands, files and settings that exist', () => {
  const releases = existsSync(join(root, 'docs/releases.md')) ? read('docs/releases.md') : ''
  const packageScripts = Object.keys(JSON.parse(read('package.json')).scripts)

  it('exists and is linked from the README and the operations guide', () => {
    expect(releases).not.toBe('')
    expect(readme).toContain('(docs/releases.md)')
    expect(operations).toContain('(releases.md)')
  })

  it('names only npm scripts that package.json has', () => {
    const named = [...releases.matchAll(/npm run ([a-z0-9:-]+)/g)].map(
      (match) => match[1] as string,
    )
    expect(named).toContain('check')
    for (const name of named) {
      expect(packageScripts, `npm run ${name}`).toContain(name)
    }
  })

  it('names only repository files that exist', () => {
    const named = [
      ...releases.matchAll(/`((?:scripts|docs|tests|\.github|src|migrations)\/[A-Za-z0-9_./-]+)`/g),
    ].map((match) => match[1] as string)
    expect(named.length).toBeGreaterThan(3)
    for (const path of named) {
      expect(existsSync(join(root, path)), path).toBe(true)
    }
  })

  it('names only settings the code, the compose file or the Dockerfile reads and error codes the code sends', () => {
    const inCode = settingNames(configSource)
    for (const name of settingNames(releases)) {
      const buildArgument = read('Dockerfile').includes(`ARG ${name}\n`)
      expect(inCode.includes(name) || compose.includes(`\${${name}:-`) || buildArgument, name).toBe(
        true,
      )
    }
    expect(releases).toContain('`key_mismatch`')
    expect(read('src/server/connections/endpoints.ts')).toContain("error: 'key_mismatch'")
  })

  it('links only to pages and headings that exist', () => {
    for (const match of releases.matchAll(/\]\(([a-z.-]+\.md)(?:#([a-z0-9-]+))?\)/g)) {
      const target = read(`docs/${match[1]}`)
      expect(target.length, match[1]).toBeGreaterThan(0)
      if (match[2]) {
        const anchors = [...target.matchAll(/^#+ (.+)$/gm)].map((heading) =>
          (heading[1] as string)
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, '')
            .replace(/ /g, '-'),
        )
        expect(anchors, `${match[1]}#${match[2]}`).toContain(match[2])
      }
    }
  })

  it('states what the version number means and what a rollback needs', () => {
    expect(releases).toContain('## What a version number means')
    expect(releases).toContain('no down migration')
    expect(releases).toContain('(operations.md#backups-of-the-apps-own-store)')
    expect(releases).toContain('supported DBOS schema window')
    expect(releases).toContain('Postgres')
    expect(releases).toContain('release notes')
  })

  it('lists the maintainer gates', () => {
    const maintainer = section(releases, 'Cutting a release')
    for (const gate of [
      'npm run check',
      'npm run test:e2e',
      'npm run test:store',
      'docs/security-review.md',
      'scripts/verify-upgrade.sh',
      'scripts/verify-image.sh',
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
    ]) {
      expect(maintainer, gate).toContain(gate)
    }
  })

  it('has an Upgrading section whose steps are the ones the upgrade script runs', () => {
    const upgrading = section(releases, 'Upgrading')
    expect(upgrading).toContain('scripts/verify-upgrade.sh')
    expect(upgrading).toContain('GET /health')
    expect(upgrading).toMatch(/^1\. /m)
    expect(upgrading).toContain('PHAROS_IMAGE')
    const script = read('scripts/verify-upgrade.sh')
    expect(script).toContain('git archive')
    expect(script).toContain('/health')
    expect(script).toContain('PHAROS_IMAGE')
  })
})

describe('the keyboard documentation', () => {
  const accessibility = read('docs/accessibility.md')
  const keyboardSpec = `${read('tests/e2e/keyboard.supported.spec.ts')}${read('tests/e2e/keyboard.ts')}`
  const documentedKeys = [
    ...new Set(
      [...accessibility.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1] as string),
    ),
  ]

  it('is linked from the README', () => {
    expect(readme).toContain('(docs/accessibility.md)')
  })

  it('lists keys', () => {
    expect(documentedKeys).toContain('Tab')
    expect(documentedKeys).toContain('Escape')
  })

  it.each(documentedKeys)('has the spec press %s', (key) => {
    expect(keyboardSpec).toContain(`press('${key}')`)
  })
})
