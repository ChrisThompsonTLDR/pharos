import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, LoaderCircle, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { depthText } from '../../queues/format'
import { queuesKey } from '../../queues/useQueues'
import { escapeInvisible } from '../../untrusted/escapeInvisible'
import {
  ActionError,
  type DeleteQueueOutcome,
  type DeleteQueueScopeView,
  fetchDeleteQueueScope,
  postDeleteQueue,
} from '../../workflows/actions'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass } from '../workflows/actionStyles'

type Step =
  | { step: 'loading' }
  | { step: 'confirm'; scope: DeleteQueueScopeView }
  | { step: 'submitting'; scope: DeleteQueueScopeView }
  | { step: 'failed'; message: string; scope: DeleteQueueScopeView | null }

type Props = {
  name: string
  csrfToken: string | null
  connectionId: string
  onClose: () => void
  onDone: (outcome: DeleteQueueOutcome) => void
}

export function waitingWords(scope: DeleteQueueScopeView): string {
  if (scope.capped) {
    return `more than ${depthText(scope.waiting - 1, false)} workflows`
  }
  return `${depthText(scope.waiting, false)} ${scope.waiting === 1 ? 'workflow' : 'workflows'}`
}

export function DeleteQueueWarning({ scope, id }: { scope: DeleteQueueScopeView; id?: string }) {
  return (
    <>
      <p
        id={id}
        data-delete-permanent
        className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
      >
        <TriangleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
        <span>
          Deleting a queue removes its stored settings and cannot be undone. DBOS warns that
          workflows on a deleted queue are unrecoverable.
        </span>
      </p>
      {scope.waiting === 0 ? (
        <p className="mt-2" data-waiting={0}>
          <strong>No workflows</strong> are waiting on or running from this queue.
        </p>
      ) : (
        <p className="mt-2" data-waiting={scope.waiting}>
          <strong>{waitingWords(scope)}</strong>
          {` ${scope.waiting === 1 && !scope.capped ? 'is' : 'are'} waiting on or running from this queue (${depthText(scope.enqueued, scope.capped)} enqueued, ${depthText(scope.pending, scope.capped)} pending). No executor starts a workflow from a queue that is not registered, so the enqueued ones stay ENQUEUED until a queue with this name is registered again. Pending ones keep running on their executor; if that executor dies, DBOS puts them back to ENQUEUED and they wait like the rest.`}
        </p>
      )}
      {scope.application !== null && (
        <p className="mt-2 text-muted" data-bound-application>
          {`This queue is bound to the application ${escapeInvisible(scope.application)}, which may register it again when it starts.`}
        </p>
      )}
    </>
  )
}

export function DeleteQueueConfirm({ name, csrfToken, connectionId, onClose, onDone }: Props) {
  const queryClient = useQueryClient()
  const [state, setState] = useState<Step>({ step: 'loading' })
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const warningId = useId()

  useDialogFocus(panel)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload re-reads the count on purpose
  useEffect(() => {
    const controller = new AbortController()
    setState({ step: 'loading' })
    fetchDeleteQueueScope(name, controller.signal).then(
      (scope) => setState({ step: 'confirm', scope }),
      (error: unknown) => {
        if (controller.signal.aborted) {
          return
        }
        setState({
          step: 'failed',
          message: error instanceof Error ? error.message : String(error),
          scope: null,
        })
      },
    )
    return () => controller.abort()
  }, [name, reload])

  async function confirm(scope: DeleteQueueScopeView) {
    setNotice(null)
    setState({ step: 'submitting', scope })
    try {
      const outcome = await postDeleteQueue(csrfToken, {
        connectionId,
        name,
        expectedCount: scope.waiting,
      })
      await queryClient.invalidateQueries({ queryKey: [queuesKey] })
      onDone(outcome)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ActionError && error.kind === 'not_found') {
        await queryClient.invalidateQueries({ queryKey: [queuesKey] })
        setState({ step: 'failed', message, scope: null })
        return
      }
      if (
        error instanceof ActionError &&
        error.kind === 'audit_failed' &&
        error.outcome === 'succeeded'
      ) {
        await queryClient.invalidateQueries({ queryKey: [queuesKey] })
      }
      if (error instanceof ActionError && error.kind === 'count_changed') {
        setNotice(message)
        setReload((n) => n + 1)
        return
      }
      setState({ step: 'failed', message, scope })
    }
  }

  const scope = state.step === 'confirm' || state.step === 'submitting' ? state.scope : null
  const lastScope = scope ?? (state.step === 'failed' ? state.scope : null)
  const busy = state.step === 'submitting'
  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={lastScope === null ? undefined : warningId}
      data-confirm="delete-queue"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <h3 id={titleId} className="font-semibold">
        {`Delete the queue ${name} permanently?`}
      </h3>
      {state.step === 'loading' && (
        <p role="status" className="mt-2 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Counting the workflows on
          this queue
        </p>
      )}
      {lastScope !== null && state.step !== 'loading' && (
        <DeleteQueueWarning scope={lastScope} id={warningId} />
      )}
      {notice !== null && (
        <p
          role="alert"
          data-action-error="count_changed"
          className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
        >
          <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
          <span className="min-w-0 break-words">{notice}</span>
        </p>
      )}
      {state.step === 'failed' && (
        <p
          role="alert"
          data-action-error
          className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
        >
          <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
          <span className="min-w-0 break-words">{state.message}</span>
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          data-confirm-action="delete-queue"
          disabled={scope === null || busy}
          onClick={() => scope !== null && void confirm(scope)}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <Trash2 aria-hidden="true" size={14} />
          )}
          {scope === null ? 'Confirm delete' : `Confirm: permanently delete queue ${name}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not delete
        </button>
      </div>
    </section>
  )
}
