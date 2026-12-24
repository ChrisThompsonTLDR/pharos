import { Info, LoaderCircle, RefreshCw, X } from 'lucide-react'
import {
  activeFilters,
  type FilterField,
  type FilterValue,
  filterLabels,
  indexLiftedMessage,
  type ScanBound,
  unindexedLimitMessage,
  valueLabel,
  type WorkflowFilters,
} from '../../server/dbos/filters'

const chip =
  'inline-flex items-center gap-[4px] rounded-full border border-line bg-surface-2 px-[8px] py-[1px] text-[12px]'

export const clearButton =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] text-ink hover:bg-surface-2'

export function filterChips(
  filters: WorkflowFilters,
): { field: FilterField; value: FilterValue }[] {
  return activeFilters(filters).flatMap(([field, values]) =>
    values.map((value) => ({ field, value })),
  )
}

export function ActiveFilters({
  filters,
  onRemove,
  onClear,
}: {
  filters: WorkflowFilters
  onRemove: (field: FilterField, value: FilterValue) => void
  onClear: () => void
}) {
  const chips = filterChips(filters)
  if (chips.length === 0) {
    return null
  }
  return (
    <section
      aria-label="Active filters"
      data-state="active-filters"
      className="mb-3 flex flex-wrap items-center gap-2"
    >
      {chips.map(({ field, value }) => (
        <button
          key={`${field}:${value === null ? 'null' : `text:${value}`}`}
          type="button"
          data-filter-chip={`${field}:${value ?? ''}`}
          data-filter-null={value === null ? 'true' : undefined}
          aria-label={`Remove the ${filterLabels[field]} filter ${valueLabel(value)}`}
          onClick={() => onRemove(field, value)}
          className={`${chip} hover:bg-surface`}
        >
          <span>
            {filterLabels[field]}: {valueLabel(value)}
          </span>
          <X aria-hidden="true" size={12} />
        </button>
      ))}
      <button type="button" data-action="clear-filters" onClick={onClear} className={clearButton}>
        Clear filters
      </button>
    </section>
  )
}

export function IndexLimitNotice({
  limitedBy,
  liftedBy,
  bounded,
  scan,
  onRecheck,
  rechecking,
  recheckError,
}: {
  limitedBy: readonly FilterField[]
  liftedBy: readonly FilterField[]
  bounded: boolean
  scan: ScanBound | null
  onRecheck: () => void
  rechecking: boolean
  recheckError: string | null
}) {
  if (limitedBy.length === 0 && liftedBy.length === 0) {
    return null
  }
  return (
    <div className="mb-3 flex flex-col gap-2">
      {limitedBy.length > 0 && (
        <p
          role="status"
          data-state="index-limit"
          data-bounded={bounded}
          className="flex items-start gap-2 rounded-ui border border-info bg-surface px-3 py-2"
        >
          <Info aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-info" />
          <span>{unindexedLimitMessage(limitedBy, scan)}</span>
        </p>
      )}
      {liftedBy.length > 0 && (
        <p
          role="status"
          data-state="index-lifted"
          className="flex items-start gap-2 rounded-ui border border-line bg-surface px-3 py-2"
        >
          <Info aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-muted" />
          <span>{indexLiftedMessage(liftedBy, scan)}</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-action="recheck-indexes"
          disabled={rechecking}
          onClick={onRecheck}
          className={clearButton}
        >
          {rechecking ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <RefreshCw aria-hidden="true" size={14} />
          )}
          {rechecking ? 'Rechecking indexes' : 'Recheck indexes'}
        </button>
        {recheckError !== null && (
          <span role="alert" className="text-[12px] text-danger">
            {recheckError}
          </span>
        )}
      </div>
    </div>
  )
}
