import { Link } from '@tanstack/react-router'
import { CircleCheck } from 'lucide-react'
import { useExecutors } from '../../executors/useExecutors'
import { clearFilters } from '../../workflows/filterSearch'
import { tapLink } from '../responsive/touch'
import { EnqueuedHint } from './EnqueuedHint'
import type { Forked } from './ForkConfirm'

export function searchForNewWorkflow(
  previous: Record<string, unknown>,
  newWorkflowId: string,
): Record<string, unknown> {
  return { ...previous, ...clearFilters(), workflow: newWorkflowId }
}

export function ForkedNotice({
  forked,
  connectionId,
}: {
  forked: Forked
  connectionId: string | null
}) {
  const executors = useExecutors(connectionId)
  return (
    <div data-action-done data-forked={forked.newWorkflowId} className="mt-2">
      <p role="status" className="flex items-start gap-[6px] font-semibold text-ok">
        <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
        <span className="min-w-0 break-words">{forked.message}</span>
      </p>
      <p className="mt-1">
        New workflow:{' '}
        <Link
          to="/workflows"
          search={(previous) => searchForNewWorkflow(previous, forked.newWorkflowId)}
          data-fork-link
          className={`break-all font-mono text-accent underline ${tapLink}`}
        >
          {forked.newWorkflowId}
        </Link>
      </p>
      <EnqueuedHint
        executors={{
          view: executors.query.data,
          error: executors.query.error === null ? null : executors.query.error.message,
        }}
        workflow={{
          applicationName: forked.applicationName,
          applicationVersion: forked.applicationVersion,
        }}
      />
    </div>
  )
}
