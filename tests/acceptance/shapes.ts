import { createHash } from 'node:crypto'
import { loadConfig } from '../../src/server/config'
import type { WorkflowFilters } from '../../src/server/dbos/filters'
import { type filterFields, maxFilterValues, railFields } from '../../src/server/dbos/filters'
import type { CatalogCoverage } from '../../src/server/dbos/indexRecipes'
import type { WorkflowSearch } from '../../src/server/dbos/listOrder'
import { maxSortCap, sortCapFor, sortDirections, sortFields } from '../../src/server/dbos/listOrder'
import { parseRange, rangePresets, resolveRange, type TimeRange } from '../../src/server/dbos/range'
import {
  type BulkMatches,
  countWorkflows,
  executorWindowMs,
  listSchedules,
  listWorkflows,
  type ReadSettings,
  readApplications,
  readBulkMatches,
  readBulkTargets,
  readCancelScope,
  readCommunicationPage,
  readCommunicationValue,
  readDeleteScope,
  readEnqueueContext,
  readExecutors,
  readExistingWorkflows,
  readFacets,
  readForkContext,
  readIndexCoverage,
  readPayloadBody,
  readQueues,
  readQueueWaiting,
  readRelatedWorkflows,
  readRestartContext,
  readScanProbe,
  readScheduleActionContext,
  readStreamValues,
  readUnreadableFields,
  readWorkflowCommunication,
  readWorkflowDetail,
  readWorkflowLineage,
  readWorkflowList,
  readWorkflowPayloads,
  readWorkflowSteps,
} from '../../src/server/dbos/read'
import { indexCoverage } from '../../src/server/indexes/coverage'
import { panelDefaultRange, panelReaders, panels } from '../../src/server/overview/endpoints'
import { overviewConcurrency, overviewLimiter } from '../../src/server/overview/limiter'
import { pageSize } from '../../src/server/workflows/endpoints'
import {
  needsCatalog,
  noCatalog,
  parseFacetsRequest,
  parseListRequest,
  planBounds,
} from '../../src/server/workflows/plan'
import type { Facts } from './facts'
import type { Phase } from './verdict'

export const appConfig = loadConfig({
  PHAROS_STORE_URL: 'postgres://acceptance:unused@127.0.0.1:1/unused',
  PHAROS_AUTH_MODE: 'insecure-no-auth',
  PHAROS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
})

export type Ctx = {
  url: string
  settings: ReadSettings
  facts: Facts
  dry?: boolean
  windows?: TimeRange[]
  phase?: Phase
}

export type Area =
  | 'list'
  | 'facets'
  | 'screen'
  | 'overview'
  | 'detail'
  | 'steps'
  | 'payloads'
  | 'related'
  | 'communication'
  | 'scope'
  | 'queues'
  | 'schedules'
  | 'executors'
  | 'indexes'
  | 'bulk'

export type Shape = {
  id: string
  area: Area
  covers: readonly string[]
  dims: Readonly<Record<string, string>>
  phases: readonly Phase[]
  run: (ctx: Ctx, k: number) => Promise<unknown>
  diagnose?: (ctx: Ctx) => Promise<string[]>
}

const minute = 60_000
const hour = 3_600_000
const day = 86_400_000
const bothPhases: readonly Phase[] = ['sdk', 'recipes']
const sdkOnly: readonly Phase[] = ['sdk']
const recipesOnly: readonly Phase[] = ['recipes']

type RangeSpec =
  | { key: '1h' | '24h' | '7d'; preset: true }
  | { key: string; preset: false; agoFrom: number | 'all'; agoTo: number }

const presetSpecs: RangeSpec[] = rangePresets.map((key) => ({ key, preset: true }))
const customSpecs: RangeSpec[] = [
  { key: 'c-15m', preset: false, agoFrom: 15 * minute, agoTo: 0 },
  { key: 'c-6h', preset: false, agoFrom: 6 * hour, agoTo: 0 },
  { key: 'c-2d', preset: false, agoFrom: 2 * day, agoTo: 0 },
  { key: 'c-30d', preset: false, agoFrom: 30 * day, agoTo: 0 },
  { key: 'c-365d', preset: false, agoFrom: 'all', agoTo: 0 },
  { key: 'c-old-1h', preset: false, agoFrom: 100 * day + hour, agoTo: 100 * day },
  { key: 'c-old-7d', preset: false, agoFrom: 207 * day, agoTo: 200 * day },
]

const spec = (key: string): RangeSpec => {
  const found = [...presetSpecs, ...customSpecs].find((candidate) => candidate.key === key)
  if (found === undefined) {
    throw new Error(`no range named ${key}`)
  }
  return found
}

function jitter(id: string, k: number): number {
  return createHash('sha1').update(`${id}:${k}`).digest().readUInt32BE(0) % (5 * minute)
}

function observe(ctx: Ctx, range: TimeRange): void {
  ctx.windows?.push(range)
}

function anchorOf(params: URLSearchParams, ctx: Ctx): number {
  const pinned = params.get('asOf')
  return pinned === null ? ctx.facts.nowMs : Number(pinned)
}

function rangeEntries(range: RangeSpec, ctx: Ctx, id: string, k: number): [string, string][] {
  const now = ctx.facts.nowMs
  const shift = jitter(id, k)
  if (range.preset) {
    return [
      ['range', range.key],
      ['asOf', String(now - shift)],
    ]
  }
  const from = range.agoFrom === 'all' ? ctx.facts.oldestMs - 1 : now - range.agoFrom - shift
  return [
    ['range', 'custom'],
    ['from', String(from)],
    ['to', String(now - range.agoTo - shift)],
  ]
}

function directRange(rangeKey: string, ctx: Ctx): TimeRange {
  const now = ctx.facts.nowMs
  return resolveRange(
    rangeKey === '24h'
      ? { kind: 'preset', preset: '24h' }
      : rangeKey === '7d'
        ? { kind: 'preset', preset: '7d' }
        : { kind: 'custom', fromMs: ctx.facts.oldestMs - 1, toMs: now },
    now,
  )
}

function at<T>(values: readonly T[], k: number): T {
  return values[k % values.length] as T
}

type Entries = [string, string][]

type ListResult = Awaited<ReturnType<typeof readWorkflowList>>

const recipeCatalog: CatalogCoverage = {
  coverage: { name: 'full', applicationVersion: 'full', executor: 'full', user: 'set-values' },
  prefix: { name: true, id: true },
  trigram: true,
}

type PlanSeen = { parsed: ReturnType<typeof parseListRequest>; plan: ReturnType<typeof planBounds> }

async function catalogFor(
  ctx: Ctx,
  filters: WorkflowFilters,
  search: WorkflowSearch | null,
): Promise<CatalogCoverage> {
  if (ctx.dry === true) {
    return ctx.phase === 'recipes' ? recipeCatalog : noCatalog
  }
  return needsCatalog(filters, search)
    ? await indexCoverage.get(ctx.url, ctx.settings, appConfig.indexRecheckSeconds * 1000)
    : noCatalog
}

async function execList(
  ctx: Ctx,
  entries: Entries,
  options: { sortCap?: number; assert?: (seen: PlanSeen) => void } = {},
): Promise<ListResult | null> {
  const params = new URLSearchParams(entries)
  const sortCap = options.sortCap ?? appConfig.sortCap
  const parsed = parseListRequest(params, ctx.facts.nowMs, sortCap)
  observe(ctx, parsed.range)
  const catalog = await catalogFor(ctx, parsed.filters, parsed.search)
  const plan = planBounds(parsed.range, parsed.filters, parsed.search, catalog, appConfig.scanRows)
  options.assert?.({ parsed, plan })
  if (ctx.dry === true) {
    return null
  }
  const { window, scan } = plan
  const page = await readWorkflowList(
    ctx.url,
    {
      range: window.range,
      after: parsed.after,
      limit: pageSize,
      totalRange: parsed.wantsTotal ? window.range : null,
      scan,
      filters: parsed.filters,
      search: window.scope,
      order:
        parsed.sort === null
          ? null
          : {
              sort: parsed.sort,
              cap: sortCapFor(parsed.sort.field, sortCap),
              offset: parsed.offset,
            },
    },
    ctx.settings,
  )
  if (scan !== null && parsed.after === null && parsed.offset === 0) {
    await readScanProbe(ctx.url, window.range, scan, ctx.settings)
  }
  return page
}

async function execFacets(ctx: Ctx, entries: Entries): Promise<void> {
  const params = new URLSearchParams(entries)
  const now = anchorOf(params, ctx)
  const parsed = parseFacetsRequest(params)
  const fullRange = resolveRange(parsed.requested, now)
  observe(ctx, fullRange)
  const catalog = await catalogFor(ctx, parsed.filters, parsed.search)
  const { window } = planBounds(
    fullRange,
    parsed.filters,
    parsed.search,
    catalog,
    appConfig.scanRows,
  )
  if (ctx.dry === true) {
    return
  }
  const digest = ctx.url
  const limit = overviewConcurrency(appConfig.poolSize)
  await Promise.all([
    overviewLimiter.run(digest, limit, () =>
      readFacets(
        ctx.url,
        {
          fields: railFields,
          range: window.range,
          filters: parsed.filters,
          expanded: parsed.expand,
          search: window.scope,
        },
        ctx.settings,
      ),
    ),
    overviewLimiter.run(digest, limit, () =>
      readApplications(ctx.url, { range: fullRange }, ctx.settings),
    ),
  ])
}

async function execPanel(ctx: Ctx, panel: (typeof panels)[number], entries: Entries) {
  const params = new URLSearchParams(entries)
  const requested = parseRange({
    range: params.get('range') ?? panelDefaultRange[panel],
    from: params.get('from') ?? undefined,
    to: params.get('to') ?? undefined,
  })
  const range = resolveRange(requested, anchorOf(params, ctx))
  observe(ctx, range)
  if (ctx.dry === true) {
    return
  }
  await panelReaders[panel](ctx.url, range, appConfig.scanRows, ctx.settings)
}

function messageId(k: number): string {
  const hex = createHash('md5').update(`fxcomm${k}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const shapes: Shape[] = []

function add(shape: Shape): void {
  if (shapes.some((existing) => existing.id === shape.id)) {
    throw new Error(`two shapes are named ${shape.id}`)
  }
  shapes.push(shape)
}

const listCovers = ['readWorkflowList', 'readScanProbe'] as const
const facetCovers = ['readFacets', 'readApplications'] as const
const readsOnly = (...names: string[]) => names

const everyRange = [...presetSpecs, ...customSpecs].map((range) => range.key)
const filterRanges = ['1h', '24h', '7d', 'c-30d', 'c-365d', 'c-old-1h']
const facetRanges = ['1h', '24h', '7d', 'c-30d', 'c-365d', 'c-old-1h']
const sortRanges = ['1h', '24h', '7d', 'c-365d']
const searchRanges = ['1h', '24h', '7d', 'c-365d', 'c-old-7d']

type FilterCase = {
  label: string
  field: (typeof filterFields)[number]
  entries: (f: Facts, k: number) => Entries
}

const filterCases: FilterCase[] = [
  { label: 'status-error', field: 'status', entries: () => [['status', 'ERROR']] },
  { label: 'status-success', field: 'status', entries: () => [['status', 'SUCCESS']] },
  { label: 'status-pending', field: 'status', entries: () => [['status', 'PENDING']] },
  { label: 'status-enqueued', field: 'status', entries: () => [['status', 'ENQUEUED']] },
  {
    label: 'status-two',
    field: 'status',
    entries: () => [
      ['status', 'ERROR'],
      ['status', 'CANCELLED'],
    ],
  },
  { label: 'queue-common', field: 'queue', entries: (f, k) => [['queue', at(f.commonQueues, k)]] },
  { label: 'queue-rare', field: 'queue', entries: (f, k) => [['queue', at(f.rareQueues, k)]] },
  { label: 'queue-unset', field: 'queue', entries: () => [['unset', 'queue']] },
  { label: 'name-common', field: 'name', entries: (f, k) => [['name', at(f.commonNames, k)]] },
  { label: 'name-mid', field: 'name', entries: (f, k) => [['name', at(f.midNames, k)]] },
  { label: 'name-rare', field: 'name', entries: (f, k) => [['name', at(f.rareNames, k)]] },
  { label: 'name-missing', field: 'name', entries: (f) => [['name', f.missingName]] },
  {
    label: 'name-five',
    field: 'name',
    entries: (f) => f.commonNames.map((name): [string, string] => ['name', name]),
  },
  {
    label: 'name-hundred',
    field: 'name',
    entries: (f) =>
      Array.from({ length: maxFilterValues }, (_, index): [string, string] => [
        'name',
        index < f.commonNames.length
          ? (f.commonNames[index] as string)
          : `${f.missingName}_${index}`,
      ]),
  },
  {
    label: 'version-current',
    field: 'applicationVersion',
    entries: (f, k) => [['version', at(f.currentVersions, k)]],
  },
  {
    label: 'version-old',
    field: 'applicationVersion',
    entries: (f, k) => [['version', at(f.oldVersions, k)]],
  },
  { label: 'version-unset', field: 'applicationVersion', entries: () => [['unset', 'version']] },
  {
    label: 'version-two',
    field: 'applicationVersion',
    entries: (f) => [
      ['version', f.currentVersions[0] as string],
      ['version', f.oldVersions[0] as string],
    ],
  },
  {
    label: 'executor-current',
    field: 'executor',
    entries: (f, k) => [['executor', at(f.currentExecutors, k)]],
  },
  {
    label: 'executor-retired',
    field: 'executor',
    entries: (f, k) => [['executor', at(f.retiredExecutors, k)]],
  },
  { label: 'executor-unset', field: 'executor', entries: () => [['unset', 'executor']] },
  { label: 'user-one', field: 'user', entries: (f, k) => [['user', at(f.users, k)]] },
  { label: 'user-unset', field: 'user', entries: () => [['unset', 'user']] },
  {
    label: 'application-orders',
    field: 'application',
    entries: (f) => [['application', f.applications[0] as string]],
  },
  {
    label: 'application-notify',
    field: 'application',
    entries: (f) => [['application', f.applications[2] as string]],
  },
]

const comboCases: { label: string; fields: string[]; entries: (f: Facts, k: number) => Entries }[] =
  [
    {
      label: 'status-name-version',
      fields: ['status', 'name', 'applicationVersion'],
      entries: (f, k) => [
        ['status', 'ERROR'],
        ['name', at(f.commonNames, k)],
        ['version', f.currentVersions[0] as string],
      ],
    },
    {
      label: 'user-queue',
      fields: ['user', 'queue'],
      entries: (f, k) => [
        ['user', at(f.users, k)],
        ['queue', f.commonQueues[0] as string],
      ],
    },
    {
      label: 'name-executor-status',
      fields: ['name', 'executor', 'status'],
      entries: (f, k) => [
        ['name', at(f.midNames, k)],
        ['executor', f.currentExecutors[0] as string],
        ['status', 'SUCCESS'],
      ],
    },
    {
      label: 'application-name-rare',
      fields: ['application', 'name'],
      entries: (f, k) => [
        ['application', f.applications[0] as string],
        ['name', at(f.rareNames, k)],
      ],
    },
    {
      label: 'name-and-prefix-search',
      fields: ['name', 'search'],
      entries: (f, k) => [
        ['name', at(f.commonNames, k)],
        ['search', 'wf_0'],
      ],
    },
    {
      label: 'rare-name-and-prefix-search',
      fields: ['name', 'search'],
      entries: (f, k) => [
        ['name', at(f.rareNames, k)],
        ['search', 'rare_'],
      ],
    },
  ]

for (const key of everyRange) {
  const id = `list/default/${key}`
  add({
    id,
    area: 'list',
    covers: listCovers,
    dims: { range: key, kind: 'default' },
    phases: sdkOnly,
    run: (ctx, k) => execList(ctx, [...rangeEntries(spec(key), ctx, id, k), ['total', '1']]),
  })
}

const deepRanges: Record<string, string[]> = {
  '24h': ['deep-10k', 'deep-500k', 'deep-2m'],
  '7d': ['deep-10k', 'deep-500k', 'deep-2m', 'deep-4m'],
  'c-365d': ['deep-10k', 'deep-500k', 'deep-2m', 'deep-4m', 'deep-9m'],
}
for (const [rangeKey, labels] of Object.entries(deepRanges)) {
  for (const label of labels) {
    const id = `list/keyset/${label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, kind: 'keyset', depth: label },
      phases: sdkOnly,
      run: (ctx, k) => {
        const cursor = ctx.facts.cursors.find((candidate) => candidate.label === label)
        if (cursor === undefined) {
          throw new Error(`no cursor named ${label}`)
        }
        return execList(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ['after', `${cursor.createdAt}:${cursor.id}`],
        ])
      },
    })
  }
}

for (const filter of filterCases) {
  for (const rangeKey of filterRanges) {
    const id = `list/filter/${filter.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, filter: filter.field, kind: 'filter', value: filter.label },
      phases: bothPhases,
      run: (ctx, k) =>
        execList(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ...filter.entries(ctx.facts, k),
          ['total', '1'],
        ]),
    })
  }
}

const keysetFilters: { label: string; entries: (f: Facts, k: number) => Entries }[] = [
  { label: 'name-common', entries: (f, k) => [['name', at(f.commonNames, k)]] },
  { label: 'status-error', entries: () => [['status', 'ERROR']] },
  { label: 'user-one', entries: (f, k) => [['user', at(f.users, k)]] },
  { label: 'search-prefix', entries: () => [['search', 'wf_0']] },
]
for (const filter of keysetFilters) {
  for (const rangeKey of ['24h', 'c-365d']) {
    for (const depth of ['deep-10k', 'deep-500k']) {
      const id = `list/keyset-filter/${filter.label}/${depth}/${rangeKey}`
      add({
        id,
        area: 'list',
        covers: listCovers,
        dims: {
          range: rangeKey,
          kind: 'keyset-filter',
          depth,
          ...(filter.label === 'search-prefix' ? { search: 'prefix' } : {}),
        },
        phases: bothPhases,
        run: (ctx, k) => {
          const cursor = ctx.facts.cursors.find((candidate) => candidate.label === depth)
          if (cursor === undefined) {
            throw new Error(`no cursor named ${depth}`)
          }
          return execList(ctx, [
            ...rangeEntries(spec(rangeKey), ctx, id, k),
            ...filter.entries(ctx.facts, k),
            ['after', `${cursor.createdAt}:${cursor.id}`],
          ])
        },
      })
    }
  }
}

for (const combo of comboCases) {
  for (const rangeKey of ['24h', '7d', 'c-365d']) {
    const id = `list/combo/${combo.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, filter: combo.fields.join('+'), kind: 'combo' },
      phases: bothPhases,
      run: (ctx, k) =>
        execList(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ...combo.entries(ctx.facts, k),
          ['total', '1'],
        ]),
    })
  }
}

const caps: { label: string; cap: number }[] = [
  { label: 'cap10k', cap: appConfig.sortCap },
  { label: 'cap100k', cap: maxSortCap },
]
const stepsCaps: { label: string; cap: number }[] = [
  { label: 'cap1k', cap: sortCapFor('steps', appConfig.sortCap) },
]
const capsFor = (field: (typeof sortFields)[number]) => (field === 'steps' ? stepsCaps : caps)
for (const field of sortFields) {
  for (const direction of sortDirections) {
    for (const rangeKey of sortRanges) {
      for (const { label, cap } of capsFor(field)) {
        const id = `list/sort/${field}-${direction}/${rangeKey}/${label}`
        add({
          id,
          area: 'list',
          covers: listCovers,
          dims: { range: rangeKey, sort: `${field}:${direction}`, kind: 'sort', cap: label },
          phases: bothPhases,
          run: (ctx, k) =>
            execList(
              ctx,
              [
                ...rangeEntries(spec(rangeKey), ctx, id, k),
                ['sort', field],
                ['dir', direction],
                ['total', '1'],
              ],
              { sortCap: cap },
            ),
        })
      }
    }
  }
}

for (const field of sortFields) {
  for (const { label, cap } of capsFor(field)) {
    const id = `list/sort-last-page/${field}/24h/${label}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: '24h', sort: `${field}:default`, kind: 'sort-offset', cap: label },
      phases: bothPhases,
      run: (ctx, k) =>
        execList(
          ctx,
          [
            ...rangeEntries(spec('24h'), ctx, id, k),
            ['sort', field],
            ['after', String(sortCapFor(field, cap) - 50)],
          ],
          { sortCap: cap },
        ),
    })
  }
}

const sortFilterCases: { label: string; entries: (f: Facts, k: number) => Entries }[] = [
  { label: 'status-error', entries: () => [['status', 'ERROR']] },
  { label: 'name-common', entries: (f, k) => [['name', at(f.commonNames, k)]] },
]
for (const field of sortFields) {
  for (const filter of sortFilterCases) {
    for (const rangeKey of ['24h', 'c-365d']) {
      const id = `list/sort-filter/${field}/${filter.label}/${rangeKey}`
      add({
        id,
        area: 'list',
        covers: listCovers,
        dims: {
          range: rangeKey,
          sort: `${field}:default`,
          kind: 'sort-filter',
          value: filter.label,
        },
        phases: bothPhases,
        run: (ctx, k) =>
          execList(ctx, [
            ...rangeEntries(spec(rangeKey), ctx, id, k),
            ['sort', field],
            ...filter.entries(ctx.facts, k),
          ]),
      })
    }
  }
}

type SearchCase = {
  label: string
  mode: 'prefix' | 'contains'
  text: (f: Facts, k: number) => string
}
const prefixCases: SearchCase[] = [
  { label: 'name-prefix', mode: 'prefix', text: () => 'wf_0' },
  { label: 'name-prefix-rare', mode: 'prefix', text: () => 'rare_' },
  { label: 'id-prefix', mode: 'prefix', text: (f, k) => at(f.recentIds, k).slice(0, 6) },
  { label: 'id-exact', mode: 'prefix', text: (f, k) => at(f.oldIds, k) },
  { label: 'wildcards-escaped', mode: 'prefix', text: () => '100%_x' },
]
const containsCases: SearchCase[] = [
  { label: 'contains-frequent', mode: 'contains', text: () => 'f_00' },
  { label: 'contains-none', mode: 'contains', text: () => 'zzz' },
]
for (const search of prefixCases) {
  for (const rangeKey of searchRanges) {
    const id = `list/search/${search.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, search: search.mode, kind: 'search', value: search.label },
      phases: bothPhases,
      run: (ctx, k) =>
        execList(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ['search', search.text(ctx.facts, k)],
          ['total', '1'],
        ]),
    })
  }
}
for (const search of containsCases) {
  for (const rangeKey of ['1h', 'c-15m', 'c-old-1h']) {
    const id = `list/search/${search.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, search: search.mode, kind: 'search', value: search.label },
      phases: bothPhases,
      run: (ctx, k) =>
        execList(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ['search', search.text(ctx.facts, k)],
          ['match', 'contains'],
          ['total', '1'],
        ]),
    })
  }
}
type LongContainsCase = { label: string; ranges: readonly string[]; entries: (f: Facts) => Entries }
const longContainsRanges = ['24h', '7d', 'c-365d'] as const
const longContainsCases: LongContainsCase[] = [
  { label: 'common', ranges: longContainsRanges, entries: () => [['search', '000']] },
  { label: 'rare', ranges: longContainsRanges, entries: () => [['search', 'rare_1']] },
  { label: 'none', ranges: longContainsRanges, entries: () => [['search', 'zzz']] },
  {
    label: 'status',
    ranges: ['7d'],
    entries: () => [
      ['search', '000'],
      ['status', 'ERROR'],
    ],
  },
  {
    label: 'user',
    ranges: ['7d'],
    entries: (f) => [
      ['search', 'rare_1'],
      ['user', at(f.users, 0)],
    ],
  },
  {
    label: 'sort',
    ranges: ['7d'],
    entries: () => [
      ['search', '000'],
      ['sort', 'name'],
    ],
  },
]

function servedByTrigram({ parsed, plan }: PlanSeen): void {
  if (plan.window.scope?.trigram !== true || plan.scan !== null) {
    throw new Error(
      `the contains search ${JSON.stringify(parsed.search)} is not served by the trigram index`,
    )
  }
}
for (const search of longContainsCases) {
  for (const rangeKey of search.ranges) {
    const id = `list/contains-indexed/${search.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: {
        range: rangeKey,
        search: 'contains',
        kind: 'contains-indexed',
        value: search.label,
      },
      phases: recipesOnly,
      run: (ctx, k) =>
        execList(
          ctx,
          [
            ...rangeEntries(spec(rangeKey), ctx, id, k),
            ...search.entries(ctx.facts),
            ['match', 'contains'],
            ['total', '1'],
          ],
          { assert: servedByTrigram },
        ),
    })
  }
}
const searchMixes: { label: string; range: string; entries: Entries }[] = [
  {
    label: 'prefix-status',
    range: '24h',
    entries: [
      ['search', 'wf_01'],
      ['status', 'ERROR'],
    ],
  },
  {
    label: 'prefix-status',
    range: '7d',
    entries: [
      ['search', 'wf_01'],
      ['status', 'ERROR'],
    ],
  },
  {
    label: 'prefix-sort',
    range: '24h',
    entries: [
      ['search', 'wf_01'],
      ['sort', 'duration'],
    ],
  },
  {
    label: 'contains-status',
    range: '1h',
    entries: [
      ['search', 'f_00'],
      ['match', 'contains'],
      ['status', 'ERROR'],
    ],
  },
  {
    label: 'contains-sort',
    range: '1h',
    entries: [
      ['search', 'f_00'],
      ['match', 'contains'],
      ['sort', 'name'],
    ],
  },
]
for (const mix of searchMixes) {
  const id = `list/search-mix/${mix.label}/${mix.range}`
  add({
    id,
    area: 'list',
    covers: listCovers,
    dims: {
      range: mix.range,
      search: mix.entries.some(([name, value]) => name === 'match' && value === 'contains')
        ? 'contains'
        : 'prefix',
      kind: 'search-mix',
      value: mix.label,
    },
    phases: bothPhases,
    run: (ctx, k) => execList(ctx, [...rangeEntries(spec(mix.range), ctx, id, k), ...mix.entries]),
  })
}

for (const rangeKey of ['24h', '7d', 'c-365d']) {
  const listId = `read/listWorkflows/${rangeKey}`
  add({
    id: listId,
    area: 'list',
    covers: readsOnly('listWorkflows'),
    dims: { range: rangeKey, kind: 'read-list' },
    phases: sdkOnly,
    run: (ctx) => {
      const range = directRange(rangeKey, ctx)
      observe(ctx, range)
      if (ctx.dry === true) {
        return Promise.resolve()
      }
      return listWorkflows(ctx.url, { range, after: null, limit: pageSize }, ctx.settings)
    },
  })
  const countId = `read/countWorkflows/${rangeKey}`
  add({
    id: countId,
    area: 'list',
    covers: readsOnly('countWorkflows'),
    dims: { range: rangeKey, kind: 'read-count' },
    phases: sdkOnly,
    run: (ctx) => {
      const range = directRange(rangeKey, ctx)
      observe(ctx, range)
      if (ctx.dry === true) {
        return Promise.resolve()
      }
      return countWorkflows(ctx.url, range, ctx.settings, { status: ['ERROR'] })
    },
  })
}

type BoundCase = {
  label: string
  field: string
  entries: (f: Facts, k: number) => Entries
  expect: (seen: PlanSeen, phase: Phase) => void
}

function unchanged(seen: PlanSeen): void {
  const { parsed, plan } = seen
  if (
    plan.window.range.fromMs !== parsed.range.fromMs ||
    plan.window.range.toMs !== parsed.range.toMs
  ) {
    throw new Error(
      'the bound changed the time range; it must bound rows and leave the range alone',
    )
  }
}

function filterBound(field: string, liftedByIndex: boolean) {
  return (seen: PlanSeen, phase: Phase): void => {
    unchanged(seen)
    const lifted = liftedByIndex && phase === 'recipes'
    if (seen.plan.applied.bounded === lifted) {
      throw new Error(
        `the ${field} filter was ${seen.plan.applied.bounded ? 'bounded' : 'not bounded'} in the ${phase} phase, expected the opposite`,
      )
    }
    if (lifted && !seen.plan.applied.liftedBy.includes(field as never)) {
      throw new Error(`the ${field} filter was not lifted by its index recipe`)
    }
    if (!lifted && seen.plan.scan === null) {
      throw new Error(`the ${field} filter carries no row bound`)
    }
  }
}

add({
  id: 'facets/unreadable-fields',
  area: 'facets',
  covers: readsOnly('readUnreadableFields'),
  dims: { kind: 'facets-privileges' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readUnreadableFields(ctx.url, railFields, ctx.settings)
  },
})

const boundCases: BoundCase[] = [
  {
    label: 'name',
    field: 'name',
    entries: (f, k) => [['name', at(f.rareNames, k)]],
    expect: filterBound('name', true),
  },
  {
    label: 'version',
    field: 'applicationVersion',
    entries: (f, k) => [['version', at(f.oldVersions, k)]],
    expect: filterBound('applicationVersion', true),
  },
  {
    label: 'executor',
    field: 'executor',
    entries: (f, k) => [['executor', at(f.retiredExecutors, k)]],
    expect: filterBound('executor', true),
  },
  {
    label: 'user',
    field: 'user',
    entries: (f, k) => [['user', at(f.users, k)]],
    expect: filterBound('user', true),
  },
  {
    label: 'user-unset',
    field: 'user',
    entries: () => [['unset', 'user']],
    expect: filterBound('user', false),
  },
  {
    label: 'application',
    field: 'application',
    entries: (f) => [['application', f.applications[0] as string]],
    expect: filterBound('application', false),
  },
  {
    label: 'prefix-search',
    field: 'search',
    entries: () => [['search', 'rare_']],
    expect: (seen, phase) => {
      unchanged(seen)
      if (seen.plan.window.limited === (phase === 'recipes')) {
        throw new Error(
          `the prefix search was ${seen.plan.window.limited ? 'bounded' : 'not bounded'} in the ${phase} phase, expected the opposite`,
        )
      }
    },
  },
]
for (const bound of boundCases) {
  for (const rangeKey of ['7d', 'c-30d', 'c-365d']) {
    const id = `list/bound/${bound.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, kind: 'bound', value: bound.label },
      phases: bothPhases,
      run: async (ctx, k) => {
        const phase = ctx.phase
        if (phase === undefined) {
          throw new Error(`${id} needs the phase it runs in`)
        }
        return execList(
          ctx,
          [
            ...rangeEntries(spec(rangeKey), ctx, id, k),
            ...bound.entries(ctx.facts, k),
            ['total', '1'],
          ],
          { assert: (seen) => bound.expect(seen, phase) },
        )
      },
    })
  }
}

type IndexedCase = {
  label: string
  entries: (f: Facts, k: number) => Entries
  extra?: (f: Facts) => Entries
  deep?: string
}

const indexedCases: IndexedCase[] = [
  {
    label: 'two-rare-names',
    entries: (f, k) => [
      ['name', at(f.rareNames, k)],
      ['name', at(f.rareNames, k + 1)],
    ],
  },
  { label: 'user-missing', entries: () => [['user', 'user_no_such_user']] },
  {
    label: 'old-version-and-unset',
    entries: (f, k) => [
      ['version', at(f.oldVersions, k)],
      ['unset', 'version'],
    ],
  },
  {
    label: 'sorted-rare-name',
    entries: (f, k) => [
      ['name', at(f.rareNames, k)],
      ['sort', 'duration'],
    ],
  },
  {
    label: 'sorted-missing-user',
    entries: () => [
      ['user', 'user_no_such_user'],
      ['sort', 'name'],
    ],
  },
  { label: 'deep-rare-name', entries: (f, k) => [['name', at(f.rareNames, k)]], deep: 'deep-500k' },
  {
    label: 'deep-two-names',
    entries: (f, k) => [
      ['name', at(f.rareNames, k)],
      ['name', f.missingName],
    ],
    deep: 'deep-10k',
  },
  { label: 'deep-user', entries: (f, k) => [['user', at(f.users, k)]], deep: 'deep-500k' },
]
for (const indexed of indexedCases) {
  for (const rangeKey of ['7d', 'c-30d', 'c-365d']) {
    const id = `list/indexed/${indexed.label}/${rangeKey}`
    add({
      id,
      area: 'list',
      covers: listCovers,
      dims: { range: rangeKey, kind: 'indexed-filter', value: indexed.label },
      phases: recipesOnly,
      run: (ctx, k) => {
        const deep = indexed.deep
        const cursor =
          deep === undefined ? undefined : ctx.facts.cursors.find((c) => c.label === deep)
        if (deep !== undefined && cursor === undefined) {
          throw new Error(`no cursor named ${deep}`)
        }
        return execList(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ...indexed.entries(ctx.facts, k),
          ...(cursor === undefined
            ? []
            : ([['after', `${cursor.createdAt}:${cursor.id}`]] as Entries)),
        ])
      },
    })
  }
}

type BulkCase = {
  label: string
  entries: (f: Facts, k: number) => Entries
  ranges?: readonly string[]
  phases?: readonly Phase[]
}
const bulkCases: BulkCase[] = [
  { label: 'all', entries: () => [] },
  { label: 'status-error', entries: () => [['status', 'ERROR']] },
  { label: 'name-common', entries: (f, k) => [['name', at(f.commonNames, k)]] },
  { label: 'search-prefix', entries: () => [['search', 'wf_0']] },
  {
    label: 'search-contains',
    entries: () => [
      ['search', 'rare_1'],
      ['match', 'contains'],
    ],
    ranges: ['7d', 'c-365d'],
    phases: recipesOnly,
  },
]
for (const bulk of bulkCases) {
  for (const rangeKey of bulk.ranges ?? ['1h', '24h', '7d', 'c-365d']) {
    const id = `bulk/matches/${bulk.label}/${rangeKey}`
    const shape: Shape = {
      id,
      area: 'bulk',
      covers: readsOnly('readBulkMatches'),
      dims: { range: rangeKey, kind: 'bulk-matches', value: bulk.label },
      phases: bulk.phases ?? bothPhases,
      run: async (ctx, k) => {
        const params = new URLSearchParams([
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ...bulk.entries(ctx.facts, k),
        ])
        const parsed = parseListRequest(params, ctx.facts.nowMs, appConfig.sortCap)
        observe(ctx, parsed.range)
        const catalog = await catalogFor(ctx, parsed.filters, parsed.search)
        const { window, scan } = planBounds(
          parsed.range,
          parsed.filters,
          parsed.search,
          catalog,
          appConfig.scanRows,
        )
        if (ctx.dry === true) {
          return
        }
        return readBulkMatches(
          ctx.url,
          {
            range: window.range,
            filters: parsed.filters,
            search: window.scope,
            cap: appConfig.bulkCap,
            scan,
          },
          ctx.settings,
        )
      },
    }
    if (bulk.label === 'name-common' && (rangeKey === '1h' || rangeKey === '24h')) {
      shape.diagnose = async (ctx) => {
        const began = performance.now()
        const matched = (await shape.run(ctx, 0)) as BulkMatches
        const matchMs = performance.now() - began
        const targetsBegan = performance.now()
        await readBulkTargets(
          ctx.url,
          matched.targets.map((target) => target.id),
          ctx.settings,
        )
        const targetsMs = performance.now() - targetsBegan
        return [
          `readBulkMatches ${matchMs.toFixed(1)} ms for ${matched.targets.length} targets; readBulkTargets (the targetsIn statements) on those ids ${targetsMs.toFixed(1)} ms`,
        ]
      }
    }
    add(shape)
  }
}
for (const count of [1_000, 10_000]) {
  add({
    id: `bulk/targets/${count}`,
    area: 'bulk',
    covers: readsOnly('readBulkTargets'),
    dims: { kind: 'bulk-targets', value: String(count) },
    phases: sdkOnly,
    run: async (ctx) => {
      await readBulkTargets(ctx.url, ctx.facts.bulkIds.slice(0, count), ctx.settings)
    },
  })
}

const facetCases: { label: string; field: string; entries: (f: Facts, k: number) => Entries }[] = [
  { label: 'none', field: 'none', entries: () => [] },
  { label: 'status-error', field: 'status', entries: () => [['status', 'ERROR']] },
  { label: 'name-common', field: 'name', entries: (f, k) => [['name', at(f.commonNames, k)]] },
  { label: 'name-rare', field: 'name', entries: (f, k) => [['name', at(f.rareNames, k)]] },
  {
    label: 'version-current',
    field: 'applicationVersion',
    entries: (f, k) => [['version', at(f.currentVersions, k)]],
  },
  {
    label: 'executor-current',
    field: 'executor',
    entries: (f, k) => [['executor', at(f.currentExecutors, k)]],
  },
  { label: 'user-one', field: 'user', entries: (f, k) => [['user', at(f.users, k)]] },
  { label: 'queue-common', field: 'queue', entries: (f, k) => [['queue', at(f.commonQueues, k)]] },
  {
    label: 'application-orders',
    field: 'application',
    entries: (f) => [['application', f.applications[0] as string]],
  },
]
for (const facet of facetCases) {
  for (const rangeKey of facetRanges) {
    const id = `facets/filter/${facet.label}/${rangeKey}`
    add({
      id,
      area: 'facets',
      covers: facetCovers,
      dims: { range: rangeKey, filter: facet.field, kind: 'facets' },
      phases: bothPhases,
      run: (ctx, k) =>
        execFacets(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ...facet.entries(ctx.facts, k),
        ]),
    })
  }
}
for (const field of railFields) {
  for (const rangeKey of ['24h', '7d', 'c-30d', 'c-365d']) {
    const id = `facets/expanded/${field}/${rangeKey}`
    add({
      id,
      area: 'facets',
      covers: facetCovers,
      dims: { range: rangeKey, kind: 'facets-expanded', value: field },
      phases: bothPhases,
      run: (ctx, k) =>
        execFacets(ctx, [...rangeEntries(spec(rangeKey), ctx, id, k), ['expand', field]]),
    })
  }
}
for (const search of [...prefixCases.slice(0, 4), ...containsCases]) {
  const rangeKey = search.mode === 'contains' ? '1h' : '24h'
  const id = `facets/search/${search.label}/${rangeKey}`
  add({
    id,
    area: 'facets',
    covers: facetCovers,
    dims: { range: rangeKey, search: search.mode, kind: 'facets-search' },
    phases: bothPhases,
    run: (ctx, k) =>
      execFacets(ctx, [
        ...rangeEntries(spec(rangeKey), ctx, id, k),
        ['search', search.text(ctx.facts, k)],
        ...(search.mode === 'contains' ? ([['match', 'contains']] as Entries) : []),
      ]),
  })
}

for (const search of longContainsCases.slice(0, 3)) {
  for (const rangeKey of ['24h', '7d']) {
    const id = `facets/contains-indexed/${search.label}/${rangeKey}`
    add({
      id,
      area: 'facets',
      covers: facetCovers,
      dims: { range: rangeKey, search: 'contains', kind: 'facets-contains-indexed' },
      phases: recipesOnly,
      run: (ctx, k) =>
        execFacets(ctx, [
          ...rangeEntries(spec(rangeKey), ctx, id, k),
          ...search.entries(ctx.facts),
          ['match', 'contains'],
        ]),
    })
  }
}

for (const rangeKey of ['1h', '24h', '7d']) {
  const id = `screen/workflows/${rangeKey}`
  add({
    id,
    area: 'screen',
    covers: [...listCovers, ...facetCovers],
    dims: { range: rangeKey, kind: 'workflows-screen' },
    phases: sdkOnly,
    run: (ctx, k) => {
      const entries = rangeEntries(spec(rangeKey), ctx, id, k)
      return Promise.all([
        execList(ctx, [...entries, ['total', '1']]),
        execFacets(ctx, entries),
      ]).then(() => undefined)
    },
  })
}
add({
  id: 'screen/overview/default',
  area: 'screen',
  covers: readsOnly(
    'readOverviewCounts',
    'readRates',
    'readQueueWait',
    'readOldestEnqueued',
    'readDurations',
  ),
  dims: { kind: 'overview-screen' },
  phases: sdkOnly,
  run: (ctx) => Promise.all(panels.map((panel) => execPanel(ctx, panel, []))).then(() => undefined),
})

const panelReads: Record<(typeof panels)[number], string> = {
  counts: 'readOverviewCounts',
  rates: 'readRates',
  'queue-wait': 'readQueueWait',
  'oldest-enqueued': 'readOldestEnqueued',
  durations: 'readDurations',
}
for (const panel of panels) {
  const ranges =
    panel === 'oldest-enqueued'
      ? ['default']
      : ['default', ...['1h', '24h', '7d', 'c-30d', 'c-365d', 'c-old-7d']]
  for (const rangeKey of ranges) {
    const id = `overview/${panel}/${rangeKey}`
    add({
      id,
      area: 'overview',
      covers: readsOnly(panelReads[panel]),
      dims: { panel, range: rangeKey },
      phases: sdkOnly,
      run: (ctx, k) =>
        execPanel(
          ctx,
          panel,
          rangeKey === 'default' ? [] : rangeEntries(spec(rangeKey), ctx, id, k),
        ),
    })
  }
}

type DetailPick = { label: string; id: (f: Facts, k: number) => string }
const detailPicks: DetailPick[] = [
  { label: 'recent', id: (f, k) => at(f.recentIds, k) },
  { label: 'old', id: (f, k) => at(f.oldIds, k) },
  { label: 'steps-5', id: (f) => f.steps5 },
  { label: 'steps-100', id: (f) => f.steps100 },
  { label: 'steps-5000', id: (f) => f.stepsBig },
  { label: 'payload-1mb', id: (f) => f.payloadBig },
  { label: 'comm', id: (f) => f.communication },
]
for (const pick of detailPicks) {
  add({
    id: `detail/${pick.label}`,
    area: 'detail',
    covers: readsOnly('readWorkflowDetail', 'readWorkflowPayloads'),
    dims: { kind: 'detail', value: pick.label },
    phases: sdkOnly,
    run: async (ctx, k) => {
      const id = pick.id(ctx.facts, k)
      await readWorkflowDetail(ctx.url, id, ctx.settings)
      await readWorkflowPayloads(ctx.url, id, ctx.settings)
    },
  })
  for (const withTotals of [true, false]) {
    add({
      id: `steps/${pick.label}/${withTotals ? 'totals' : 'page'}`,
      area: 'steps',
      covers: readsOnly('readWorkflowSteps'),
      dims: { kind: 'steps', value: pick.label },
      phases: sdkOnly,
      run: async (ctx, k) => {
        await readWorkflowSteps(
          ctx.url,
          { workflowId: pick.id(ctx.facts, k), after: null, withTotals },
          ctx.settings,
        )
      },
    })
  }
}
add({
  id: 'steps/steps-5000/after-4000',
  area: 'steps',
  covers: readsOnly('readWorkflowSteps'),
  dims: { kind: 'steps-paging' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readWorkflowSteps(
      ctx.url,
      { workflowId: ctx.facts.stepsBig, after: 4000, withTotals: false },
      ctx.settings,
    )
  },
})
for (const side of ['input', 'output'] as const) {
  for (const pick of ['recent', 'payload-1mb'] as const) {
    add({
      id: `payloads/${pick}/${side}`,
      area: 'payloads',
      covers: readsOnly('readPayloadBody'),
      dims: { kind: 'payload-body', value: `${pick}:${side}` },
      phases: sdkOnly,
      run: async (ctx, k) => {
        const id = pick === 'recent' ? at(ctx.facts.recentIds, k) : ctx.facts.payloadBig
        await readPayloadBody(ctx.url, id, side, ctx.settings)
      },
    })
  }
}

type RelatedCase = { label: string; id: (f: Facts) => string }
const lineageCases: RelatedCase[] = [
  { label: 'fork-leaf', id: (f) => f.forkLeaf },
  { label: 'fork-middle', id: (f) => f.forkMiddle },
  { label: 'child-leaf', id: (f) => f.childLeaf },
  { label: 'child-root', id: (f) => f.childRoot },
  { label: 'plain', id: (f) => f.recentIds[3] as string },
]
for (const lineage of lineageCases) {
  add({
    id: `related/lineage/${lineage.label}`,
    area: 'related',
    covers: readsOnly('readWorkflowLineage'),
    dims: { kind: 'lineage', value: lineage.label },
    phases: sdkOnly,
    run: async (ctx) => {
      await readWorkflowLineage(ctx.url, lineage.id(ctx.facts), ctx.settings)
    },
  })
}
const relatedPages: { label: string; kind: 'children' | 'forks'; id: (f: Facts) => string }[] = [
  { label: 'children-root', kind: 'children', id: (f) => f.childRoot },
  { label: 'children-inner', kind: 'children', id: () => 'fx-child-3' },
  { label: 'forks-root', kind: 'forks', id: (f) => f.forkRoot },
  { label: 'forks-inner', kind: 'forks', id: () => 'fx-fork-20' },
]
for (const related of relatedPages) {
  for (const withTotal of [true, false]) {
    add({
      id: `related/${related.label}/${withTotal ? 'total' : 'page'}`,
      area: 'related',
      covers: readsOnly('readRelatedWorkflows'),
      dims: { kind: 'related', value: related.label },
      phases: sdkOnly,
      run: async (ctx) => {
        await readRelatedWorkflows(
          ctx.url,
          { kind: related.kind, workflowId: related.id(ctx.facts), after: null, withTotal },
          ctx.settings,
        )
      },
    })
  }
}

add({
  id: 'communication/first-page',
  area: 'communication',
  covers: readsOnly('readWorkflowCommunication'),
  dims: { kind: 'communication' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readWorkflowCommunication(ctx.url, ctx.facts.communication, ctx.settings)
  },
})
add({
  id: 'communication/first-page-small',
  area: 'communication',
  covers: readsOnly('readWorkflowCommunication'),
  dims: { kind: 'communication' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readWorkflowCommunication(ctx.url, ctx.facts.steps100, ctx.settings)
  },
})
for (const section of ['events', 'history', 'streams', 'notifications'] as const) {
  add({
    id: `communication/more/${section}`,
    area: 'communication',
    covers: readsOnly('readCommunicationPage'),
    dims: { kind: 'communication-page', value: section },
    phases: sdkOnly,
    run: async (ctx) => {
      const request =
        section === 'events' || section === 'streams'
          ? ({ section, after: section === 'events' ? 'e-0100' : 'v-0' } as const)
          : section === 'history'
            ? ({ section, after: { step: 200, key: 'e-0200' } } as const)
            : ({
                section,
                after: { createdAt: ctx.facts.nowMs - 600_000 + 100, id: 'unused' },
              } as const)
      await readCommunicationPage(ctx.url, ctx.facts.communication, request, ctx.settings)
    },
  })
}
for (const key of ['v-0', 'v-1', 'v-2']) {
  for (const after of [-1, 300]) {
    add({
      id: `communication/stream-values/${key}/after-${after}`,
      area: 'communication',
      covers: readsOnly('readStreamValues'),
      dims: { kind: 'stream-values' },
      phases: sdkOnly,
      run: async (ctx) => {
        await readStreamValues(ctx.url, ctx.facts.communication, key, after, ctx.settings)
      },
    })
  }
}
const valueTargets = [
  { label: 'event', target: { kind: 'event', key: 'e-0100' } },
  { label: 'history', target: { kind: 'history', step: 100, key: 'e-0100' } },
  { label: 'stream', target: { kind: 'stream', key: 'v-0', offset: 10 } },
  { label: 'notification', target: { kind: 'notification', id: messageId(1) } },
] as const
for (const { label, target } of valueTargets) {
  add({
    id: `communication/value/${label}`,
    area: 'communication',
    covers: readsOnly('readCommunicationValue'),
    dims: { kind: 'communication-value', value: label },
    phases: sdkOnly,
    run: async (ctx) => {
      await readCommunicationValue(ctx.url, ctx.facts.communication, target, ctx.settings)
    },
  })
}

for (const includeChildren of [true, false]) {
  const suffix = includeChildren ? 'with-children' : 'alone'
  for (const [name, reader] of [
    ['readCancelScope', readCancelScope],
    ['readDeleteScope', readDeleteScope],
  ] as const) {
    add({
      id: `scope/${name}/${suffix}`,
      area: 'scope',
      covers: readsOnly(name),
      dims: { kind: 'scope', value: `${name}:${suffix}` },
      phases: sdkOnly,
      run: async (ctx) => {
        await reader(
          ctx.url,
          { workflowId: ctx.facts.childRoot, includeChildren, cap: 10_000 },
          ctx.settings,
        )
      },
    })
  }
}
add({
  id: 'scope/readExistingWorkflows/hundred',
  area: 'scope',
  covers: readsOnly('readExistingWorkflows'),
  dims: { kind: 'scope-existing' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readExistingWorkflows(
      ctx.url,
      [...ctx.facts.recentIds, ...ctx.facts.oldIds, ctx.facts.childRoot],
      ctx.settings,
    )
  },
})
for (const [name, reader] of [
  ['readRestartContext', readRestartContext],
  ['readForkContext', readForkContext],
] as const) {
  for (const withSteps of [false, true]) {
    add({
      id: `scope/${name}/${withSteps ? 'steps' : 'plain'}`,
      area: 'scope',
      covers: readsOnly(name),
      dims: { kind: 'context', value: `${name}:${withSteps}` },
      phases: sdkOnly,
      run: async (ctx) => {
        await reader(
          ctx.url,
          {
            workflowId: ctx.facts.stepsBig,
            withSteps,
            startStep: withSteps ? 4000 : null,
          },
          ctx.settings,
        )
      },
    })
  }
}
add({
  id: 'scope/readEnqueueContext',
  area: 'scope',
  covers: readsOnly('readEnqueueContext'),
  dims: { kind: 'enqueue-context' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readEnqueueContext(ctx.url, ctx.settings)
  },
})

add({
  id: 'queues/list',
  area: 'queues',
  covers: readsOnly('readQueues'),
  dims: { kind: 'queues' },
  phases: sdkOnly,
  run: async (ctx) => {
    await readQueues(ctx.url, ctx.settings)
  },
})
for (const [label, pick] of [
  ['common', (f: Facts) => f.commonQueues[0] as string],
  ['rare', (f: Facts) => f.rareQueues[0] as string],
  ['missing', () => 'queue_not_registered'],
] as const) {
  add({
    id: `queues/waiting/${label}`,
    area: 'queues',
    covers: readsOnly('readQueueWaiting'),
    dims: { kind: 'queue-waiting', value: label },
    phases: sdkOnly,
    run: async (ctx) => {
      await readQueueWaiting(ctx.url, pick(ctx.facts), ctx.settings)
    },
  })
}
add({
  id: 'schedules/list',
  area: 'schedules',
  covers: readsOnly('listSchedules'),
  dims: { kind: 'schedules' },
  phases: sdkOnly,
  run: async (ctx) => {
    await listSchedules(ctx.url, ctx.settings)
  },
})
for (const applications of ['all', 'owner', 'none'] as const) {
  add({
    id: `schedules/action-context/${applications}`,
    area: 'schedules',
    covers: readsOnly('readScheduleActionContext'),
    dims: { kind: 'schedule-context', value: applications },
    phases: sdkOnly,
    run: async (ctx) => {
      await readScheduleActionContext(ctx.url, ctx.settings, { name: 'sched_3', applications })
    },
  })
}
add({
  id: 'executors/view',
  area: 'executors',
  covers: readsOnly('readExecutors'),
  dims: { kind: 'executors' },
  phases: sdkOnly,
  run: async (ctx) => {
    observe(ctx, { fromMs: ctx.facts.nowMs - executorWindowMs, toMs: ctx.facts.nowMs })
    if (ctx.dry === true) {
      return
    }
    await readExecutors(ctx.url, { nowMs: ctx.facts.nowMs }, ctx.settings)
  },
})
add({
  id: 'indexes/catalog',
  area: 'indexes',
  covers: readsOnly('readIndexCoverage'),
  dims: { kind: 'index-catalog' },
  phases: bothPhases,
  run: async (ctx) => {
    await readIndexCoverage(ctx.url, ctx.settings)
  },
})

export const registry: readonly Shape[] = shapes

export const shapeKeys = (selected: readonly Shape[]): string[] =>
  selected.flatMap((shape) => shape.phases.map((phase) => `${shape.id}@${phase}`))

export const allKeys = (): string[] => shapeKeys(registry)

export function selectShapes(pattern: string | null): readonly Shape[] {
  if (pattern === null) {
    return registry
  }
  const matcher = new RegExp(pattern)
  const chosen = registry.filter((shape) => matcher.test(shape.id))
  if (chosen.length === 0) {
    throw new Error(`the shape filter ${pattern} matches no shape`)
  }
  return chosen
}

export async function assertWindowsAreFull(ctx: Ctx): Promise<void> {
  const page = await execList(ctx, [
    ['range', '1h'],
    ['total', '1'],
  ])
  if (page === null || page.workflows.length !== pageSize) {
    throw new Error(
      `the 1 hour list returned ${page?.workflows.length ?? 0} rows, not ${pageSize}: the sweep's clock has drifted from the data's, so every short window would measure an empty range`,
    )
  }
  if (page.total === null || page.total.count < 10_000) {
    throw new Error(
      'the 1 hour count is below the cap of 10,000 rows: the last hour of the data is missing',
    )
  }
  const view = await readExecutors(ctx.url, { nowMs: ctx.facts.nowMs }, ctx.settings)
  if (view.executors.length === 0) {
    throw new Error('the executors view is empty: the last hour of the data is missing')
  }
}
