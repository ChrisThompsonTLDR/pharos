import {
  CircleCheck,
  CirclePause,
  CirclePlay,
  CircleQuestionMark,
  History,
  Pencil,
  Play,
  Trash2,
} from 'lucide-react'
import { memo, useId, useMemo } from 'react'
import type { ScheduleListResponse } from '../../schedules/client'
import {
  scheduleAvailability,
  scheduleRoleRefusal,
  scheduleSchemaRefusal,
} from '../../server/actions/scheduleRules'
import type { Role } from '../../server/auth/policy'
import type { ContextFormat } from '../../server/dbos/scheduleContext'
import { useReleaseOnLeave } from '../../workflows/releaseOnLeave'
import { gridTable } from '../responsive/cardTable'
import { Untrusted } from '../Untrusted'
import { buttonClass } from '../workflows/actionStyles'

type Schedule = ScheduleListResponse['schedules'][number]

export type RowAction = 'pause' | 'resume' | 'trigger' | 'backfill' | 'update' | 'delete'

const stateMeta: Record<string, { icon: typeof CircleCheck; label: string; textClass: string }> = {
  ACTIVE: { icon: CircleCheck, label: 'ACTIVE', textClass: 'text-ok' },
  PAUSED: { icon: CirclePause, label: 'PAUSED', textClass: 'text-warn' },
}

export const contextFormatLabels: Record<ContextFormat, string> = {
  pickle: 'Pickle (Python), not decoded',
  superjson: 'JSON text (superjson)',
  json: 'JSON text',
  unrecognized: 'Unrecognized text',
  empty: 'Empty',
}

const bytes = new Intl.NumberFormat('en-US')

export function ScheduleState({ status }: { status: string }) {
  const meta = stateMeta[status] ?? {
    icon: CircleQuestionMark,
    label: status,
    textClass: 'text-idle',
  }
  const Icon = meta.icon
  return (
    <span
      data-schedule-state={status}
      className={`inline-flex items-center gap-[4px] whitespace-nowrap rounded-[4px] border border-current px-[6px] text-[12px] leading-[20px] font-semibold ${meta.textClass}`}
    >
      <Icon aria-hidden="true" size={14} />
      <span>{meta.label}</span>
    </span>
  )
}

const head = 'whitespace-nowrap px-3 py-2 text-left text-[12px] font-semibold text-muted'
const cell = `px-3 py-2 align-top ${gridTable.cell}`

const icons = {
  pause: CirclePause,
  resume: CirclePlay,
  trigger: Play,
  backfill: History,
  update: Pencil,
  delete: Trash2,
}
const labels: Record<RowAction, string> = {
  pause: 'Pause',
  resume: 'Resume',
  trigger: 'Trigger',
  backfill: 'Backfill',
  update: 'Edit',
  delete: 'Delete',
}

export type ReasonGroup = { actions: RowAction[]; summary: string; detail: string | null }

function joinNames(names: string[]): string {
  if (names.length <= 1) {
    return names.join('')
  }
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

export function groupReasons(refused: { action: RowAction; reason: string }[]): ReasonGroup[] {
  const byText = new Map<string, { actions: RowAction[]; refusal: boolean }>()
  for (const { action, reason } of refused) {
    const prefix = `${labels[action]} is refused: `
    const refusal = reason.startsWith(prefix)
    const key = refusal ? reason.slice(prefix.length) : reason
    const found = byText.get(key)
    if (found === undefined) {
      byText.set(key, { actions: [action], refusal })
    } else {
      found.actions.push(action)
    }
  }
  return [...byText].map(([text, { actions, refusal }]) => {
    if (!refusal) {
      return { actions, summary: text, detail: null }
    }
    const names = joinNames(actions.map((action) => labels[action]))
    return {
      actions,
      summary: `${names} ${actions.length === 1 ? 'is' : 'are'} refused`,
      detail: text.charAt(0).toUpperCase() + text.slice(1),
    }
  })
}

type Controls = {
  role: Role
  schemaVersion: number
  onOpen: (action: RowAction, name: string, button: HTMLButtonElement) => void
}

export function tableReasons(
  role: Role,
  schemaVersion: number,
): Partial<Record<RowAction, string>> {
  const found: Partial<Record<RowAction, string>> = {}
  for (const action of Object.keys(labels) as RowAction[]) {
    const reason = scheduleRoleRefusal(action, role) ?? scheduleSchemaRefusal(schemaVersion)
    if (reason !== null) {
      found[action] = reason
    }
  }
  return found
}

function sharedAnchor(shared: Partial<Record<RowAction, string>>, action: RowAction): RowAction {
  const text = shared[action]
  return (Object.keys(shared) as RowAction[]).find((other) => shared[other] === text) ?? action
}

function sharedGroups(shared: Partial<Record<RowAction, string>>) {
  const groups = new Map<string, RowAction[]>()
  for (const [action, reason] of Object.entries(shared) as [RowAction, string][]) {
    groups.set(reason, [...(groups.get(reason) ?? []), action])
  }
  return [...groups].map(([reason, actions]) => ({ reason, actions }))
}

type RowProps = {
  schedule: Schedule
  role: Role
  schemaVersion: number
  reasonBase: string
  shared: Partial<Record<RowAction, string>>
  onOpen: Controls['onOpen']
}

const RowActions = memo(function RowActions({
  schedule,
  role,
  schemaVersion,
  reasonBase,
  shared,
  onOpen,
}: RowProps) {
  const reasonId = useId()
  const toggle: RowAction = schedule.status === 'ACTIVE' ? 'pause' : 'resume'
  const offered: RowAction[] = [toggle, 'trigger', 'backfill', 'update', 'delete']
  const states = offered.map((action) => {
    const state = scheduleAvailability(action, role, schemaVersion, schedule)
    return { action, state, own: !state.enabled && shared[action] === undefined }
  })
  const groups = groupReasons(
    states.flatMap(({ action, state, own }) =>
      own && !state.enabled ? [{ action, reason: state.reason }] : [],
    ),
  )
  const groupOf = (action: RowAction) =>
    groups.find((group) => group.actions.includes(action))?.actions[0]
  return (
    <div data-row-actions>
      <ul className="flex flex-wrap gap-[6px] max-sm:justify-end">
        {states.map(({ action, state, own }) => {
          const Icon = icons[action]
          return (
            <li key={action}>
              <button
                type="button"
                data-schedule-action={action}
                data-available={state.enabled}
                disabled={!state.enabled}
                aria-describedby={
                  state.enabled
                    ? undefined
                    : own
                      ? `${reasonId}-${groupOf(action)}`
                      : `${reasonBase}-${sharedAnchor(shared, action)}`
                }
                aria-label={`${labels[action]} ${schedule.name}`}
                onClick={(event) => onOpen(action, schedule.name, event.currentTarget)}
                className={buttonClass}
              >
                <Icon aria-hidden="true" size={14} /> {labels[action]}
              </button>
            </li>
          )
        })}
      </ul>
      {groups.length > 0 && (
        <ul className="mt-[4px] max-w-[28rem] text-[12px] text-muted">
          {groups.map((group) => (
            <li key={group.actions.join(' ')} data-reason={group.actions.join(' ')}>
              {group.detail === null ? (
                <span id={`${reasonId}-${group.actions[0]}`}>{group.summary}</span>
              ) : (
                <details id={`${reasonId}-${group.actions[0]}`}>
                  <summary className="cursor-pointer">{group.summary}: why</summary>
                  <p className="mt-[2px]">{group.detail}</p>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
})

const ScheduleRow = memo(function ScheduleRow({
  schedule,
  role,
  schemaVersion,
  reasonBase,
  shared,
  onOpen,
}: RowProps) {
  return (
    <tr
      data-schedule-name={schedule.name}
      className={`border-b border-line last:border-b-0 ${gridTable.row}`}
    >
      <th
        scope="row"
        className={`px-3 py-2 align-top text-left font-mono font-semibold ${gridTable.title}`}
        title={schedule.name}
      >
        <Untrusted text={schedule.name} />
      </th>
      <td
        className={`${cell} ${gridTable.wrap} font-mono`}
        data-label="Workflow"
        title={schedule.workflow}
      >
        <Untrusted text={schedule.workflow} />
      </td>
      <td className={`${cell} whitespace-nowrap font-mono`} data-column="cron" data-label="Cron">
        {schedule.cron}
      </td>
      <td className={cell} data-label="State">
        <ScheduleState status={schedule.status} />
      </td>
      <td
        className={`${cell} ${gridTable.wrap} font-mono`}
        data-column="queue"
        data-label="Queue"
        title={schedule.queue ?? undefined}
      >
        {schedule.queue === null ? (
          <span className="text-muted">none</span>
        ) : (
          <Untrusted text={schedule.queue} />
        )}
      </td>
      <td
        className={cell}
        data-column="context-format"
        data-label="Context format"
        data-format={schedule.context.format}
      >
        {contextFormatLabels[schedule.context.format]}
      </td>
      <td
        className={`${cell} whitespace-nowrap text-right font-mono`}
        data-column="context-size"
        data-label="Context size"
      >
        {`${bytes.format(schedule.context.bytes)} bytes`}
      </td>
      <td className={cell} data-column="actions" data-label="Actions">
        <RowActions
          schedule={schedule}
          role={role}
          schemaVersion={schemaVersion}
          reasonBase={reasonBase}
          shared={shared}
          onOpen={onOpen}
        />
      </td>
    </tr>
  )
})

export const ScheduleTable = memo(function ScheduleTable({
  schedules,
  controls,
}: {
  schedules: readonly Schedule[]
  controls: Controls
}) {
  const mounted = useReleaseOnLeave(schedules.length)
  const reasonBase = useId()
  const shared = useMemo(
    () => tableReasons(controls.role, controls.schemaVersion),
    [controls.role, controls.schemaVersion],
  )
  const sharedList = useMemo(() => sharedGroups(shared), [shared])
  return (
    <div>
      {sharedList.length > 0 && (
        <ul data-table-reasons className="mb-2 text-[12px] text-muted">
          {sharedList.map(({ reason, actions }) => (
            <li
              key={actions.join(' ')}
              id={`${reasonBase}-${actions[0]}`}
              data-table-reason={actions.join(' ')}
            >
              {reason}
            </li>
          ))}
        </ul>
      )}
      <div className="overflow-x-auto rounded-ui border border-line bg-surface">
        <table className={`w-full text-[13px] ${gridTable.table}`} aria-label="Schedules">
          <thead className={gridTable.head}>
            <tr className={`border-b border-line ${gridTable.headRow}`}>
              <th scope="col" className={head}>
                Name
              </th>
              <th scope="col" className={head}>
                Workflow
              </th>
              <th scope="col" className={head}>
                Cron
              </th>
              <th scope="col" className={head}>
                State
              </th>
              <th scope="col" className={head}>
                Queue
              </th>
              <th scope="col" className={head}>
                Context format
              </th>
              <th scope="col" className={`${head} text-right`}>
                Context size
              </th>
              <th scope="col" className={head}>
                Actions
              </th>
            </tr>
          </thead>
          <tbody className={gridTable.body}>
            {schedules.slice(0, mounted).map((schedule) => (
              <ScheduleRow
                key={schedule.name}
                schedule={schedule}
                role={controls.role}
                schemaVersion={controls.schemaVersion}
                reasonBase={reasonBase}
                shared={shared}
                onOpen={controls.onOpen}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
})
