import type { BulkScopeView } from '../server/actions/bulk'
import type { BulkRunView } from '../server/actions/bulkRuns'
import type { WorkflowFilters } from '../server/dbos/filters'
import type { WorkflowSearch } from '../server/dbos/listOrder'
import { filterEntries } from '../server/workflows/filterParams'
import { listEntries } from '../server/workflows/listParams'
import { send } from './actions'
import { type RangeSearch, rangeParams } from './client'

export type { BulkAction } from '../server/actions/bulkRuns'
export type { BulkRunView, BulkScopeView }

export type BulkSelectionRequest =
  | { kind: 'ids'; ids: string[] }
  | { kind: 'filter'; query: string }

export const runPollMs = 1_000

export function filterQueryOf(
  range: RangeSearch,
  filters: WorkflowFilters,
  search: WorkflowSearch | null,
): string {
  const params = rangeParams(range)
  for (const [name, value] of filterEntries(filters)) {
    params.append(name, value)
  }
  for (const [name, value] of listEntries({ search, sort: null })) {
    params.append(name, value)
  }
  return params.toString()
}

function headersOf(csrfToken: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  return headers
}

export async function postBulkScope(
  csrfToken: string | null,
  action: string,
  selection: BulkSelectionRequest,
  signal: AbortSignal,
): Promise<BulkScopeView> {
  const response = await send(() =>
    fetch(`/api/bulk-actions/${action}/scope`, {
      method: 'POST',
      headers: headersOf(csrfToken),
      body: JSON.stringify({ selection }),
      signal,
    }),
  )
  return (await response.json()) as BulkScopeView
}

export async function postBulkStart(
  csrfToken: string | null,
  action: string,
  request: { token: string; typedCount?: number },
): Promise<BulkRunView> {
  const response = await send(() =>
    fetch(`/api/bulk-actions/${action}/start`, {
      method: 'POST',
      headers: headersOf(csrfToken),
      body: JSON.stringify(request),
    }),
  )
  return ((await response.json()) as { run: BulkRunView }).run
}

export function typedCountLabel(count: number): string {
  return `Type ${count} to confirm`
}

export function typedCountOf(text: string): number | null {
  const compact = text.replace(/\s/g, '')
  const plain = /^[1-9][0-9]*$/.test(compact)
  const grouped = /^[1-9][0-9]{0,2}(,[0-9]{3})+$/.test(compact)
  return plain || grouped ? Number(compact.replace(/,/g, '')) : null
}

export async function fetchBulkRun(
  id: string,
  previous: BulkRunView | undefined,
  signal: AbortSignal,
): Promise<BulkRunView> {
  const params = new URLSearchParams({ id })
  if (previous !== undefined) {
    params.set('known', `${previous.failed},${previous.skipped},${previous.unknown}`)
  }
  const response = await send(() =>
    fetch(`/api/bulk-actions/run?${params}`, {
      headers: { accept: 'application/json', 'x-background-poll': '1' },
      signal,
    }),
  )
  const run = ((await response.json()) as { run: BulkRunView }).run
  if (!run.listsUnchanged || previous === undefined) {
    return run
  }
  return {
    ...run,
    failures: previous.failures,
    skippedItems: previous.skippedItems,
    unknownItems: previous.unknownItems,
    listsUnchanged: false,
  }
}

export async function postBulkStop(csrfToken: string | null, id: string): Promise<BulkRunView> {
  const response = await send(() =>
    fetch('/api/bulk-actions/run/stop', {
      method: 'POST',
      headers: headersOf(csrfToken),
      body: JSON.stringify({ id }),
    }),
  )
  return ((await response.json()) as { run: BulkRunView }).run
}
