import { type ScanBound, scanBoundWords } from './filters'
import type { PrefixCoverage } from './indexRecipes'
import type { TimeRange } from './range'

export const sortFields = ['status', 'name', 'queue', 'duration', 'steps'] as const
export type SortField = (typeof sortFields)[number]

export const sortDirections = ['asc', 'desc'] as const
export type SortDirection = (typeof sortDirections)[number]

export type WorkflowSort = { field: SortField; direction: SortDirection }

export const sortLabels: Record<SortField, string> = {
  status: 'Status',
  name: 'Name',
  queue: 'Queue',
  duration: 'Duration',
  steps: 'Step count',
}

export const searchModes = ['prefix', 'contains'] as const
export type SearchMode = (typeof searchModes)[number]

export type WorkflowSearch = { text: string; mode: SearchMode }

export const maxSearchLength = 1_024
export const containsLimitMs = 3_600_000

function hourWords(ms: number): string {
  if (!Number.isInteger(ms / 3_600_000)) {
    throw new RangeError('a limit worded in hours must be a whole number of hours')
  }
  const hours = ms / 3_600_000
  return hours === 1 ? '1 hour' : `${hours} hours`
}

export const containsLimitWords = hourWords(containsLimitMs)
export const maxSortCap = 100_000
export const stepsSortCap = 1_000

export function sortCapFor(field: SortField, configured: number): number {
  return field === 'steps' ? Math.min(configured, stepsSortCap) : configured
}

export function defaultDirection(field: SortField): SortDirection {
  return field === 'duration' || field === 'steps' ? 'desc' : 'asc'
}

export function likePattern(search: WorkflowSearch): string {
  const escaped = search.text.replace(/[\\%_]/g, (character) => `\\${character}`)
  return search.mode === 'contains' ? `%${escaped}%` : `${escaped}%`
}

export function sortedWithinMessage(cap: number, field: SortField | null = null): string {
  const base = `Sorted within the newest ${cap.toLocaleString('en-US')} matching workflows.`
  if (field !== 'steps') {
    return base
  }
  return `${base} Sorting by step count counts the steps of every workflow it orders, so it covers fewer workflows than the other sorts. Narrow the range or add a filter to bring the workflows you want inside it.`
}

export function containsLimitMessage(): string {
  return `Searching for text inside a name is limited to the last ${containsLimitWords} because a database index cannot speed it up, even when a name index exists. Choose a range of ${containsLimitWords} or less, or search by the start of a name or an id.`
}

export function containsRefusal(range: TimeRange, search: WorkflowSearch | null): string | null {
  if (search === null || search.mode !== 'contains') {
    return null
  }
  return range.toMs - range.fromMs > containsLimitMs ? containsLimitMessage() : null
}

export type SearchScope = WorkflowSearch & { exactIdRange?: TimeRange | null }

export type SearchWindow = { range: TimeRange; scope: SearchScope | null; limited: boolean }

export function prefixLimitMessage(bound: ScanBound | null): string {
  return [
    bound === null
      ? 'Searching by the start of a name or an id was read in full for this range, but no database index serves it, so a larger range would cover only its newest workflows.'
      : `Searching by the start of a name or an id covers only the ${scanBoundWords(bound)} because no database index serves it.`,
    'A complete workflow id is found at any range. To search a longer range, create two indexes with text_pattern_ops (or the C collation): one on the workflow name and the creation time, one on the workflow id. The two recipes are in docs/index-recipes.md, under "Searching by the start of a name or an id".',
  ].join(' ')
}

export function searchWindow(
  range: TimeRange,
  search: WorkflowSearch | null,
  prefix: PrefixCoverage,
): SearchWindow {
  if (search === null || search.mode !== 'prefix' || (prefix.name && prefix.id)) {
    return { range, scope: search, limited: false }
  }
  return { range, scope: { ...search, exactIdRange: range }, limited: true }
}
