import { ArrowDown, ArrowUp, ChevronDown, Info, Search, SlidersHorizontal } from 'lucide-react'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import type { ScanBound } from '../../server/dbos/filters'
import {
  type ContainsLimit,
  containsLimitMessage,
  prefixLimitMessage,
  type SearchMode,
  type SortDirection,
  type SortField,
  sortedWithinMessage,
  sortFields,
  sortLabels,
  type WorkflowSearch,
  type WorkflowSort,
} from '../../server/dbos/listOrder'

const control = 'rounded-ui border border-control bg-surface px-[8px] py-[4px] text-ink'
const button =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] text-ink hover:bg-surface-2'

const sortCommitDelayMs = 500

function SortSelect({
  sort,
  onSort,
  className,
}: {
  className: string
  sort: WorkflowSort | null
  onSort: (field: SortField | null, direction: SortDirection | null) => void
}) {
  const applied = sort?.field ?? ''
  const [pending, setPending] = useState<SortField | ''>(applied)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => setPending(applied), [applied])
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current)
      }
    },
    [],
  )
  function commit(value: SortField | '') {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    if (value !== applied) {
      onSort(value === '' ? null : value, null)
    }
  }
  return (
    <select
      aria-label="Sort by"
      title="Status sorts by its stored code"
      value={pending}
      onChange={(event) => {
        const value = event.target.value as SortField | ''
        setPending(value)
        if (timer.current !== null) {
          clearTimeout(timer.current)
        }
        timer.current = setTimeout(() => commit(value), sortCommitDelayMs)
      }}
      onBlur={() => commit(pending)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          commit(pending)
        }
      }}
      className={className}
    >
      <option value="">Newest first</option>
      {sortFields.map((field) => (
        <option key={field} value={field}>
          {sortLabels[field]}
        </option>
      ))}
    </select>
  )
}

export function ListControls({
  search,
  sort,
  onSearch,
  onSort,
}: {
  search: WorkflowSearch | null
  sort: WorkflowSort | null
  onSearch: (text: string, mode: SearchMode) => void
  onSort: (field: SortField | null, direction: SortDirection | null) => void
}) {
  const [optionsOpen, setOptionsOpen] = useState(false)
  const textInput = useRef<HTMLInputElement>(null)
  const matchSelect = useRef<HTMLSelectElement>(null)
  const appliedText = search?.text ?? ''
  const appliedMode = search?.mode ?? 'prefix'
  useEffect(() => {
    if (textInput.current !== null) {
      textInput.current.value = appliedText
    }
  }, [appliedText])
  useEffect(() => {
    if (matchSelect.current !== null) {
      matchSelect.current.value = appliedMode
    }
  }, [appliedMode])
  const hintId = useId()
  const optionClass = optionsOpen ? '' : 'max-lg:hidden'
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const mode = form.get('match') === 'contains' ? 'contains' : 'prefix'
    onSearch(String(form.get('search') ?? '').trim(), mode)
  }
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2" data-state="list-controls">
      <form className="flex flex-wrap items-center gap-2 max-lg:w-full" onSubmit={submit}>
        <input
          ref={textInput}
          type="search"
          name="search"
          aria-label="Search workflows"
          placeholder="Name or id"
          defaultValue={appliedText}
          className={`${control} w-[14rem] max-lg:min-w-0 max-lg:flex-1`}
        />
        <button type="submit" data-action="search" className={`${button}`}>
          <Search aria-hidden="true" size={14} /> Search
        </button>
        <select
          ref={matchSelect}
          name="match"
          aria-label="Search match"
          aria-describedby={hintId}
          defaultValue={appliedMode}
          className={`${control} ${optionClass}`}
        >
          <option value="prefix">Starts with</option>
          <option value="contains">Contains</option>
        </select>
      </form>
      <button
        type="button"
        data-search-options
        aria-expanded={optionsOpen}
        onClick={() => setOptionsOpen((current) => !current)}
        className={`${button} lg:hidden`}
      >
        <SlidersHorizontal aria-hidden="true" size={14} /> Search options
        <ChevronDown
          aria-hidden="true"
          size={14}
          className={optionsOpen ? 'rotate-180' : undefined}
        />
      </button>
      <SortSelect sort={sort} onSort={onSort} className={`${control} ${optionClass}`} />
      <p id={hintId} className={`basis-full text-[12px] text-muted ${optionClass}`}>
        Starts with matches a name or id, case sensitive. Contains matches text inside a name,
        within the last hour unless a trigram index can serve the search.
      </p>
      {sort !== null && (
        <button
          type="button"
          data-action="sort-direction"
          aria-label={`Sort direction: ${sort.direction === 'asc' ? 'ascending' : 'descending'}. Press for ${sort.direction === 'asc' ? 'descending' : 'ascending'}.`}
          onClick={() => onSort(sort.field, sort.direction === 'asc' ? 'desc' : 'asc')}
          className={button}
        >
          {sort.direction === 'asc' ? (
            <ArrowUp aria-hidden="true" size={14} />
          ) : (
            <ArrowDown aria-hidden="true" size={14} />
          )}
          {sort.direction === 'asc' ? 'Ascending' : 'Descending'}
        </button>
      )}
    </div>
  )
}

export function ListOrderNotices({
  sort,
  containsLimit,
  searchBounded = false,
  scan = null,
}: {
  sort: (WorkflowSort & { cap: number }) | null
  containsLimit: ContainsLimit | null
  searchBounded?: boolean
  scan?: ScanBound | null
}) {
  if (sort === null && containsLimit === null && !searchBounded) {
    return null
  }
  return (
    <div className="mb-3 flex flex-col gap-2">
      {containsLimit !== null && (
        <p
          role="status"
          data-state="contains-limit"
          className="flex items-start gap-2 rounded-ui border border-info bg-surface px-3 py-2"
        >
          <Info aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-info" />
          <span>{containsLimitMessage(containsLimit)}</span>
        </p>
      )}
      {searchBounded && (
        <p
          role="status"
          data-state="prefix-limit"
          className="flex items-start gap-2 rounded-ui border border-info bg-surface px-3 py-2"
        >
          <Info aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-info" />
          <span>{prefixLimitMessage(scan)}</span>
        </p>
      )}
      {sort !== null && (
        <p
          role="status"
          data-state="sorted-within"
          className="flex items-start gap-2 rounded-ui border border-line bg-surface px-3 py-2"
        >
          <Info aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-muted" />
          <span>
            {sortedWithinMessage(sort.cap, sort.field)} Workflows that change while you page can
            move between pages.
          </span>
        </p>
      )}
    </div>
  )
}
