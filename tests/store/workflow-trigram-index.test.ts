import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { InvalidRangeError } from '../../src/server/dbos/range'
import { readIndexCoverage, readWorkflowList } from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import { cappedCountQuery, listWorkflowsQuery, type Query } from '../../src/server/dbos/statements'
import { planBounds } from '../../src/server/workflows/plan'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'

const settings = { statementTimeoutMs: 10_000, poolSize: 2 }
const base = 1_800_000_000_000
const rows = 20_000
const week = { fromMs: base, toMs: base + 7 * 86_400_000 }
const search = { text: 'needle', mode: 'contains' } as const

const created: DbosDatabase[] = []

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

/** The extension goes into a schema the read-only role has no privilege on, so these tests also prove that role needs none. */
async function seeded(indexes: string[]) {
  const db = await createDbosDatabase(132, { workflowTables: true })
  created.push(db)
  await db.admin(async (client) => {
    await insertWorkflows(client, [
      { id: 'needle-1', createdAt: base + 1_000, name: 'find-the-Needle-here' },
      { id: 'needle-2', createdAt: base + 6 * 86_400_000, name: 'needles' },
    ])
    await client.query(
      `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at)
       SELECT 'w' || i, 'SUCCESS', 'name-' || (i % 40), $1::bigint + i * 1000, $1::bigint + i * 1000
         FROM generate_series(1, $2::int) AS i`,
      [base, rows],
    )
    await client.query('CREATE SCHEMA ext')
    await client.query('CREATE EXTENSION pg_trgm SCHEMA ext')
    for (const statement of indexes) {
      await client.query(statement)
    }
    await client.query('ANALYZE dbos.workflow_status')
  })
  const reader = await db.makeRole('read')
  return { db, url: reader.url }
}

type PlanNode = { 'Node Type': string; 'Index Name'?: string; Plans?: PlanNode[] }

function indexesOf(node: PlanNode): string[] {
  return [
    ...(node['Index Name'] === undefined ? [] : [node['Index Name']]),
    ...(node.Plans ?? []).flatMap(indexesOf),
  ]
}

async function plannedIndexes(url: string, query: Query): Promise<string[]> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const plan = await client.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      `EXPLAIN (FORMAT JSON) ${query.statement.text}`,
      query.values,
    )
    const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan
    if (root === undefined) {
      throw new Error('EXPLAIN returned no plan')
    }
    return indexesOf(root)
  } finally {
    await client.end()
  }
}

const trigram = 'CREATE INDEX t_trigram ON dbos.workflow_status USING gin (name ext.gin_trgm_ops)'

describe('contains-search over seven days, as the read-only role', () => {
  it('is refused without the trigram index', async () => {
    const { url } = await seeded(['CREATE INDEX t_name ON dbos.workflow_status (name, created_at)'])
    const catalog = await readIndexCoverage(url, settings)
    expect(catalog.trigram).toBe(false)
    expect(() => planBounds(week, {}, search, catalog, 50)).toThrow(InvalidRangeError)
  })

  it('is accepted with it, reads through it and finds every match', async () => {
    const { url } = await seeded([trigram])
    const catalog = await readIndexCoverage(url, settings)
    expect(catalog.trigram).toBe(true)
    const { window, scan } = planBounds(week, {}, search, catalog, 50)
    expect(scan).toBeNull()
    for (const query of [
      listWorkflowsQuery(window.range, null, 51, {}, window.scope),
      cappedCountQuery(week, 10_000, {}, window.scope),
    ]) {
      expect(await plannedIndexes(url, query)).toContain('t_trigram')
    }
    const page = await readWorkflowList(
      url,
      { range: window.range, after: null, limit: 50, totalRange: week, search: window.scope, scan },
      settings,
    )
    expect(page.workflows.map((workflow) => workflow.id)).toEqual(['needle-2', 'needle-1'])
    expect(page.total).toEqual({ count: 2, capped: false })
  })
})

describe('catalog detection of the trigram index', () => {
  it.each([
    ['a whole index', trigram, true],
    ['an index on the names that are set', `${trigram} WHERE name IS NOT NULL`, true],
    ['an index on some statuses only', `${trigram} WHERE status = 'ERROR'`, false],
    [
      'a GiST index',
      'CREATE INDEX t_gist ON dbos.workflow_status USING gist (name ext.gist_trgm_ops)',
      false,
    ],
    [
      'an index on an expression',
      'CREATE INDEX t_lower ON dbos.workflow_status USING gin (lower(name) ext.gin_trgm_ops)',
      false,
    ],
    [
      'an index on another column',
      'CREATE INDEX t_queue ON dbos.workflow_status USING gin (queue_name ext.gin_trgm_ops)',
      false,
    ],
    [
      'an index with another GIN operator class',
      "CREATE INDEX t_words ON dbos.workflow_status USING gin (to_tsvector('simple', name))",
      false,
    ],
  ])('reads %s', async (_label, statement, found) => {
    const { url } = await seeded([statement])
    expect((await readIndexCoverage(url, settings)).trigram).toBe(found)
  })

  it('does not take an index marked not valid', async () => {
    const { db, url } = await seeded([trigram])
    await db.admin((client) =>
      client.query(
        "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'dbos.t_trigram'::regclass",
      ),
    )
    expect((await readIndexCoverage(url, settings)).trigram).toBe(false)
  })
})
