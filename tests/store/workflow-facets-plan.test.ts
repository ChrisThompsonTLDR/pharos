import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { filterFields } from '../../src/server/dbos/filters'
import { allTime } from '../../src/server/dbos/range'
import { closeReadPools } from '../../src/server/dbos/session'
import {
  applicationsQuery,
  cappedCountQuery,
  durationsByNameQuery,
  facetsQuery,
  listWorkflowsQuery,
  overviewCountsQuery,
  type Query,
  queueWaitQuery,
  rateBucketsQuery,
  scanSinceQuery,
} from '../../src/server/dbos/statements'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import type { DbosDatabase } from './dbos'
import { createRealDbosDatabase } from './dbos-schema'

const base = 1_800_000_000_000
const rows = 20_000
const range = { fromMs: base, toMs: base + rows }

type PlanNode = {
  Filter?: string
  'Node Type': string
  'Relation Name'?: string
  'Index Name'?: string
  'Scan Direction'?: string
  Plans?: PlanNode[]
}

function nodesOf(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodesOf)]
}

let db: DbosDatabase
let createdAtIndexes: Set<string>

async function seedAndIndex(version: number) {
  db = await createRealDbosDatabase(version)
  await db.admin(async (client) => {
    await client.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, queue_name, application_version, application_name,
          executor_id, created_at, updated_at, authenticated_user)
       SELECT 'w' || i, CASE WHEN i % 7 = 0 THEN 'ERROR' ELSE 'SUCCESS' END, 'name-' || (i % 40),
              'queue-' || (i % 5), 'v' || (i % 3), 'app-' || (i % 4), 'exec-' || (i % 9),
              $1::bigint + i, $1::bigint + i, 'user-' || (i % 11)
         FROM generate_series(0, $2::int - 1) AS i`,
      [base, rows],
    )
    await client.query('ANALYZE dbos.workflow_status')
    const indexes = await client.query<{ indexname: string }>(
      `SELECT c.relname AS indexname
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'dbos' AND t.relname = 'workflow_status'
          AND i.indpred IS NULL
          AND pg_get_indexdef(i.indexrelid, 1, true) = 'created_at'`,
    )
    createdAtIndexes = new Set(indexes.rows.map((row) => row.indexname))
  })
}

async function scansOf(query: Query): Promise<PlanNode[]> {
  return db.admin(async (client) => {
    const plan = await client.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      `EXPLAIN (FORMAT JSON) ${query.statement.text}`,
      query.values,
    )
    const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan
    if (root === undefined) {
      throw new Error('EXPLAIN returned no plan')
    }
    return nodesOf(root).filter((node) => node['Relation Name'] === 'workflow_status')
  })
}

function isBackwardCreatedAtScan(node: PlanNode): boolean {
  return (
    node['Node Type'] === 'Index Scan' &&
    node['Scan Direction'] === 'Backward' &&
    createdAtIndexes.has(node['Index Name'] ?? '')
  )
}

describe.each([125, 132, supportedSchemaVersions.max])(
  'the statement plans on a real DBOS database at schema %i',
  (version) => {
    beforeAll(async () => {
      await seedAndIndex(version)
    }, 120_000)

    afterAll(async () => {
      await closeReadPools()
      await db?.drop()
    }, 120_000)

    it('has a created_at index to read from', () => {
      expect(createdAtIndexes.size).toBeGreaterThan(0)
    })

    it('reads the newest rows of the range in one backward scan of the created_at index for every facet and filter', async () => {
      const every = filterFields.map((field) => ({ field, shown: 20 }))
      const filters = { status: ['ERROR'], name: ['name-1', null] }
      const scans = await scansOf(facetsQuery(every, range, filters, 10_000, 1_000))
      expect(scans).toHaveLength(1)
      expect(isBackwardCreatedAtScan(scans[0] as PlanNode)).toBe(true)
    })

    it('adds only a primary key lookup for a complete workflow id', async () => {
      const search = { text: 'w5', mode: 'prefix', exactIdRange: range } as const
      const scans = await scansOf(
        facetsQuery([{ field: 'status', shown: 20 }], range, {}, 10_000, 1_000, search),
      )
      expect(scans).toHaveLength(2)
      expect(scans.filter(isBackwardCreatedAtScan)).toHaveLength(1)
      expect(scans.filter((node) => node['Index Name'] === 'workflow_status_pkey')).toHaveLength(1)
    })

    it('reads the newest rows of the range for the applications in one backward scan of the created_at index', async () => {
      const scans = await scansOf(applicationsQuery(range, 500, 10_000, 1_000))
      expect(scans).toHaveLength(1)
      expect(isBackwardCreatedAtScan(scans[0] as PlanNode)).toBe(true)
    })

    it('reads the newest rows of the range first and filters that set, for an unindexed filter in the list and the count', async () => {
      const filters = { user: ['user-1'] }
      for (const query of [
        listWorkflowsQuery(range, null, 51, filters, null, 1_000),
        cappedCountQuery(range, 10_000, filters, null, 1_000),
      ]) {
        const scans = await scansOf(query)
        expect(scans).toHaveLength(1)
        expect(isBackwardCreatedAtScan(scans[0] as PlanNode)).toBe(true)
        expect(scans[0]).not.toHaveProperty('Filter')
      }
    })

    it('reads a bounded prefix search as one primary key lookup and one bounded backward scan', async () => {
      const search = { text: 'w5', mode: 'prefix', exactIdRange: range } as const
      const scans = await scansOf(listWorkflowsQuery(range, null, 51, {}, search, 1_000))
      expect(scans).toHaveLength(2)
      expect(scans.filter(isBackwardCreatedAtScan)).toHaveLength(1)
      expect(scans.filter((node) => node['Index Name'] === 'workflow_status_pkey')).toHaveLength(1)
    })

    it('reads the newest rows of the range once, in one backward scan of the created_at index, for every overview aggregate', async () => {
      for (const query of [
        overviewCountsQuery(range, 51, 1_000),
        rateBucketsQuery(range, 700, 1_000),
        queueWaitQuery(range, 51, 1_000),
        durationsByNameQuery(range, 51, 1_000),
      ]) {
        const scans = await scansOf(query)
        expect(scans).toHaveLength(1)
        expect(isBackwardCreatedAtScan(scans[0] as PlanNode)).toBe(true)
      }
    })

    it('finds where the bound ends in one backward walk of the created_at index, for a range and for all time', async () => {
      for (const bounded of [range, allTime]) {
        const scans = await scansOf(scanSinceQuery(bounded, 1_000))
        expect(scans).toHaveLength(1)
        const [scan] = scans as [PlanNode]
        expect(scan['Node Type']).toMatch(/^Index (Only )?Scan$/)
        expect(scan['Scan Direction']).toBe('Backward')
        expect(createdAtIndexes.has(scan['Index Name'] ?? '')).toBe(true)
      }
    })
  },
)
