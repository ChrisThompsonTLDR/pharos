import { createFileRoute, useRouteContext } from '@tanstack/react-router'
import { LoaderCircle } from 'lucide-react'
import {
  SchedulesEmpty,
  SchedulesError,
  SchedulesLoading,
  SchedulesNoConnection,
  SchedulesStale,
} from '../components/schedules/ScheduleStates'
import { ScheduleWorkspace } from '../components/schedules/ScheduleWorkspace'
import { ScheduleListError } from '../schedules/client'
import { useSchedules } from '../schedules/useSchedules'
import { type Role, roles } from '../server/auth/policy'

function signedInRole(value: string | undefined): Role {
  const found = roles.find((role) => role === value)
  if (found === undefined) {
    throw new Error(`the schedules screen was reached without a signed-in role (got ${value})`)
  }
  return found
}

export const Route = createFileRoute('/schedules')({
  component: SchedulesScreen,
})

function SchedulesScreen() {
  const { connections, session } = useRouteContext({ from: '__root__' })
  const activeId = connections?.activeId ?? null
  const { query, retry } = useSchedules(activeId)
  const failure = query.error instanceof ScheduleListError ? query.error : undefined
  if (query.error !== null && failure === undefined) {
    throw query.error
  }
  if (activeId === null) {
    return (
      <div className="p-4">
        <SchedulesNoConnection canManage={session.user?.role === 'admin'} />
      </div>
    )
  }
  const data = query.data
  return (
    <section aria-labelledby="schedules-heading" className="p-4" data-stale={query.isRefetchError}>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 id="schedules-heading" className="text-[18px] font-semibold">
          Schedules
        </h1>
        {data !== undefined && (
          <p className="text-muted" data-total={data.schedules.length}>
            <span className="font-mono text-ink">
              {data.schedules.length}
              {data.capped ? '+' : ''}
            </span>{' '}
            {data.schedules.length === 1 && !data.capped ? 'schedule' : 'schedules'}
          </p>
        )}
        {query.isFetching && data !== undefined && (
          <span role="status" className="flex items-center gap-1 text-[12px] text-muted">
            <LoaderCircle aria-hidden="true" size={12} className="spin" /> Refreshing
          </span>
        )}
      </div>
      {query.isRefetchError && failure !== undefined && data !== undefined && (
        <SchedulesStale error={failure} updatedAt={query.dataUpdatedAt} onRetry={retry} />
      )}
      {query.isPending && failure === undefined && <SchedulesLoading />}
      {failure !== undefined && data === undefined && (
        <SchedulesError error={failure} onRetry={retry} />
      )}
      {data !== undefined && (
        <>
          <ScheduleWorkspace
            schedules={data.schedules}
            role={signedInRole(session.user?.role)}
            schemaVersion={data.schemaVersion}
            csrfToken={session.csrfToken}
            empty={<SchedulesEmpty />}
          />
          {data.capped && data.schedules.length > 0 && (
            <p className="mt-3 text-muted" data-state="capped">
              Only the first {data.schedules.length} schedules by name are shown.
            </p>
          )}
        </>
      )}
    </section>
  )
}
