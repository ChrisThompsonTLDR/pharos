import { afterAll, describe, expect, it } from 'vitest'
import { readIndexCoverage } from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import { cappedCountQuery } from '../../src/server/dbos/statements'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'

const settings = { statementTimeoutMs: 10_000, poolSize: 2 }
const base = 1_800_000_000_000
const range = { fromMs: base, toMs: base + 1_000_000 }

const created: DbosDatabase[] = []

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

async function seeded(indexes: string[]) {
  const db = await createDbosDatabase(132, { workflowTables: true })
  created.push(db)
  await db.admin(async (client) => {
    await insertWorkflows(
      client,
      Array.from({ length: 200 }, (_, i) => ({
        id: `w${String(i).padStart(4, '0')}`,
        createdAt: base + 10 + i,
        name: i % 2 === 0 ? 'pay-in' : 'checkout',
      })),
    )
    await client.query('DROP INDEX IF EXISTS dbos.idx_workflow_status_created_at')
    for (const statement of indexes) {
      await client.query(statement)
    }
  })
  const reader = await db.makeRole('read')
  return { db, url: reader.url }
}

const nameIndex =
  'CREATE INDEX idx_prefix_name ON dbos.workflow_status (name text_pattern_ops, created_at)'
const idIndex =
  'CREATE INDEX idx_prefix_id ON dbos.workflow_status (workflow_uuid text_pattern_ops)'

type PlanNode = {
  'Node Type': string
  'Index Name'?: string
  Plans?: PlanNode[]
}

function nodesOf(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodesOf)]
}

/**
 * Forces the planner onto index paths that can use the prefix classes: sequential scans, plain index
 * scans and index-only scans are off, so only bitmap scans remain. This shows an index CAN serve the
 * statement; it says nothing about what the planner prefers on a real table (an OR of a name and an id
 * prefix in one condition was served by both indexes on Postgres 15 to 18 and by the name index only on 19, so the
 * statement runs each prefix as its own arm).
 */
async function planNodes(db: DbosDatabase): Promise<PlanNode[]> {
  const query = cappedCountQuery(range, 1_000, {}, { text: 'pay', mode: 'prefix' })
  return db.admin(async (client) => {
    await client.query('SET enable_seqscan = off')
    await client.query('SET enable_indexscan = off')
    await client.query('SET enable_indexonlyscan = off')
    const plan = await client.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      `EXPLAIN (FORMAT JSON) ${query.statement.text}`,
      query.values,
    )
    const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan
    if (root === undefined) {
      throw new Error('EXPLAIN returned no plan')
    }
    return nodesOf(root)
  })
}

describe('catalog detection of an index that serves a prefix search', () => {
  it('finds none in a table with only the default indexes', async () => {
    const { url } = await seeded([
      'CREATE INDEX idx_default_name ON dbos.workflow_status (name, created_at)',
    ])
    expect((await readIndexCoverage(url, settings)).prefix).toEqual({ name: false, id: false })
  })

  it('finds a text_pattern_ops index on the name and one on the id', async () => {
    const { url } = await seeded([nameIndex])
    expect((await readIndexCoverage(url, settings)).prefix).toEqual({ name: true, id: false })
    const both = await seeded([nameIndex, idIndex])
    expect((await readIndexCoverage(both.url, settings)).prefix).toEqual({ name: true, id: true })
  })

  it('finds an index built with the C collation', async () => {
    const { url } = await seeded([
      'CREATE INDEX idx_c_name ON dbos.workflow_status (name COLLATE "C", created_at)',
      'CREATE INDEX idx_c_id ON dbos.workflow_status (workflow_uuid COLLATE "C")',
    ])
    expect((await readIndexCoverage(url, settings)).prefix).toEqual({ name: true, id: true })
  })

  it('keeps the filter coverage it read before', async () => {
    const { url } = await seeded([
      'CREATE INDEX idx_default_name ON dbos.workflow_status (name, created_at)',
    ])
    expect((await readIndexCoverage(url, settings)).coverage.name).toBe('full')
  })
})

describe('the prefix search statement', () => {
  it('serves each arm from its own prefix index, with no sequential scan, on every Postgres version', async () => {
    const { db } = await seeded([nameIndex, idIndex])
    const nodes = await planNodes(db)
    expect(nodes.map((node) => node['Node Type'])).not.toContain('Seq Scan')
    const arms = nodes
      .filter((node) => node['Node Type'] === 'Bitmap Heap Scan')
      .map((arm) =>
        nodesOf(arm)
          .filter((node) => node['Node Type'] === 'Bitmap Index Scan')
          .map((node) => node['Index Name'])
          .sort(),
      )
      .sort()
    expect(arms).toEqual([['idx_prefix_id'], ['idx_prefix_name']])
  })

  it('has no bitmap index scan to use when only the default indexes exist', async () => {
    const { db } = await seeded([])
    const nodes = await planNodes(db)
    expect(
      nodes.filter((node) => node['Node Type'] === 'Bitmap Index Scan').map((n) => n['Index Name']),
    ).toEqual([])
  })
})
