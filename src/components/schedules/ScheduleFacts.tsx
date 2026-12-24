import type { ScheduleSummary } from '../../server/dbos/read'
import { escapeInvisible } from '../../untrusted/escapeInvisible'
import { contextFormatLabels } from './ScheduleTable'

const bytes = new Intl.NumberFormat('en-US')

export function ScheduleFacts({
  schedule,
  timeZone,
}: {
  schedule: ScheduleSummary
  timeZone: string | null
}) {
  const rows: [string, string, string][] = [
    ['workflow', 'Workflow', escapeInvisible(schedule.workflow)],
    ['cron', 'Cron', schedule.cron],
    [
      'timezone',
      'Cron time zone',
      schedule.timezone ??
        (timeZone === null
          ? 'none stored'
          : `none stored, so ${timeZone}, the time zone of this app server`),
    ],
    ['state', 'State', schedule.status],
    [
      'queue',
      'Queue',
      schedule.queue === null ? 'none (the internal queue)' : escapeInvisible(schedule.queue),
    ],
    [
      'application',
      'Application',
      schedule.application === null ? 'none (unclaimed)' : escapeInvisible(schedule.application),
    ],
    [
      'context',
      'Context',
      `${contextFormatLabels[schedule.context.format]}, ${bytes.format(schedule.context.bytes)} bytes`,
    ],
  ]
  return (
    <dl data-schedule-facts className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-[2px]">
      {rows.map(([key, term, value]) => (
        <div key={key} className="contents" data-fact={key}>
          <dt className="text-muted">{term}</dt>
          <dd className="min-w-0 break-words font-mono">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
