import {
  Database,
  Hourglass,
  Inbox,
  OctagonX,
  RefreshCw,
  ServerCrash,
  TriangleAlert,
} from 'lucide-react'
import { filterLabels, valueLabel, type WorkflowFilters } from '../../server/dbos/filters'
import type { WorkflowSearch } from '../../server/dbos/listOrder'
import type { WorkflowListError } from '../../workflows/client'
import { tapLink } from '../responsive/touch'
import { clearButton, filterChips } from './FilterNotices'

const action =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] text-ink hover:bg-surface-2'

const skeletonCards = ['one', 'two', 'three', 'four', 'five', 'six']

export function ListLoading() {
  return (
    <div role="status" aria-live="polite" aria-busy="true" data-state="loading">
      <p className="mb-2 flex items-center gap-2 text-muted">
        <RefreshCw aria-hidden="true" size={14} className="spin" /> Loading workflows
      </p>
      <ul className="grid gap-2" aria-hidden="true">
        {skeletonCards.map((id) => (
          <li key={id} className="rounded-ui border border-line bg-surface px-3 py-[10px]">
            <div className="h-[20px] w-2/3 rounded-[4px] bg-surface-2" />
            <div className="mt-[10px] h-[14px] w-full rounded-[4px] bg-surface-2" />
          </li>
        ))}
      </ul>
    </div>
  )
}

const failureTitles: Record<WorkflowListError['kind'], string> = {
  query_timeout: 'The query took too long',
  pool_busy: 'The database connections are busy',
  database_unreachable: 'The DBOS database could not be read',
  invalid_stored_data: 'The database holds data the app cannot show',
  unsupported_schema_version: 'This database is outside the supported schema versions',
  no_active_connection: 'No DBOS connection is active',
  connection_unusable: 'The stored connection cannot be used',
  bad_request: 'The request was refused',
  not_found: 'That workflow no longer exists',
  network: 'The app server could not be reached',
  unexpected: 'The list could not be loaded',
}

export function ListError({ error, onRetry }: { error: WorkflowListError; onRetry: () => void }) {
  const Icon = error.kind === 'query_timeout' ? Hourglass : ServerCrash
  return (
    <div
      role="alert"
      data-state="error"
      data-error-kind={error.kind}
      className="rounded-ui border border-danger bg-surface p-4"
    >
      <p className="flex items-center gap-2 font-semibold text-danger">
        <Icon aria-hidden="true" size={18} /> {failureTitles[error.kind]}
      </p>
      <p className="mt-2">{error.message}</p>
      <button type="button" className={`${action} mt-3`} onClick={onRetry}>
        <RefreshCw aria-hidden="true" size={14} /> Try again
      </button>
    </div>
  )
}

export function ListNoConnection({
  canManage,
  linkToManage = true,
}: {
  canManage: boolean
  linkToManage?: boolean
}) {
  return (
    <div
      data-state="no-connection"
      className="rounded-ui border border-line bg-surface p-6 text-center"
    >
      <Database aria-hidden="true" size={28} className="mx-auto text-muted" />
      <p className="mt-2 font-semibold">No DBOS connection is active</p>
      <p className="mt-1 text-muted">
        {canManage ? (
          <>
            Add a connection, or choose one in the header, to see its workflows.
            {linkToManage && (
              <>
                {' '}
                <a href="/connections" className={`text-accent underline ${tapLink}`}>
                  Manage connections
                </a>
              </>
            )}
          </>
        ) : (
          'Ask an admin to add a DBOS connection, then choose it in the header.'
        )}
      </p>
    </div>
  )
}

export function ListEmpty({
  rangeLabel,
  wider,
  filters = {},
  onClear,
  search = null,
  onClearSearch,
}: {
  rangeLabel: string
  wider: boolean
  filters?: WorkflowFilters
  onClear?: () => void
  search?: WorkflowSearch | null
  onClearSearch?: () => void
}) {
  const chips = filterChips(filters)
  if (search !== null && onClearSearch === undefined) {
    throw new Error('an empty list with a search needs a way to clear it')
  }
  if (chips.length > 0 || search !== null) {
    if (chips.length > 0 && onClear === undefined) {
      throw new Error('an empty list with filters needs a way to clear them')
    }
    const what =
      search === null
        ? 'these filters'
        : chips.length === 0
          ? `the search "${search.text}"`
          : `the search "${search.text}" and these filters`
    return (
      <div
        data-state="empty"
        data-caused-by-filters={chips.length > 0 ? 'true' : undefined}
        data-caused-by-search={search === null ? undefined : 'true'}
        className="rounded-ui border border-line bg-surface p-6 text-center"
      >
        <Inbox aria-hidden="true" size={28} className="mx-auto text-muted" />
        <p className="mt-2 font-semibold">
          No workflows match {what} {rangeLabel}
        </p>
        <ul
          aria-label="Filters that matched nothing"
          className="mt-3 flex flex-wrap justify-center gap-2"
        >
          {chips.map(({ field, value }) => (
            <li
              key={`${field}:${value === null ? 'null' : `text:${value}`}`}
              data-empty-filter={`${field}:${value ?? ''}`}
              className="rounded-full border border-line bg-surface-2 px-[8px] py-[1px] text-[12px]"
            >
              {filterLabels[field]}: {valueLabel(value)}
            </li>
          ))}
        </ul>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {search !== null && (
            <button
              type="button"
              data-action="clear-search"
              onClick={onClearSearch}
              className={clearButton}
            >
              Clear search
            </button>
          )}
          {chips.length > 0 && (
            <button
              type="button"
              data-action="clear-filters"
              onClick={onClear}
              className={clearButton}
            >
              Clear filters
            </button>
          )}
        </div>
      </div>
    )
  }
  return (
    <div data-state="empty" className="rounded-ui border border-line bg-surface p-6 text-center">
      <Inbox aria-hidden="true" size={28} className="mx-auto text-muted" />
      <p className="mt-2 font-semibold">No workflows {rangeLabel}</p>
      <p className="mt-1 text-muted">
        {wider
          ? 'Nothing was created in this range. Choose a wider time range to look further back.'
          : 'Nothing was created in the widest preset range. Choose a custom range to look further back.'}
      </p>
    </div>
  )
}

export function StaleBanner({
  error,
  updatedAt,
  onRetry,
  what = 'list',
}: {
  error: WorkflowListError
  updatedAt: number
  onRetry: () => void
  what?: 'list' | 'detail' | 'steps' | 'related workflows'
}) {
  return (
    <div
      role="alert"
      data-state="stale"
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-ui border border-warn bg-surface px-3 py-2"
    >
      <TriangleAlert aria-hidden="true" size={16} className="text-warn" />
      <span className="font-semibold text-warn">Stale</span>
      <span>The refresh failed. {error.message}</span>
      <span>
        The {what} below is from {new Date(updatedAt).toLocaleTimeString()} and may be out of date.
      </span>
      <button type="button" className={`${action} ml-auto`} onClick={onRetry}>
        <RefreshCw aria-hidden="true" size={14} /> Try again
      </button>
    </div>
  )
}

export function LoadMoreFailed({
  error,
  onRetry,
}: {
  error: WorkflowListError
  onRetry: () => void
}) {
  return (
    <div
      role="alert"
      data-state="load-more-failed"
      className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-ui border border-danger bg-surface px-3 py-2"
    >
      <OctagonX aria-hidden="true" size={16} className="text-danger" />
      <span className="font-semibold text-danger">Load more failed</span>
      <span>{error.message}</span>
      <button type="button" className={`${action} ml-auto`} onClick={onRetry}>
        <RefreshCw aria-hidden="true" size={14} /> Try again
      </button>
    </div>
  )
}
