import { Link } from '@tanstack/react-router'
import { CircleHelp } from 'lucide-react'
import { memo } from 'react'
import type { WorkflowSummary } from '../../server/dbos/read'
import { formatAge, formatWorkflowDuration } from '../../workflows/format'
import type { BarKind } from '../bars/fills'
import { StatusBadge } from '../status/StatusBadge'
import { STATUS_META, type WorkflowStatus } from '../status/statuses'
import { Untrusted } from '../Untrusted'
import { StepBars } from './StepBars'

export function isWorkflowStatus(status: string): status is WorkflowStatus {
  return Object.hasOwn(STATUS_META, status)
}

export function StatusLabel({ status }: { status: string }) {
  if (isWorkflowStatus(status)) {
    return <StatusBadge status={status} />
  }
  return (
    <span
      data-status={status}
      className="inline-flex items-center gap-[4px] whitespace-nowrap rounded-[4px] border border-current px-[6px] text-[12px] leading-[20px] font-semibold text-idle"
    >
      <CircleHelp aria-hidden="true" size={14} />
      <span>{status}</span>
    </span>
  )
}

const noStepsBar: Record<string, BarKind> = {
  ENQUEUED: 'waiting',
  DELAYED: 'waiting',
  CANCELLED: 'cancelled',
}

// Every prop is a primitive, a loaded row or a handler that is stable across renders, so a card whose own data did not change is skipped when the list re-renders (a release on leave re-renders the list once per frame, and a new object per card defeats that).
export const WorkflowCard = memo(function WorkflowCard({
  workflow,
  asOfMs,
  selected,
  checked,
  selectDisabled,
  onToggle,
}: {
  workflow: WorkflowSummary
  asOfMs: number
  selected: boolean
  checked?: boolean
  selectDisabled?: boolean
  onToggle?: (id: string) => void
}) {
  return (
    <li className="flex items-start gap-2">
      {checked !== undefined && (
        <label
          data-select-hit
          className="mt-[6px] flex shrink-0 lg:size-[32px] cursor-pointer items-center justify-center"
        >
          <input
            type="checkbox"
            data-select-workflow={workflow.id}
            aria-label={`Select workflow ${workflow.id}`}
            checked={checked}
            disabled={selectDisabled === true}
            onChange={() => onToggle?.(workflow.id)}
            className="size-[18px]"
          />
        </label>
      )}
      <Link
        to="/workflows"
        search={(previous) => ({ ...previous, workflow: workflow.id })}
        data-selected={selected}
        data-workflow-id={workflow.id}
        className={`block min-w-0 flex-1 rounded-ui border bg-surface px-3 py-[10px] hover:bg-surface-2 ${
          selected ? 'border-accent ring-2 ring-accent' : 'border-line'
        }`}
      >
        <span className="flex items-center gap-2">
          <StatusLabel status={workflow.status} />
          <span className="min-w-0 truncate font-medium">
            <Untrusted text={workflow.name} />
          </span>
          <span className="ml-auto whitespace-nowrap text-[12px] text-muted">
            {formatAge(asOfMs - workflow.createdAt)}
          </span>
        </span>
        <span className="mt-[6px] flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
          <span className="font-mono">
            <Untrusted text={workflow.id} />
          </span>
          {workflow.queue !== null && (
            <span>
              queue <Untrusted text={workflow.queue} />
            </span>
          )}
          {workflow.applicationVersion !== null && (
            <span className="font-mono">{workflow.applicationVersion}</span>
          )}
          <span className="ml-auto flex items-center gap-3">
            <StepBars bars={workflow.bars} fallback={noStepsBar[workflow.status] ?? null} />
            <span className="whitespace-nowrap font-mono text-ink">
              {formatWorkflowDuration(workflow, asOfMs)}
            </span>
          </span>
        </span>
      </Link>
    </li>
  )
})
