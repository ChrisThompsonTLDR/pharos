import type { ScheduleActionName } from '../server/actions/scheduleRules'
import type { ScheduleContextView, ScheduleOutcome } from '../server/actions/schedules'
import { postHeaders, send } from '../workflows/actions'

export type { ScheduleContextView, ScheduleOutcome }

export type ContextQuery = {
  name?: string
  applications?: boolean
  range?: { start: string; end: string }
}

export async function fetchScheduleContext(
  query: ContextQuery,
  signal: AbortSignal,
): Promise<ScheduleContextView> {
  const params = new URLSearchParams()
  if (query.name !== undefined) {
    params.set('name', query.name)
  }
  if (query.applications === true) {
    params.set('applications', '1')
  }
  if (query.range !== undefined) {
    params.set('start', query.range.start)
    params.set('end', query.range.end)
  }
  const response = await send(() =>
    fetch(`/api/schedule-actions/context?${params}`, {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as ScheduleContextView
}

export async function postScheduleAction(
  action: ScheduleActionName,
  csrfToken: string | null,
  request: Record<string, unknown>,
): Promise<ScheduleOutcome> {
  const response = await send(() =>
    fetch(`/api/schedule-actions/${action}`, {
      method: 'POST',
      headers: postHeaders(csrfToken),
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as ScheduleOutcome
}
