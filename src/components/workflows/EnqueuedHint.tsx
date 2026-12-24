import { CircleAlert } from 'lucide-react'
import { executorHintFor } from '../../executors/hint'
import type { ExecutorsView, WorkflowDetail } from '../../server/dbos/read'
import { ExecutorHint } from '../executors/ExecutorHint'

export type ExecutorsLookup = { view: ExecutorsView | undefined; error: string | null }

type Props = {
  executors: ExecutorsLookup
  workflow: Pick<WorkflowDetail, 'applicationName' | 'applicationVersion'>
}

export function EnqueuedHint({ executors, workflow }: Props) {
  if (executors.error !== null) {
    return (
      <p
        role="status"
        data-executor-hint="unknown"
        className="mt-3 flex items-start gap-2 rounded-ui border border-line px-3 py-2"
      >
        <CircleAlert aria-hidden="true" size={16} className="mt-[2px] shrink-0" />
        <span>{`Whether an executor of this application version is running could not be checked: ${executors.error}`}</span>
      </p>
    )
  }
  if (executors.view !== undefined) {
    return (
      <div className="mt-3" data-slot="enqueued-hint">
        <ExecutorHint
          hint={executorHintFor(executors.view, {
            applicationName: workflow.applicationName,
            applicationVersion: workflow.applicationVersion,
          })}
        />
      </div>
    )
  }
  return null
}
