import { createFileRoute, Link, useNavigate, useRouteContext } from '@tanstack/react-router'
import { ListFilter, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { focusIsLost } from '../components/dialog/focusReturn'
import { tapLink } from '../components/responsive/touch'
import { BulkBar } from '../components/workflows/BulkBar'
import { BulkConfirm } from '../components/workflows/BulkConfirm'
import { BulkProgress } from '../components/workflows/BulkProgress'
import { CreateActions } from '../components/workflows/CreateActions'
import { DetailPane } from '../components/workflows/DetailPane'
import { FacetRail } from '../components/workflows/FacetRail'
import { ActiveFilters, IndexLimitNotice } from '../components/workflows/FilterNotices'
import { ListControls, ListOrderNotices } from '../components/workflows/ListControls'
import {
  ListEmpty,
  ListError,
  ListLoading,
  ListNoConnection,
  LoadMoreFailed,
  StaleBanner,
} from '../components/workflows/ListStates'
import { WorkflowCard } from '../components/workflows/WorkflowCard'
import { useExecutors } from '../executors/useExecutors'
import { bulkAvailability } from '../server/actions/availability'
import {
  applicationScanCap,
  type FilterField,
  type ScanBound,
  scanBoundWords,
  unindexedFields,
} from '../server/dbos/filters'
import { containsLimit, sortLabels } from '../server/dbos/listOrder'
import { defaultRangePreset } from '../server/dbos/range'
import { InvalidCursorError, parseCursor } from '../server/workflows/cursor'
import { type BulkAction, type BulkSelectionRequest, filterQueryOf } from '../workflows/bulkActions'
import { WorkflowListError } from '../workflows/client'
import {
  clearFilters,
  type FilterSearch,
  filtersOf,
  InvalidFilterSearchError,
  readFilterSearch,
  removeFilterValue,
  toggleFilterValue,
} from '../workflows/filterSearch'
import { formatTotal } from '../workflows/format'
import {
  InvalidListSearchError,
  type ListSearch,
  listParamsOf,
  readListSearch,
  setSearch,
  setSort,
  uniqueById,
} from '../workflows/listSearch'
import { useReleaseOnLeave } from '../workflows/releaseOnLeave'
import {
  emptySelection,
  hasSelection,
  loadedState,
  type Selection,
  selectAllMatching,
  selectLoaded,
  toggleId,
} from '../workflows/selection'
import { schemaVersionOf, signedInRole } from '../workflows/sessionFacts'
import { useIndexRecheck } from '../workflows/useIndexRecheck'
import { useWorkflowDetail } from '../workflows/useWorkflowDetail'
import { useWorkflowFacets } from '../workflows/useWorkflowFacets'
import { useWorkflowList } from '../workflows/useWorkflowList'
import { usePublishWorkflowScope } from '../workflows/workflowScope'

type Search = {
  after?: string
  through?: string
  workflow?: string
  bulkRun?: string
} & FilterSearch &
  ListSearch

function optionalText(search: Record<string, unknown>, name: string): string | undefined {
  const value = search[name]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error(`${name} must be text`)
  }
  return String(value)
}

const panelButton =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] hover:bg-surface-2'

function rangeWords(range: string): string {
  switch (range) {
    case '1h':
      return 'in the last hour'
    case '24h':
      return 'in the last 24 hours'
    case '7d':
      return 'in the last 7 days'
    case 'custom':
      return 'in the chosen range'
    default:
      throw new Error(`the range ${range} is not one the list knows`)
  }
}

export const Route = createFileRoute('/workflows')({
  validateSearch: (search: Record<string, unknown>): Search => {
    const listSearch = readListSearch(search)
    const after = optionalText(search, 'after')
    const through = optionalText(search, 'through')
    if (listSearch.sort === undefined) {
      if (after !== undefined) {
        parseCursor(after)
      }
      if (through !== undefined) {
        parseCursor(through)
      }
    } else {
      if (after !== undefined && !/^(0|[1-9][0-9]*)$/.test(after)) {
        throw new InvalidListSearchError(
          'after must be a whole number of rows when the list is sorted',
        )
      }
      if (through !== undefined) {
        throw new InvalidListSearchError('through cannot be used when the list is sorted')
      }
    }
    return {
      after,
      through,
      workflow: optionalText(search, 'workflow'),
      bulkRun: optionalText(search, 'bulkRun'),
      ...readFilterSearch(search),
      ...listSearch,
    }
  },
  errorComponent: ({ error }) => (
    <div className="p-4">
      <ListError
        error={
          new WorkflowListError(
            error instanceof InvalidCursorError ||
              error instanceof InvalidFilterSearchError ||
              error instanceof InvalidListSearchError
              ? 'bad_request'
              : 'unexpected',
            error instanceof Error ? error.message : String(error),
          )
        }
        onRetry={() => window.location.assign('/workflows')}
      />
    </div>
  ),
  component: WorkflowsScreen,
})

function WorkflowsScreen() {
  const search = Route.useSearch()
  const { connections, session, activeGate } = useRouteContext({ from: '__root__' })
  const rangeSearch = {
    range: search.range ?? defaultRangePreset,
    from: search.from,
    to: search.to,
  }
  const navigate = useNavigate()
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [expanded, setExpanded] = useState<FilterField[]>([])
  const filters = useMemo(() => filtersOf(search), [search])
  const list = useMemo(() => listParamsOf(search), [search])
  function changeFilters(patch: (previous: Record<string, unknown>) => Record<string, unknown>) {
    void navigate({
      to: '/workflows',
      search: (previous: Record<string, unknown>) => ({ ...previous, ...patch(previous) }),
    })
  }
  const { query: detail, retry: retryDetail } = useWorkflowDetail(
    connections?.activeId ?? null,
    search.workflow,
  )
  const executors = useExecutors(
    detail.data?.workflow.status === 'ENQUEUED' ? (connections?.activeId ?? null) : null,
  )
  const indexRecheck = useIndexRecheck(session.csrfToken)
  useEffect(() => {
    if (search.workflow !== undefined) {
      setFiltersOpen(false)
    }
  }, [search.workflow])
  const { query, loadMore, retry } = useWorkflowList(
    {
      connectionId: connections?.activeId ?? null,
      range: rangeSearch,
      filters,
      list,
      after: search.after ?? null,
      through: search.through ?? null,
    },
    (through) =>
      void navigate({
        to: '/workflows',
        search: (previous) => ({ ...previous, through }),
        replace: true,
      }),
  )
  const { query: facetQuery, retry: retryFacets } = useWorkflowFacets({
    connectionId: connections?.activeId ?? null,
    range: rangeSearch,
    filters,
    search: list.search,
    expand: expanded,
  })
  const pages = query.data?.pages
  const first = pages?.[0]
  const workflows = uniqueById(pages?.flatMap((page) => page.workflows) ?? [])
  const mountedCards = useReleaseOnLeave(workflows.length)
  const [selection, setSelection] = useState<Selection>(emptySelection)
  const [confirming, setConfirming] = useState<{
    action: BulkAction
    request: BulkSelectionRequest
  } | null>(null)
  const bulkOpener = useRef<HTMLButtonElement | null>(null)
  const filterQuery = filterQueryOf(rangeSearch, filters, list.search)
  const activeId = connections?.activeId ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed filter or connection is a different set of workflows
  useEffect(() => {
    setSelection(emptySelection)
    setConfirming(null)
  }, [filterQuery, activeId])
  const toggleRow = useCallback(
    (id: string) => setSelection((current) => toggleId(current, id)),
    [],
  )
  const loadedIds = workflows.map((workflow) => workflow.id)
  const heading = useRef<HTMLHeadingElement>(null)
  const runRegion = useRef<HTMLDivElement>(null)
  const cards = useRef<HTMLUListElement>(null)
  const loadMoreButton = useRef<HTMLButtonElement>(null)
  const loadedBefore = useRef<number | null>(null)
  const removedControl = useRef(false)
  const previous = useRef({ workflow: search.workflow, bulkRun: search.bulkRun })
  useEffect(() => {
    const { workflow, bulkRun } = previous.current
    previous.current = { workflow: search.workflow, bulkRun: search.bulkRun }
    if (!focusIsLost()) {
      return
    }
    if (bulkRun !== search.bulkRun) {
      const target = search.bulkRun === undefined ? heading.current : runRegion.current
      target?.focus()
    } else if (workflow !== undefined && search.workflow === undefined) {
      const card = cards.current?.querySelector<HTMLElement>(
        `[data-workflow-id="${CSS.escape(workflow)}"]`,
      )
      const target = card ?? heading.current
      target?.focus()
    }
  }, [search.workflow, search.bulkRun])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the applied filters and search are the trigger
  useEffect(() => {
    if (removedControl.current) {
      removedControl.current = false
      if (focusIsLost()) {
        heading.current?.focus()
      }
    }
  }, [filterQuery])
  useEffect(() => {
    const before = loadedBefore.current
    if (before === null || mountedCards <= before) {
      return
    }
    loadedBefore.current = null
    if (focusIsLost() || document.activeElement === loadMoreButton.current) {
      cards.current?.querySelectorAll<HTMLElement>('[data-workflow-id]')[before]?.focus()
    }
  }, [mountedCards])
  const loadedSelection = loadedState(selection, loadedIds)
  const failure = query.error instanceof WorkflowListError ? query.error : undefined
  if (query.error !== null && failure === undefined) {
    throw query.error
  }
  const detailError = detail.error instanceof WorkflowListError ? detail.error : null
  if (detail.error !== null && detailError === null) {
    throw detail.error
  }
  const view = search.workflow !== undefined ? 'detail' : filtersOpen ? 'filters' : 'list'
  const limitedBy =
    first?.applied.limitedBy ?? unindexedFields.filter((field) => (filters[field] ?? []).length > 0)
  const liftedBy = first?.applied.liftedBy ?? []
  const bounded = first?.applied.bounded ?? false
  const searchBounded = list.search !== null && (first?.applied.searchBounded ?? false)
  const trigramIndex = first?.applied.trigramIndex ?? null
  const containsLimited = trigramIndex === null ? null : containsLimit(list.search, trigramIndex)
  const scan: ScanBound | null =
    first === undefined
      ? { workflows: null, since: null }
      : first.applied.scanCut === true
        ? { workflows: first.applied.scanRows, since: first.applied.scanSince }
        : null
  const rangeLabel =
    (bounded || searchBounded) && scan !== null
      ? `in the ${scanBoundWords(scan)}`
      : rangeWords(rangeSearch.range)
  const total = first?.total ?? null
  const facets = facetQuery.data?.facets ?? null
  const facetFailure =
    facetQuery.error === null
      ? null
      : facetQuery.error instanceof WorkflowListError
        ? facetQuery.error.message
        : String(facetQuery.error)
  const applications = facetQuery.data?.applications
  const applicationNames = useMemo(
    () =>
      applications?.state === 'ok'
        ? applications.values
            .map((entry) => entry.value)
            .filter((value): value is string => value !== null && value !== '')
        : [],
    [applications],
  )
  let applicationsNote: string | null = null
  if (applications?.state === 'failed') {
    applicationsNote = `The application list could not be read: ${applications.message}`
  } else if (applications?.state === 'ok' && applications.more) {
    applicationsNote = 'More applications exist than are listed; narrow the time range'
  } else if (applications?.state === 'ok' && applications.approximate) {
    applicationsNote = `The list is approximate: it covers only the newest ${applicationScanCap.toLocaleString('en-US')} workflows in the time range`
  }
  usePublishWorkflowScope({
    applications: applicationNames,
    applicationsNote,
    application: search.application ?? '',
    limitedBy,
    containsLimit: containsLimited,
    searchBounded,
    scan,
  })
  if (connections?.activeId == null) {
    return (
      <div className="p-4">
        <ListNoConnection canManage={session.user?.role === 'admin'} />
      </div>
    )
  }
  const role = signedInRole(session.user?.role, 'workflows')
  const schemaVersion = schemaVersionOf(activeGate, 'workflows')
  const canBulk =
    bulkAvailability('cancel', role, schemaVersion).enabled && !query.isPlaceholderData
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4 lg:grid-cols-[14rem_minmax(0,1fr)_24rem]">
      <div className={`${view === 'filters' ? 'block' : 'hidden'} min-w-0 lg:block`}>
        <button
          type="button"
          onClick={() => setFiltersOpen(false)}
          className={`${panelButton} mb-3 lg:hidden`}
        >
          Back to the list
        </button>
        <FacetRail
          facets={facets}
          filters={filters}
          expanded={expanded}
          onToggle={(field, value) =>
            changeFilters((previous) => toggleFilterValue(previous, field, value))
          }
          onExpand={(field) => setExpanded((current) => [...current, field])}
          onCollapse={(field) => setExpanded((current) => current.filter((f) => f !== field))}
          failure={facetFailure}
          onRetry={() => void retryFacets()}
          updating={facetQuery.isPlaceholderData}
          total={total}
          searching={list.search !== null && list.search !== undefined}
        />
      </div>
      <section
        aria-labelledby="workflows-heading"
        data-stale={query.isRefetchError && first !== undefined}
        className={`${view === 'list' ? 'block' : 'hidden'} min-w-0 lg:block`}
      >
        <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <button
            type="button"
            aria-expanded={view === 'filters'}
            onClick={() => setFiltersOpen(true)}
            className={`${panelButton} order-last ml-auto lg:hidden`}
          >
            <ListFilter aria-hidden="true" size={14} /> Filters
          </button>
          <h1
            ref={heading}
            tabIndex={-1}
            id="workflows-heading"
            className="text-[18px] font-semibold"
          >
            Workflows
          </h1>
          <span data-scope={search.application ?? 'all'} className="text-muted">
            {search.application === undefined
              ? 'All applications'
              : `Application ${search.application}`}
          </span>
          {total !== null && (
            <p className="text-muted" data-total={formatTotal(total)}>
              <span className="font-mono text-ink">{formatTotal(total)}</span>{' '}
              {total.count === 1 && !total.capped ? 'workflow' : 'workflows'} {rangeLabel}
            </p>
          )}
          {query.isFetching && first !== undefined && (
            <span role="status" className="flex items-center gap-1 text-[12px] text-muted">
              <LoaderCircle aria-hidden="true" size={12} className="spin" /> Refreshing
            </span>
          )}
          {(search.after !== undefined || search.through !== undefined) && (
            <Link
              to="/workflows"
              search={(previous) => ({ ...previous, after: undefined, through: undefined })}
              className={`ml-auto text-accent underline ${tapLink}`}
            >
              Back to the newest
            </Link>
          )}
        </div>
        <CreateActions
          role={role}
          schemaVersion={schemaVersion}
          csrfToken={session.csrfToken}
          connectionId={activeId}
        />
        {search.bulkRun !== undefined && (
          <div ref={runRegion} tabIndex={-1} className="outline-none">
            <BulkProgress
              key={search.bulkRun}
              runId={search.bulkRun}
              csrfToken={session.csrfToken}
              onDismiss={() =>
                void navigate({
                  to: '/workflows',
                  search: (previous) => ({ ...previous, bulkRun: undefined }),
                })
              }
            />
          </div>
        )}
        <ListControls
          search={list.search}
          sort={list.sort}
          onSearch={(text, mode) =>
            changeFilters((previous) => setSearch(previous, text, mode, trigramIndex))
          }
          onSort={(field, direction) => changeFilters(() => setSort(field, direction))}
        />
        <ListOrderNotices
          sort={list.sort === null ? null : (first?.applied.sort ?? null)}
          containsLimit={containsLimited}
          searchBounded={searchBounded}
          scan={scan}
        />
        <IndexLimitNotice
          limitedBy={limitedBy}
          liftedBy={liftedBy}
          bounded={bounded}
          scan={scan}
          onRecheck={indexRecheck.recheck}
          rechecking={indexRecheck.rechecking}
          recheckError={indexRecheck.recheckError}
        />
        <ActiveFilters
          filters={filters}
          onRemove={(field, value) => {
            removedControl.current = true
            changeFilters((previous) => removeFilterValue(previous, field, value))
          }}
          onClear={() => {
            removedControl.current = true
            changeFilters(() => clearFilters())
          }}
        />
        {query.isRefetchError && failure !== undefined && first !== undefined && (
          <StaleBanner error={failure} updatedAt={query.dataUpdatedAt} onRetry={retry} />
        )}
        {query.isPending && failure === undefined && <ListLoading />}
        {failure !== undefined && first === undefined && (
          <ListError error={failure} onRetry={retry} />
        )}
        {first !== undefined && workflows.length === 0 && (
          <ListEmpty
            rangeLabel={rangeLabel}
            wider={rangeSearch.range !== '7d' && scan === null}
            filters={filters}
            onClear={() => {
              removedControl.current = true
              changeFilters(() => clearFilters())
            }}
            search={list.search}
            onClearSearch={() => {
              removedControl.current = true
              changeFilters((previous) => setSearch(previous, '', 'prefix', trigramIndex))
            }}
          />
        )}
        {first !== undefined && workflows.length > 0 && (
          <>
            <BulkBar
              role={role}
              schemaVersion={schemaVersion}
              selection={selection}
              loadedCount={workflows.length}
              loadedState={loadedSelection}
              busy={confirming !== null}
              onToggleLoaded={() =>
                setSelection((current) =>
                  loadedSelection === 'all'
                    ? emptySelection
                    : selectLoaded(current.allMatching ? emptySelection : current, loadedIds),
                )
              }
              onSelectAllMatching={() => setSelection(selectAllMatching())}
              onClear={() => setSelection(emptySelection)}
              onStart={(action, opener) => {
                bulkOpener.current = opener
                setConfirming({
                  action,
                  request: selection.allMatching
                    ? { kind: 'filter', query: filterQuery }
                    : { kind: 'ids', ids: [...selection.ids] },
                })
              }}
            />
            {confirming !== null && hasSelection(selection) && (
              <BulkConfirm
                action={confirming.action}
                selection={confirming.request}
                csrfToken={session.csrfToken}
                onClose={() => {
                  setConfirming(null)
                  bulkOpener.current?.focus()
                }}
                onOpenRun={(runId) => {
                  setConfirming(null)
                  void navigate({
                    to: '/workflows',
                    search: (previous) => ({ ...previous, bulkRun: runId }),
                  })
                }}
                onStarted={(run) => {
                  setConfirming(null)
                  setSelection(emptySelection)
                  void navigate({
                    to: '/workflows',
                    search: (previous) => ({ ...previous, bulkRun: run.id }),
                  })
                }}
              />
            )}
            <ul
              ref={cards}
              className="grid gap-2"
              aria-label={
                list.sort === null
                  ? 'Workflows, newest first'
                  : `Workflows, sorted by ${sortLabels[list.sort.field].toLowerCase()}`
              }
            >
              {workflows.slice(0, mountedCards).map((workflow) => (
                <WorkflowCard
                  key={workflow.id}
                  workflow={workflow}
                  asOfMs={first.asOfMs}
                  selected={workflow.id === search.workflow}
                  checked={selection.allMatching || selection.ids.has(workflow.id)}
                  selectDisabled={!canBulk || selection.allMatching}
                  onToggle={toggleRow}
                />
              ))}
            </ul>
            {query.isFetchNextPageError && failure !== undefined && (
              <LoadMoreFailed error={failure} onRetry={() => void loadMore()} />
            )}
            {query.hasNextPage && (
              <button
                ref={loadMoreButton}
                type="button"
                disabled={query.isFetchingNextPage}
                onClick={() => {
                  loadedBefore.current = workflows.length
                  void loadMore()
                }}
                className="mt-3 inline-flex items-center gap-2 rounded-ui border border-line bg-surface px-3 py-[6px] hover:bg-surface-2 disabled:opacity-60"
              >
                {query.isFetchingNextPage && (
                  <LoaderCircle aria-hidden="true" size={14} className="spin" />
                )}
                Load more
              </button>
            )}
            {!query.hasNextPage && (
              <p className="mt-3 text-muted">
                {list.sort === null
                  ? `That is every workflow ${rangeLabel}.`
                  : 'That is every workflow in the sorted window.'}
              </p>
            )}
          </>
        )}
      </section>
      <div className={`${view === 'detail' ? 'block' : 'hidden'} min-w-0 lg:block`}>
        <DetailPane
          connectionId={connections?.activeId ?? null}
          id={search.workflow}
          workflow={detail.data?.workflow}
          error={detailError}
          updatedAt={detail.dataUpdatedAt}
          asOfMs={detail.data?.asOfMs ?? 0}
          actorRole={signedInRole(session.user?.role, 'workflows')}
          schemaVersion={schemaVersionOf(activeGate, 'workflows')}
          csrfToken={session.csrfToken}
          executors={{
            view: executors.query.data,
            error: executors.query.error === null ? null : executors.query.error.message,
          }}
          onClose={() =>
            void navigate({
              to: '/workflows',
              search: (previous) => ({ ...previous, workflow: undefined }),
            })
          }
          onRetry={() => void retryDetail()}
        />
      </div>
    </div>
  )
}
