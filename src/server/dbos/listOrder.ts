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

export const minTrigramRun = 3

const trigramRun = new RegExp(`[A-Za-z0-9]{${minTrigramRun}}`)

/**
 * pg_trgm drops everything but letters and digits from a LIKE pattern, and which characters outside
 * ASCII count as letters depends on the locale of the database. A pattern with no trigram scans the
 * whole index, so only a run of ASCII letters and digits, a trigram in every locale, counts here.
 */
export function yieldsTrigram(text: string): boolean {
  return trigramRun.test(text)
}

export type ContainsLimit = 'no-index' | 'no-trigram'

export function containsLimit(
  search: WorkflowSearch | null,
  trigram: boolean,
): ContainsLimit | null {
  if (search === null || search.mode !== 'contains') {
    return null
  }
  if (!trigram) {
    return 'no-index'
  }
  return yieldsTrigram(search.text) ? null : 'no-trigram'
}

export function containsLimitMessage(limit: ContainsLimit): string {
  switch (limit) {
    case 'no-index':
      return `Searching for text inside a name is limited to the last ${containsLimitWords} because this database has no trigram index on the workflow name. Choose a range of ${containsLimitWords} or less, or search by the start of a name or an id. To search a longer range, add that index: the recipe is in docs/index-recipes.md, under "Searching for text inside a name".`
    case 'no-trigram':
      return `This search is limited to the last ${containsLimitWords} because the trigram index needs at least ${minTrigramRun} letters (a to z) or digits in a row. Search for a longer text, or choose a range of ${containsLimitWords} or less.`
  }
}

export function containsRefusal(
  range: TimeRange,
  search: WorkflowSearch | null,
  trigram: boolean,
): string | null {
  const limit = containsLimit(search, trigram)
  return limit !== null && range.toMs - range.fromMs > containsLimitMs
    ? containsLimitMessage(limit)
    : null
}

export type SearchScope = WorkflowSearch & { exactIdRange?: TimeRange | null; trigram?: true }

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
  trigram: boolean,
): SearchWindow {
  if (search?.mode === 'contains' && containsLimit(search, trigram) === null) {
    return { range, scope: { ...search, trigram: true }, limited: false }
  }
  if (search === null || search.mode !== 'prefix' || (prefix.name && prefix.id)) {
    return { range, scope: search, limited: false }
  }
  return { range, scope: { ...search, exactIdRange: range }, limited: true }
}
