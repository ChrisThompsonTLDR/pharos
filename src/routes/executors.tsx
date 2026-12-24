import { createFileRoute, useRouteContext } from '@tanstack/react-router'
import { LoaderCircle, Server } from 'lucide-react'
import {
  ExecutorsEmpty,
  ExecutorsNotice,
  ExecutorsTable,
} from '../components/executors/ExecutorsView'
import { TABS } from '../components/shell/tabs'
import { ListError, ListNoConnection, StaleBanner } from '../components/workflows/ListStates'
import { windowWords } from '../executors/hint'
import { useExecutors } from '../executors/useExecutors'
import { WorkflowListError } from '../workflows/client'

const tab = TABS.find((candidate) => candidate.to === '/executors')
if (!tab) throw new Error('No shell tab is defined for /executors')

export const Route = createFileRoute('/executors')({
  component: ExecutorsScreen,
})

function ExecutorsScreen() {
  const { connections, session } = useRouteContext({ from: '__root__' })
  const { query, retry } = useExecutors(connections?.activeId ?? null)
  const failure = query.error instanceof WorkflowListError ? query.error : undefined
  if (query.error !== null && failure === undefined) {
    throw query.error
  }
  if (connections?.activeId == null) {
    return (
      <div className="p-4">
        <ListNoConnection canManage={session.user?.role === 'admin'} />
      </div>
    )
  }
  const view = query.data
  return (
    <section
      aria-labelledby="executors-heading"
      data-stale={query.isRefetchError && view !== undefined}
      className="p-4"
    >
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 id="executors-heading" className="flex items-center gap-2 text-[18px] font-semibold">
          <Server aria-hidden="true" size={18} /> Executors
        </h1>
        {query.isFetching && view !== undefined && (
          <span role="status" className="flex items-center gap-1 text-[12px] text-muted">
            <LoaderCircle aria-hidden="true" size={12} className="spin" /> Refreshing
          </span>
        )}
      </div>
      {view !== undefined && <ExecutorsNotice windowMs={view.windowMs} />}
      {query.isRefetchError && failure !== undefined && view !== undefined && (
        <StaleBanner error={failure} updatedAt={query.dataUpdatedAt} onRetry={retry} />
      )}
      {query.isPending && failure === undefined && (
        <p role="status" data-state="loading" className="flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading executors
        </p>
      )}
      {failure !== undefined && view === undefined && <ListError error={failure} onRetry={retry} />}
      {view?.truncated && (
        <p data-executors-truncated className="mb-3 text-warn">
          The newest {view.scanCap.toLocaleString('en-US')} workflows of the{' '}
          {windowWords(view.windowMs)} were read and older ones were left out, so an executor may be
          missing from this list.
        </p>
      )}
      {view !== undefined && view.executors.length === 0 && (
        <ExecutorsEmpty windowMs={view.windowMs} />
      )}
      {view !== undefined && view.executors.length > 0 && (
        <ExecutorsTable executors={view.executors} asOfMs={view.asOfMs} windowMs={view.windowMs} />
      )}
    </section>
  )
}
