import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, loadConfig } from '../../src/server/config'
import type { CatalogCoverage } from '../../src/server/dbos/indexRecipes'
import { containsLimitMs, maxSortCap, searchModes } from '../../src/server/dbos/listOrder'
import { InvalidRangeError, parseRange, resolveRange } from '../../src/server/dbos/range'
import { maxPageSize } from '../../src/server/dbos/read'
import { pageSize } from '../../src/server/workflows/endpoints'
import { noCatalog, parseListRequest, planBounds } from '../../src/server/workflows/plan'

const root = join(import.meta.dirname, '..', '..')
const day = 86_400_000
const now = 1_800_000_000_000

export const e2eSpec = 'tests/e2e/unreachable-requests.supported.spec.ts'

export type Unreachable = {
  id: string
  what: string
  why: string
  e2e: string | null
  noRoute: string | null
  check: () => void
}

function expect(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message)
  }
}

function refusedWith(work: () => unknown): Error | null {
  try {
    work()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  return null
}

function listParams(extra: [string, string][], span: number): URLSearchParams {
  return new URLSearchParams([
    ['range', 'custom'],
    ['from', String(now - span)],
    ['to', String(now)],
    ...extra,
  ])
}

const baseEnvironment = {
  PHAROS_STORE_URL: 'postgres://a:b@127.0.0.1:1/c',
  PHAROS_AUTH_MODE: 'insecure-no-auth',
  PHAROS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
}

export const unreachable: readonly Unreachable[] = [
  {
    id: 'contains-search-beyond-1h',
    what: 'a contains search (match=contains) over a range longer than 1 hour without a trigram index on the name, or with a text that yields no trigram, in the list, the facets or a bulk action',
    why: 'the plan they share refuses it with a bad request before any search runs',
    e2e: 'a contains search over more than 1 hour is refused with 400',
    noRoute: null,
    check: () => {
      expect(searchModes.includes('contains'), 'the contains search mode is gone')
      const indexed = { ...noCatalog, trigram: true }
      const planOf = (text: string, span: number, catalog: CatalogCoverage) => {
        const parsed = parseListRequest(
          listParams(
            [
              ['search', text],
              ['match', 'contains'],
            ],
            span,
          ),
          now,
          10_000,
        )
        return planBounds(parsed.range, parsed.filters, parsed.search, catalog, 50_000)
      }
      for (const span of [containsLimitMs + 1, day, 7 * day, 365 * day]) {
        for (const [text, catalog] of [
          ['zzz', noCatalog],
          ['f_00', indexed],
        ] as const) {
          const refusal = refusedWith(() => planOf(text, span, catalog))
          expect(
            refusal instanceof InvalidRangeError &&
              /limited to the last 1 hour/.test(refusal.message),
            `a contains search for ${text} over ${span} ms was not refused with the 1 hour message`,
          )
        }
        planOf('zzz', span, indexed)
      }
      planOf('zzz', containsLimitMs, noCatalog)
    },
  },
  {
    id: 'sort-beyond-the-cap',
    what: 'a sorted list that reads past the sort cap, or a sort cap above the documented maximum',
    why: 'the list parser refuses an offset at or above the cap, and the configuration refuses a cap above 100,000',
    e2e: 'a sorted list at an offset at or past the cap is refused',
    noRoute: null,
    check: () => {
      for (const offset of ['10000', '10001', '100000']) {
        const refusal = refusedWith(() =>
          parseListRequest(
            new URLSearchParams([
              ['sort', 'name'],
              ['after', offset],
            ]),
            now,
            10_000,
          ),
        )
        expect(
          refusal instanceof InvalidRangeError &&
            /below the sort cap of 10000/.test(refusal.message),
          `a sorted list at offset ${offset} was not refused with the cap message`,
        )
      }
      const configured = refusedWith(() =>
        loadConfig({ ...baseEnvironment, PHAROS_SORT_CAP: String(maxSortCap + 1) }),
      )
      expect(
        configured instanceof ConfigError && /PHAROS_SORT_CAP/.test(configured.message),
        'the configuration did not refuse a sort cap above the maximum by naming PHAROS_SORT_CAP',
      )
      loadConfig({ ...baseEnvironment, PHAROS_SORT_CAP: String(maxSortCap) })
    },
  },
  {
    id: 'list-page-above-200-rows',
    what: 'a list page of more than 200 rows',
    why: 'the endpoint always asks for its fixed page size, and the read refuses any limit above the maximum page size',
    e2e: null,
    noRoute: 'no request parameter sets the page size',
    check: () => {
      expect(
        pageSize <= maxPageSize,
        `the list endpoint pages ${pageSize} rows, above ${maxPageSize}`,
      )
    },
  },
  {
    id: 'list-without-a-time-range',
    what: 'a workflow list over every row with no time range (the all-time range)',
    why: 'the range parser accepts only the presets and a custom range, so no request value resolves to the all-time range',
    e2e: 'a request for every workflow with no time range is refused',
    noRoute: null,
    check: () => {
      for (const value of ['all', 'all-time', 'forever', 'none', '', '0', 'custom ']) {
        const refusal = refusedWith(() => parseRange({ range: value }))
        expect(
          refusal instanceof InvalidRangeError && /range must be one of/.test(refusal.message),
          `the range ${JSON.stringify(value)} was not refused`,
        )
      }
      expect(
        refusedWith(() => parseRange({ range: 'custom' })) instanceof InvalidRangeError,
        'a custom range without its ends was accepted',
      )
      expect(
        refusedWith(() => parseRange({ range: '24h', from: '1' })) instanceof InvalidRangeError,
        'a preset with a custom end was accepted',
      )
    },
  },
  {
    id: 'step-aggregate-across-workflows',
    what: 'a count or aggregate over the steps of every workflow in a range',
    why: 'every statement that reads the steps table is restricted to named workflows, so no aggregate over the whole steps table exists to be reached',
    e2e: null,
    noRoute: 'no route reads the steps table without a workflow id',
    check: () => {
      const text = readFileSync(join(root, 'src', 'server', 'dbos', 'statements.ts'), 'utf8')
      const parts = text.split('dbos.operation_outputs')
      expect(parts.length > 1, 'no statement reads the steps table any more')
      for (const part of parts.slice(1)) {
        expect(
          /^\s*(o\s+)?WHERE\s+(o\.)?workflow_uuid\s*(=|IN|ANY)/.test(part.slice(0, 60)),
          `a statement reads the steps table without naming workflows: ${part.slice(0, 60)}`,
        )
      }
    },
  },
  {
    id: 'detail-queries-for-every-workflow',
    what: 'a query that reads the input or output tables of every workflow at once',
    why: 'each statement that reads them is a left join from one workflow row selected by its id',
    e2e: null,
    noRoute: 'every detail route takes one workflow id',
    check: () => {
      const text = readFileSync(join(root, 'src', 'server', 'dbos', 'statements.ts'), 'utf8')
      for (const table of ['workflow_input', 'workflow_output']) {
        const references = text.split(`dbos.${table}`).slice(1)
        expect(references.length > 0, `no statement reads ${table} any more`)
        for (const part of references) {
          expect(
            /^ (\w+) ON \1\.workflow_uuid = w\.workflow_uuid/.test(part) &&
              /WHERE w\.workflow_uuid = \$1/.test(part.slice(0, 260)),
            `a statement reads ${table} other than by a join from one workflow: ${part.slice(0, 80)}`,
          )
        }
      }
    },
  },
]
