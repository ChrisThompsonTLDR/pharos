import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, LoaderCircle, Play, Rewind } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { escapeInvisible } from '../../untrusted/escapeInvisible'
import {
  ActionError,
  fetchRestartScope,
  postRestart,
  type RestartAction,
  type RestartScopeView,
} from '../../workflows/actions'
import { languageOf } from '../../workflows/language'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass, plural } from './actionStyles'

type Step =
  | { step: 'loading' }
  | { step: 'confirm'; scope: RestartScopeView }
  | { step: 'submitting'; scope: RestartScopeView }
  | { step: 'failed'; message: string; scope: RestartScopeView | null }

type Props = {
  action: RestartAction
  workflowId: string
  serialization: string | null
  csrfToken: string | null
  onClose: () => void
  onDone: (message: string) => void
}

export function numbering(serialization: string | null): string {
  const language = languageOf(serialization)
  if (!language.known) {
    return 'Step numbers are shown as stored. A Python application numbers its steps from 1 and a TypeScript application from 0; this workflow was not written by a known language, so check its steps.'
  }
  return language.name === 'Python'
    ? 'Step numbers are shown as stored: this is a Python workflow, so its steps start at 1.'
    : 'Step numbers are shown as stored: this is a TypeScript workflow, so its steps start at 0.'
}

export function RestartConfirm({
  action,
  workflowId,
  serialization,
  csrfToken,
  onClose,
  onDone,
}: Props) {
  const queryClient = useQueryClient()
  const [state, setState] = useState<Step>({ step: 'loading' })
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [stepText, setStepText] = useState('0')
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const stepId = useId()
  const rewinding = action === 'rewind'
  const Icon = rewinding ? Rewind : Play
  const startStep = Number(stepText)

  useDialogFocus(panel)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload re-reads the count on purpose
  useEffect(() => {
    const controller = new AbortController()
    setState({ step: 'loading' })
    fetchRestartScope(action, workflowId, controller.signal).then(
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
  }, [action, workflowId, reload])

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workflow-detail'] }),
      queryClient.invalidateQueries({ queryKey: ['workflows'] }),
    ])
  }

  async function confirm(scope: RestartScopeView) {
    setNotice(null)
    setState({ step: 'submitting', scope })
    try {
      const outcome = await postRestart(action, csrfToken, {
        id: workflowId,
        expectedCount: scope.affected,
        scope: scope.scope,
        ...(rewinding ? { startStep } : {}),
      })
      await refresh()
      const where = startStep === 0 ? 'to the beginning' : `to step ${startStep}`
      const text = rewinding
        ? `Rewound ${plural(outcome.affected)} ${where}. It runs again when an executor of its application version picks it up.`
        : `Resumed ${plural(outcome.affected)}${outcome.statusAfter === null ? '' : `; it is now ${outcome.statusAfter}`}. It continues when an executor of its application version picks it up.`
      onDone(outcome.note === null ? text : `${text} ${outcome.note}`)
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
  const label = rewinding ? 'rewind' : 'resume'
  const where = startStep === 0 ? 'to the beginning' : `to step ${startStep}`
  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      data-confirm={action}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3"
    >
      <h3 id={titleId} className="font-semibold">
        {rewinding ? 'Rewind this workflow?' : 'Resume this workflow?'}
      </h3>
      {rewinding && (
        <div className="mt-2">
          <label htmlFor={stepId} className="block">
            Start again at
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
        </div>
      )}
      {state.step === 'loading' && (
        <p role="status" className="mt-2 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Counting the workflows this
          affects
        </p>
      )}
      {scope !== null && (
        <p className="mt-2" data-affected={scope.affected}>
          {rewinding ? (
            <>
              This rewinds <strong>{plural(scope.affected)}</strong>: it keeps its id and is queued
              to run again from the chosen step. The earlier steps are not run again. This
              permanently deletes:
              <ul className="mt-1 list-disc pl-5" data-rewind-deletes>
                <li>its recorded steps from the chosen step on,</li>
                <li>its result,</li>
                <li>
                  every message sent to it that it has not consumed, including ones sent before the
                  chosen step,
                </li>
                <li>
                  the events it published from the chosen step on (earlier values are restored), and
                </li>
                <li>its timeout and deduplication id.</li>
              </ul>
              <span data-rewind-warning className="mt-1 block font-semibold">
                Data-source (transactional step) checkpoints are not rewound: such a step can replay
                its old result.
              </span>
            </>
          ) : (
            <>
              This resumes <strong>{plural(scope.affected)}</strong>: it keeps its id and continues
              from its last completed step. The steps already completed are not run again.
            </>
          )}
        </p>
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
          data-confirm-action={action}
          disabled={scope === null || busy}
          onClick={() => scope !== null && void confirm(scope)}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <Icon aria-hidden="true" size={14} />
          )}
          {scope === null
            ? `Confirm ${label}`
            : `Confirm: ${label} ${plural(scope.affected)}${rewinding ? ` ${where}` : ''}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          {`Do not ${label}`}
        </button>
      </div>
    </section>
  )
}
