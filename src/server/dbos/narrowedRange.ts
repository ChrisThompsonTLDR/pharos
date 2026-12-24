import { DatabaseFailure } from './errors'
import type { WorkflowFilters } from './filters'
import type { TimeRange } from './range'
export type ExtentField = 'name' | 'executor' | 'applicationVersion' | 'user'
export type ExtentRow = { lo: string | null; hi: string | null }
export type ExtentLookup = (
  range: TimeRange,
  field: ExtentField,
  values: readonly string[],
) => Promise<ExtentRow | undefined>

function milliseconds(column: string, value: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new DatabaseFailure(`${column} holds ${value}, which is not a whole number`)
  }
  return parsed
}

const extentFields: readonly ExtentField[] = ['name', 'executor', 'applicationVersion', 'user']

// The span of time that holds every row of the indexed filters, so that an exact count reads only that span. Null when a filter matches no row at all in the range.
export async function narrowedRange(
  range: TimeRange,
  filters: WorkflowFilters,
  lookup: ExtentLookup,
): Promise<TimeRange | null> {
  let { fromMs, toMs } = range
  for (const field of extentFields) {
    const chosen = filters[field]
    const texts = (chosen ?? []).filter((value): value is string => value !== null)
    if (texts.length === 0 || texts.length < (chosen ?? []).length) {
      continue
    }
    const row = await lookup({ fromMs, toMs }, field, texts)
    if (row === undefined) {
      throw new DatabaseFailure('the filter extent query returned no row')
    }
    if (row.lo === null || row.hi === null) {
      return null
    }
    fromMs = Math.max(fromMs, milliseconds('created_at', row.lo))
    toMs = Math.min(toMs, milliseconds('created_at', row.hi) + 1)
  }
  return { fromMs, toMs }
}
