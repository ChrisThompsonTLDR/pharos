import { LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import type { PayloadPart } from '../../server/dbos/payload'
import type { WorkflowDetail } from '../../server/dbos/read'
import { WorkflowListError } from '../../workflows/client'
import { describeError } from '../../workflows/errorView'
import { emptyOutputWords } from '../../workflows/payloadView'
import { usePayloadBody, useWorkflowPayloads } from '../../workflows/useWorkflowPayloads'
import { ErrorText } from './ErrorText'
import { ListError, StaleBanner } from './ListStates'
import { PayloadSection } from './PayloadSection'

const failedStatuses = new Set(['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'])

function asListError(error: Error): WorkflowListError {
  if (error instanceof WorkflowListError) {
    return error
  }
  throw error
}

function Side({
  connectionId,
  workflowId,
  side,
  title,
  part,
  emptyWords,
  limits,
}: {
  connectionId: string | null
  workflowId: string
  side: 'input' | 'output'
  title: string
  part: PayloadPart
  emptyWords: string
  limits: { inlineLimitBytes: number; loadLimitBytes: number }
}) {
  const [requested, setRequested] = useState(false)
  const body = usePayloadBody(connectionId, workflowId, side, requested)
  const loadedPart = body.data?.body.part
  if (body.error !== null) {
    return (
      <section data-payload={side} aria-label={title} className="mt-3">
        <h3 className="font-semibold">{title}</h3>
        <div className="mt-1">
          <ListError error={asListError(body.error)} onRetry={() => void body.refetch()} />
        </div>
      </section>
    )
  }
  return (
    <PayloadSection
      side={side}
      title={title}
      part={loadedPart ?? part}
      emptyWords={emptyWords}
      load={{
        state: requested ? 'loading' : 'idle',
        limitBytes: limits.loadLimitBytes,
        inlineLimitBytes: limits.inlineLimitBytes,
        onLoad: () => setRequested(true),
      }}
    />
  )
}

export function PayloadPanel({
  connectionId,
  workflow,
}: {
  connectionId: string | null
  workflow: WorkflowDetail
}) {
  const payloads = useWorkflowPayloads(connectionId, workflow.id, workflow.status)
  if (payloads.error !== null && payloads.data === undefined) {
    return <ListError error={asListError(payloads.error)} onRetry={() => void payloads.refetch()} />
  }
  if (payloads.data === undefined) {
    return (
      <p role="status" className="flex items-center gap-2 text-muted">
        <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading input and output
      </p>
    )
  }
  const { payloads: stored, inlineLimitBytes, loadLimitBytes } = payloads.data
  const limits = { inlineLimitBytes, loadLimitBytes }
  return (
    <div data-slot="payloads">
      {payloads.error !== null && (
        <StaleBanner
          error={asListError(payloads.error)}
          updatedAt={payloads.dataUpdatedAt}
          onRetry={() => void payloads.refetch()}
          what="detail"
        />
      )}
      <Side
        key={`${workflow.id}-input`}
        connectionId={connectionId}
        workflowId={workflow.id}
        side="input"
        title="Input"
        part={stored.input}
        emptyWords="No input is stored for this workflow."
        limits={limits}
      />
      <Side
        key={`${workflow.id}-output`}
        connectionId={connectionId}
        workflowId={workflow.id}
        side="output"
        title="Output"
        part={stored.output}
        emptyWords={emptyOutputWords(workflow.status)}
        limits={limits}
      />
      {failedStatuses.has(workflow.status) && (
        <section data-payload="error" aria-label="Error" className="mt-3">
          <h3 className="font-semibold">Error</h3>
          <div className="mt-1">
            <ErrorText
              view={describeError(workflow)}
              messageAttribute="data-payload-error-message"
            />
          </div>
        </section>
      )}
    </div>
  )
}
