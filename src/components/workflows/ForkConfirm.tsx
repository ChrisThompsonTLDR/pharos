import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, GitFork, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useExecutors } from '../../executors/useExecutors'
import { escapeInvisible } from '../../untrusted/escapeInvisible'
import { ActionError, type ForkScopeView, fetchForkScope, postFork } from '../../workflows/actions'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass } from './actionStyles'
import { EnqueuedHint } from './EnqueuedHint'
import { numbering } from './RestartConfirm'

type Step =
  | { step: 'loading' }
  | { step: 'confirm'; scope: ForkScopeView }
  | { step: 'submitting'; scope: ForkScopeView }
  | { step: 'failed'; message: string; scope: ForkScopeView | null }

export type Forked = {
  newWorkflowId: string
  message: string
  applicationName: string | null
  applicationVersion: string | null
}

type Props = {
  workflowId: string
  connectionId: string | null
  serialization: string | null
  csrfToken: string | null
  onClose: () => void
  onDone: (done: Forked) => void
}

const internalQueue = '_dbos_internal_queue'
const runningStatuses = new Set(['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED'])

export function ForkConfirm({
  workflowId,
  connectionId,
  serialization,
  csrfToken,
  onClose,
  onDone,
}: Props) {
  const queryClient = useQueryClient()
  const executors = useExecutors(connectionId)
  const [state, setState] = useState<Step>({ step: 'loading' })
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [stepText, setStepText] = useState('0')
  const [versionText, setVersionText] = useState('')
  const [queueText, setQueueText] = useState('')
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const stepId = useId()
  const versionId = useId()
  const queueId = useId()
  const startStep = Number(stepText)
  const version = versionText.trim()
  const queue = queueText.trim()

  useDialogFocus(panel)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload re-reads the workflow on purpose
  useEffect(() => {
    const controller = new AbortController()
    setState({ step: 'loading' })
    fetchForkScope(workflowId, controller.signal).then(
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
  }, [workflowId, reload])

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workflow-detail'] }),
      queryClient.invalidateQueries({ queryKey: ['workflows'] }),
      queryClient.invalidateQueries({ queryKey: ['workflow-forks'] }),
    ])
  }

  async function confirm(scope: ForkScopeView) {
    setNotice(null)
    setState({ step: 'submitting', scope })
    try {
      const outcome = await postFork(csrfToken, {
        id: workflowId,
        expectedCount: scope.affected,
        scope: scope.scope,
        startStep,
        ...(version === '' ? {} : { applicationVersion: version }),
        ...(queue === '' ? {} : { queueName: queue }),
      })
      await refresh()
      const from = startStep === 0 ? 'from the beginning' : `from step ${startStep}`
      const text = `Forked ${from} into a new workflow${outcome.statusAfter === null ? '' : `, which is now ${outcome.statusAfter}`}. The original is unchanged except that it is marked as forked.`
      onDone({
        newWorkflowId: outcome.newWorkflowId,
        message: outcome.note === null ? text : `${text} ${outcome.note}`,
        applicationName: outcome.applicationNameAfter,
        applicationVersion: outcome.applicationVersionAfter,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (
        error instanceof ActionError &&
        error.kind === 'audit_failed' &&
        error.outcome === 'succeeded'
      ) {
        await refresh()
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
  const busy = state.step === 'submitting'
  const copied = (scope?.steps ?? []).filter((stored) => stored.id < startStep)
  const where = startStep === 0 ? 'from the beginning' : `from step ${startStep}`
  const knownQueues = [
    ...new Set([
      ...(scope?.queues ?? []),
      ...(scope?.queue === null || scope === null ? [] : [scope.queue]),
      internalQueue,
    ]),
  ]
  const unknownQueue = scope !== null && queue !== '' && !knownQueues.includes(queue)
  const targetVersion = version === '' ? (scope?.applicationVersion ?? null) : version
  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      data-confirm="fork"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3"
    >
      <h3 id={titleId} className="font-semibold">
        Fork this workflow?
      </h3>
      <div className="mt-2">
        <label htmlFor={stepId} className="block">
          Start the new workflow at
        </label>
        <select
          id={stepId}
          data-start-step
          value={stepText}
          disabled={busy || scope === null}
          onChange={(event) => setStepText(event.target.value)}
          className="mt-1 max-w-full rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono"
        >
          <option value="0">The beginning (step 0)</option>
          {(scope?.steps ?? [])
            .filter((stored) => stored.id !== 0)
            .map((stored) => (
              <option key={stored.id} value={String(stored.id)}>
                {`Step ${stored.id}: ${escapeInvisible(stored.name)}`}
              </option>
            ))}
        </select>
        <p className="mt-1 text-[12px] text-muted">{numbering(serialization)}</p>
        {scope?.stepsTruncated === true && (
          <p data-steps-truncated className="mt-1 text-[12px] text-muted">
            {`This workflow has more than ${scope.steps.length.toLocaleString('en-US')} steps; only the first ${scope.steps.length.toLocaleString('en-US')} can be chosen here.`}
          </p>
        )}
      </div>
      <div className="mt-2">
        <label htmlFor={versionId} className="block">
          Application version (optional)
        </label>
        <input
          id={versionId}
          data-fork-version
          type="text"
          value={versionText}
          maxLength={256}
          disabled={busy}
          placeholder={scope?.applicationVersion ?? 'the original has none'}
          onChange={(event) => setVersionText(event.target.value)}
          className="mt-1 max-w-full rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono"
        />
      </div>
      <div className="mt-2">
        <label htmlFor={queueId} className="block">
          Queue (optional)
        </label>
        <input
          id={queueId}
          data-fork-queue
          type="text"
          value={queueText}
          maxLength={256}
          disabled={busy}
          placeholder={scope?.queue ?? internalQueue}
          list={`${queueId}-known`}
          onChange={(event) => setQueueText(event.target.value)}
          className="mt-1 max-w-full rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono"
        />
        <datalist id={`${queueId}-known`} data-known-queues>
          {knownQueues.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        {unknownQueue && (
          <p
            role="status"
            data-queue-warning
            className="mt-1 flex items-start gap-[6px] text-[12px] font-semibold text-warn"
          >
            <TriangleAlert aria-hidden="true" size={14} className="mt-[1px] shrink-0" />
            <span>
              {`No queue named ${queue} is registered in this database${scope?.queuesTruncated === true ? ' (the list of queues was cut short)' : ''}, so the fork may wait there until an application registers it. Check the name.`}
            </span>
          </p>
        )}
      </div>
      {state.step === 'loading' && (
        <p role="status" className="mt-2 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Reading the workflow
        </p>
      )}
      {scope !== null && (
        <div className="mt-2" data-fork-preview data-affected={scope.affected}>
          <p>
            This creates <strong>1 new workflow</strong> and leaves this one unchanged except that
            it is marked as forked:
          </p>
          <ul className="mt-1 list-disc pl-5">
            <li data-fork-new-id>a new id, assigned when you confirm;</li>
            <li data-fork-name>{`the name ${scope.name} and the same input;`}</li>
            <li data-fork-copied>
              {copied.length === 0
                ? 'no copied steps, so it runs every step;'
                : `${copied.length === 1 ? '1 step' : `${copied.length} steps`} copied and not run again (${copied.map((stored) => `${stored.id} ${escapeInvisible(stored.name)}`).join(', ')}), then it runs ${where};`}
            </li>
            <li data-fork-version-after>
              {targetVersion === null
                ? 'no application version, because this workflow has none;'
                : `application version ${targetVersion}${version === '' ? ' (the same as this workflow)' : ''};`}
            </li>
            <li data-fork-queue-after>
              {queue === ''
                ? `queue ${scope.queue ?? internalQueue}${scope.queue === null ? ' (this workflow has none, so the internal queue)' : ' (the same as this workflow)'}`
                : `queue ${queue}`}
              , where it waits as ENQUEUED until an executor picks it up.
            </li>
          </ul>
          {scope !== null && runningStatuses.has(scope.status) && (
            <p data-fork-original-running className="mt-1 font-semibold">
              {`This workflow is still ${scope.status} and keeps running; both it and the fork will run the steps from ${startStep === 0 ? 'the beginning' : `step ${startStep}`} on.`}
            </p>
          )}
          <EnqueuedHint
            executors={{
              view: executors.query.data,
              error: executors.query.error === null ? null : executors.query.error.message,
            }}
            workflow={{
              applicationName: scope.applicationName,
              applicationVersion: targetVersion,
            }}
          />
        </div>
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
          data-confirm-action="fork"
          disabled={scope === null || busy}
          onClick={() => scope !== null && void confirm(scope)}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <GitFork aria-hidden="true" size={14} />
          )}
          {scope === null ? 'Confirm fork' : `Confirm: fork ${where}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not fork
        </button>
      </div>
    </section>
  )
}
