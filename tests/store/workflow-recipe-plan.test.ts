import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { allTime } from '../../src/server/dbos/range'
import { closeReadPools } from '../../src/server/dbos/session'
import {
  cappedCountQuery,
  filterExtentQuery,
  listWorkflowsQuery,
  type Query,
  sortedWorkflowsQuery,
} from '../../src/server/dbos/statements'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import type { DbosDatabase } from './dbos'
import { createRealDbosDatabase } from './dbos-schema'

const base = 1_800_000_000_000
const rows = 1_000_000
const wholeRange = { fromMs: base - 1, toMs: base + rows + 1 }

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

const recipes = [
  'CREATE INDEX pharos_ws_name_created ON dbos.workflow_status (name, created_at DESC)',
  'CREATE INDEX pharos_ws_executor_created ON dbos.workflow_status (executor_id, created_at DESC)',
  'CREATE INDEX pharos_ws_version_created ON dbos.workflow_status (application_version, created_at DESC)',
  'CREATE INDEX pharos_ws_status_created ON dbos.workflow_status (status, created_at DESC)',
  'CREATE INDEX pharos_ws_user_created ON dbos.workflow_status (authenticated_user, created_at DESC) WHERE authenticated_user IS NOT NULL',
]

async function seed(version: number) {
  db = await createRealDbosDatabase(version)
  await db.admin(async (client) => {
    await client.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, queue_name, application_version, application_name,
          executor_id, created_at, updated_at, authenticated_user)
       SELECT 'w' || i, CASE WHEN i % 7 = 0 THEN 'ERROR' ELSE 'SUCCESS' END,
              CASE WHEN i % 1000 = 0 THEN 'rare-' || (i / 1000) ELSE 'name-' || (i % 40) END,
              'queue-' || (i % 5),
              CASE WHEN i < 25000 THEN 'v-old' ELSE 'v' || (i % 40) END,
              'app-' || (i % 4),
              CASE WHEN i < 25000 THEN 'exec-retired' ELSE 'exec-' || (i % 40) END,
              $1::bigint + (i / 3), $1::bigint + (i / 3),
              CASE WHEN i % 5 = 0 THEN NULL ELSE 'user-' || (i % 11) END
         FROM generate_series(0, $2::int - 1) AS i`,
      [base, rows],
    )
    await client.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, queue_name, application_version, application_name,
          executor_id, created_at, updated_at, authenticated_user)
       SELECT 'tie' || lpad(i::text, 3, '0'), 'SUCCESS', 'name-tie', 'queue-0', 'v-tie', 'app-0',
              'exec-tie', $1::bigint + 700, $1::bigint + 700, 'user-tie'
         FROM generate_series(1, 120) AS i`,
      [base],
    )
    for (const recipe of recipes) {
      await client.query(recipe)
    }
    await client.query('ANALYZE dbos.workflow_status')
  })
}

async function plan(query: Query): Promise<PlanNode[]> {
  return db.admin(async (client) => {
    await client.query('BEGIN')
    try {
      if (query.statement.orderedScan) {
        await client.query('SET LOCAL enable_bitmapscan = off')
      }
      const result = await client.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
        `EXPLAIN (FORMAT JSON) ${query.statement.text}`,
        query.values,
      )
      const root = result.rows[0]?.['QUERY PLAN'][0]?.Plan
      if (root === undefined) {
        throw new Error('EXPLAIN returned no plan')
      }
      return nodesOf(root).filter(
        (node) => node['Relation Name'] === 'workflow_status' || node['Index Name'] !== undefined,
      )
    } finally {
      await client.query('ROLLBACK')
    }
  })
}

function readsWithBitmapScan(nodes: PlanNode[]): boolean {
  return nodes.some((node) => node['Node Type'].startsWith('Bitmap'))
}

async function idsOf(query: Query): Promise<string[]> {
  return db.admin(async (client) => {
    const result = await client.query<{ workflow_uuid: string }>(query.statement.text, query.values)
    return result.rows.map((row) => row.workflow_uuid)
  })
}

async function plainIds(
  column: string,
  values: string[],
  withNull: boolean,
  limit: number,
  extra = '',
  extraValues: unknown[] = [],
): Promise<string[]> {
  const condition = withNull
    ? `(${column} = ANY($3::text[]) OR ${column} IS NULL)`
    : `${column} = ANY($3::text[])`
  return db.admin(async (client) => {
    const result = await client.query<{ workflow_uuid: string }>(
      `SELECT workflow_uuid FROM dbos.workflow_status
        WHERE created_at >= $1 AND created_at < $2 AND ${condition}${extra}
        ORDER BY created_at DESC, workflow_uuid DESC LIMIT $${4 + extraValues.length}`,
      [wholeRange.fromMs, wholeRange.toMs, values, ...extraValues, limit],
    )
    return result.rows.map((row) => row.workflow_uuid)
  })
}

function usesRecipe(nodes: PlanNode[], name: string): boolean {
  return nodes.some((node) => node['Index Name'] === name)
}

function walksCreatedAtBackward(nodes: PlanNode[]): boolean {
  return nodes.some(
    (node) =>
      node['Node Type'] === 'Index Scan' &&
      node['Scan Direction'] === 'Backward' &&
      node.Filter !== undefined,
  )
}

describe.each([125, 132, supportedSchemaVersions.max])(
  'the list of a recipe-indexed filter at schema %i',
  (version) => {
    beforeAll(async () => {
      await seed(version)
    }, 180_000)

    afterAll(async () => {
      await closeReadPools()
      await db?.drop()
    }, 120_000)

    it.each([
      ['a missing name', { name: ['no-such-name'] }, 'pharos_ws_name_created'],
      ['a user', { user: ['user-3'] }, 'pharos_ws_user_created'],
      ['a missing user', { user: ['nobody'] }, 'pharos_ws_user_created'],
      ['a rare name and a missing one', { name: ['rare-7', 'nope'] }, 'pharos_ws_name_created'],
      ['an old version', { applicationVersion: ['v-old'] }, 'pharos_ws_version_created'],
      ['a retired executor', { executor: ['exec-retired'] }, 'pharos_ws_executor_created'],
      ['a name with the unset value', { name: ['rare-3', null] }, 'pharos_ws_name_created'],
      [
        'a name with another filter',
        { name: ['rare-5'], status: ['SUCCESS'] },
        'pharos_ws_name_created',
      ],
    ])(
      'reads %s through its recipe index, not by walking the created_at index',
      async (_, filters, index) => {
        const nodes = await plan(listWorkflowsQuery(wholeRange, null, 51, filters))
        expect(usesRecipe(nodes, index)).toBe(true)
        expect(walksCreatedAtBackward(nodes)).toBe(false)
        expect(nodes.some((node) => node['Node Type'] === 'Seq Scan')).toBe(false)
        expect(readsWithBitmapScan(nodes)).toBe(false)
      },
    )

    it('reads a common name newest first in every statement form, never with a bitmap scan', async () => {
      const filters = { name: ['name-3'] }
      const cursor = { createdAt: base + 100_000, workflowId: 'w300000' }
      const sorted = sortedWorkflowsQuery(
        wholeRange,
        { field: 'status', direction: 'asc' },
        10_000,
        0,
        51,
        filters,
      )
      for (const query of [
        listWorkflowsQuery(wholeRange, cursor, 1_000, filters),
        listWorkflowsQuery(wholeRange, null, 1_000, filters),
        sorted,
        cappedCountQuery(wholeRange, 10_000, { ...filters, status: ['ERROR'] }),
      ]) {
        expect(query.statement.orderedScan).toBe(true)
        const nodes = await plan(query)
        expect(usesRecipe(nodes, 'pharos_ws_name_created')).toBe(true)
        expect(readsWithBitmapScan(nodes)).toBe(false)
      }
    })

    it.each([
      ['one name', 'name', ['name-3']],
      ['a rare and a missing name', 'name', ['rare-7', 'nope']],
      ['an old version', 'application_version', ['v-old']],
      ['a retired executor', 'executor_id', ['exec-retired']],
      ['a missing user', 'authenticated_user', ['nobody']],
    ])('finds the first and last row of %s from its recipe index', async (_, column, values) => {
      const field = (
        {
          name: 'name',
          application_version: 'applicationVersion',
          executor_id: 'executor',
          authenticated_user: 'user',
        } as const
      )[column as 'name' | 'application_version' | 'executor_id' | 'authenticated_user']
      const recipeIndex = {
        name: 'pharos_ws_name_created',
        application_version: 'pharos_ws_version_created',
        executor_id: 'pharos_ws_executor_created',
        authenticated_user: 'pharos_ws_user_created',
      }[column as 'name' | 'application_version' | 'executor_id' | 'authenticated_user']
      const query = filterExtentQuery(wholeRange, field, values)
      const nodes = await plan(query)
      expect(
        nodes.filter((node) => node['Index Name'] === recipeIndex).length,
      ).toBeGreaterThanOrEqual(2)
      expect(nodes.some((node) => node['Index Name'] === 'workflow_status_created_at_index')).toBe(
        false,
      )
      expect(nodes.some((node) => node['Node Type'] === 'Seq Scan')).toBe(false)
      expect(readsWithBitmapScan(nodes)).toBe(false)
      const found = await db.admin(async (client) => {
        const result = await client.query<{ lo: string | null; hi: string | null }>(
          query.statement.text,
          query.values,
        )
        return result.rows[0]
      })
      const expected = await db.admin(async (client) => {
        const result = await client.query<{ lo: string | null; hi: string | null }>(
          `SELECT min(created_at)::bigint AS lo, max(created_at)::bigint AS hi
           FROM dbos.workflow_status
          WHERE created_at >= $1 AND created_at < $2 AND ${column} = ANY($3::text[])`,
          [wholeRange.fromMs, wholeRange.toMs, values],
        )
        return result.rows[0]
      })
      expect(found?.lo ?? null).toBe(expected?.lo ?? null)
      expect(found?.hi ?? null).toBe(expected?.hi ?? null)
    })

    it('counts exactly through the per-value scans and reports a count above the cap', async () => {
      const filters = { name: ['name-3', 'name-9'], status: ['ERROR'] }
      const counted = await db.admin(async (client) => {
        const query = cappedCountQuery(wholeRange, 100_000, filters)
        const result = await client.query<{ total: number }>(query.statement.text, query.values)
        return result.rows[0]?.total
      })
      const expected = await db.admin(async (client) => {
        const result = await client.query<{ total: number }>(
          `SELECT count(*)::int AS total FROM dbos.workflow_status
          WHERE created_at >= $1 AND created_at < $2 AND name = ANY($3::text[])
            AND status = ANY($4::text[])`,
          [wholeRange.fromMs, wholeRange.toMs, ['name-3', 'name-9'], ['ERROR']],
        )
        return result.rows[0]?.total
      })
      expect(counted).toBe(expected)
      const capped = await db.admin(async (client) => {
        const query = cappedCountQuery(wholeRange, 10, { name: ['name-3', 'name-9'] })
        const result = await client.query<{ total: number }>(query.statement.text, query.values)
        return result.rows[0]?.total
      })
      expect(capped).toBe(11)
    })

    it('lists an all-time range with an indexed filter', async () => {
      const query = listWorkflowsQuery(allTime, null, 51, { name: ['name-3'] })
      expect(await idsOf(query)).toEqual(await plainIds('name', ['name-3'], false, 51))
      expect(usesRecipe(await plan(query), 'pharos_ws_name_created')).toBe(true)
    })

    it('pages through rows that share one created_at with no gap and no repeat', async () => {
      const filters = { name: ['name-tie'] }
      const seen: string[] = []
      let after: { createdAt: number; workflowId: string } | null = null
      for (let page = 0; page < 30; page += 1) {
        const ids = await idsOf(listWorkflowsQuery(wholeRange, after, 7, filters))
        seen.push(...ids)
        const last = ids.at(-1)
        if (ids.length < 7 || last === undefined) {
          break
        }
        after = { createdAt: base + 700, workflowId: last }
      }
      expect(seen).toEqual(await plainIds('name', ['name-tie'], false, 1000))
      expect(new Set(seen).size).toBe(120)
    })

    it('keeps the plan when paging after a cursor and when sorted', async () => {
      const cursor = { createdAt: base + 5_000, workflowId: 'w15000' }
      const paged = await plan(
        listWorkflowsQuery(wholeRange, cursor, 51, { name: ['no-such-name'] }),
      )
      expect(usesRecipe(paged, 'pharos_ws_name_created')).toBe(true)
      const sorted = await plan(
        sortedWorkflowsQuery(wholeRange, { field: 'name', direction: 'asc' }, 1_000, 0, 51, {
          name: ['no-such-name'],
        }),
      )
      expect(usesRecipe(sorted, 'pharos_ws_name_created')).toBe(true)
      expect(walksCreatedAtBackward(sorted)).toBe(false)
    })

    it.each([
      ['one name', { name: ['name-3'] }, 'name', ['name-3'], false],
      [
        'several names',
        { name: ['name-3', 'name-9', 'rare-4'] },
        'name',
        ['name-3', 'name-9', 'rare-4'],
        false,
      ],
      [
        'a name and the unset value',
        { executor: ['exec-2', null] },
        'executor_id',
        ['exec-2'],
        true,
      ],
      ['a missing name', { name: ['no-such-name'] }, 'name', ['no-such-name'], false],
    ])(
      'returns the same rows in the same order as the = ANY form for %s, ties included',
      async (_, filters, column, values, withNull) => {
        const query = listWorkflowsQuery(wholeRange, null, 51, filters)
        expect(query.statement.text).toContain('v.val')
        expect(await idsOf(query)).toEqual(await plainIds(column, values, withNull, 51))
      },
    )

    it('returns the same rows for a combined filter, a time range and a deep page', async () => {
      const filters = { name: ['name-3', 'name-9'], status: ['ERROR'] }
      const shorter = { fromMs: base + 2_000, toMs: base + 8_000 }
      const query = listWorkflowsQuery(shorter, null, 51, filters)
      const plain = await db.admin(async (client) => {
        const result = await client.query<{ workflow_uuid: string }>(
          `SELECT workflow_uuid FROM dbos.workflow_status
          WHERE created_at >= $1 AND created_at < $2 AND status = ANY($3::text[])
            AND name = ANY($4::text[])
          ORDER BY created_at DESC, workflow_uuid DESC LIMIT 51`,
          [shorter.fromMs, shorter.toMs, ['ERROR'], ['name-3', 'name-9']],
        )
        return result.rows.map((row) => row.workflow_uuid)
      })
      expect(await idsOf(query)).toEqual(plain)
      const first = await idsOf(listWorkflowsQuery(wholeRange, null, 51, { name: ['name-3'] }))
      const last = first.at(-1) as string
      const lastRow = await db.admin(async (client) => {
        const result = await client.query<{ created_at: string }>(
          'SELECT created_at FROM dbos.workflow_status WHERE workflow_uuid = $1',
          [last],
        )
        return Number(result.rows[0]?.created_at)
      })
      const after = { createdAt: lastRow, workflowId: last }
      const second = await idsOf(listWorkflowsQuery(wholeRange, after, 51, { name: ['name-3'] }))
      const expected = await db.admin(async (client) => {
        const result = await client.query<{ workflow_uuid: string }>(
          `SELECT workflow_uuid FROM dbos.workflow_status
          WHERE created_at >= $1 AND created_at < $2 AND name = ANY($3::text[])
            AND (created_at, workflow_uuid) < ($4::bigint, $5::text)
          ORDER BY created_at DESC, workflow_uuid DESC LIMIT 51`,
          [wholeRange.fromMs, wholeRange.toMs, ['name-3'], lastRow, last],
        )
        return result.rows.map((row) => row.workflow_uuid)
      })
      expect(second).toEqual(expected)
      expect(new Set([...first, ...second]).size).toBe(first.length + second.length)
    })
  },
)
