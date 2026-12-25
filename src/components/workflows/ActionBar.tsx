import { useQueryClient } from '@tanstack/react-query'
import {
  Ban,
  CircleAlert,
  CircleCheck,
  GitFork,
  LoaderCircle,
  type LucideIcon,
  Play,
  Rewind,
  Trash2,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import {
  type ActionName,
  actionLabel,
  actionNames,
  availability,
} from '../../server/actions/availability'
import type { Role } from '../../server/auth/policy'
import type { WorkflowDetail } from '../../server/dbos/read'
import {
  ActionError,
  type CancelScopeView,
  fetchCancelScope,
  postCancel,
  type RestartAction,
} from '../../workflows/actions'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass, plural } from './actionStyles'
import { DeleteConfirm } from './DeleteConfirm'
import { ForkConfirm, type Forked } from './ForkConfirm'
import { ForkedNotice } from './ForkedNotice'
import { RestartConfirm } from './RestartConfirm'

const icons: Record<ActionName, LucideIcon> = {
  cancel: Ban,
  resume: Play,
  fork: GitFork,
  rewind: Rewind,
  delete: Trash2,
}

type Props = {
  connectionId: string | null
  workflow: Pick<WorkflowDetail, 'id' | 'status' | 'serialization'>
  role: Role
  schemaVersion: number
  csrfToken: string | null
}

export function ActionBar({ connectionId, workflow, role, schemaVersion, csrfToken }: Props) {
  const [canceling, setCanceling] = useState(false)
  const [restarting, setRestarting] = useState<RestartAction | null>(null)
  const [forking, setForking] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [forked, setForked] = useState<Forked | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const outcome = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (done !== null || forked !== null) {
      outcome.current?.focus()
    }
  }, [done, forked])
  const reasonId = useId()
  const buttons = useRef<Partial<Record<string, HTMLButtonElement | null>>>({})
  const focusAction = (action: string) => buttons.current[action]?.focus()
  const states = actionNames.map((action) => ({
    action,
    state: availability(action, workflow.status, role, schemaVersion),
  }))
  const reasons = states.flatMap(({ action, state }) =>
    state.enabled ? [] : [{ action, reason: state.reason }],
  )
  return (
    <section aria-label="Actions" data-slot="actions" className="mt-3 text-[13px]">
      <ul className="flex flex-wrap gap-2">
        {states.map(({ action, state }) => {
          const Icon = icons[action]
          const reason = state.enabled ? null : state.reason
          return (
            <li key={action} data-action-item={action}>
              <button
                type="button"
                ref={(node) => {
                  buttons.current[action] = node
                }}
                data-action={action}
                data-available={state.enabled}
                disabled={!state.enabled}
                aria-describedby={reason === null ? undefined : `${reasonId}-${action}`}
                onClick={() => {
                  setDone(null)
                  setForked(null)
                  setCanceling(action === 'cancel')
                  setRestarting(action === 'resume' || action === 'rewind' ? action : null)
                  setForking(action === 'fork')
                  setDeleting(action === 'delete')
                }}
                className={buttonClass}
              >
                <Icon aria-hidden="true" size={14} /> {actionLabel(action)}
              </button>
            </li>
          )
        })}
      </ul>
      {reasons.length > 0 && (
        <details data-slot="action-reasons" className="mt-2 text-[12px] text-muted">
          <summary className="cursor-pointer">Why are some actions off?</summary>
          <ul className="mt-1 grid gap-1">
            {reasons.map(({ action, reason }) => (
              <li key={action}>
                <p id={`${reasonId}-${action}`} data-reason={action}>
                  {reason}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div ref={outcome} tabIndex={-1} className="outline-none">
        {done !== null && (
          <p
            role="status"
            data-action-done
            className="mt-2 flex items-center gap-[6px] font-semibold text-ok"
          >
            <CircleCheck aria-hidden="true" size={14} /> {done}
          </p>
        )}
        {forked !== null && <ForkedNotice forked={forked} connectionId={connectionId} />}
      </div>
      {canceling && (
        <CancelConfirm
          workflowId={workflow.id}
          csrfToken={csrfToken}
          onClose={() => {
            setCanceling(false)
            focusAction('cancel')
          }}
          onDone={(message) => {
            setCanceling(false)
            setDone(message)
          }}
        />
      )}
      {deleting && (
        <DeleteConfirm
          workflowId={workflow.id}
          schemaVersion={schemaVersion}
          csrfToken={csrfToken}
          onClose={() => {
            setDeleting(false)
            focusAction('delete')
          }}
          onDone={(message) => {
            setDeleting(false)
            setDone(message)
          }}
        />
      )}
      {forking && (
        <ForkConfirm
          workflowId={workflow.id}
          connectionId={connectionId}
          serialization={workflow.serialization}
          csrfToken={csrfToken}
          onClose={() => {
            setForking(false)
            focusAction('fork')
          }}
          onDone={(result) => {
            setForking(false)
            setForked(result)
          }}
        />
      )}
      {restarting !== null && (
        <RestartConfirm
          key={restarting}
          action={restarting}
          workflowId={workflow.id}
          serialization={workflow.serialization}
          csrfToken={csrfToken}
          onClose={() => {
            setRestarting(null)
            focusAction(restarting)
          }}
          onDone={(message) => {
            setRestarting(null)
            setDone(message)
          }}
        />
      )}
    </section>
  )
}

type CancelStep =
  | { step: 'loading' }
  | { step: 'confirm'; scope: CancelScopeView }
  | { step: 'submitting'; scope: CancelScopeView }
  | { step: 'failed'; message: string; scope: CancelScopeView | null }

function CancelConfirm({
  workflowId,
  csrfToken,
  onClose,
  onDone,
}: {
  workflowId: string
  csrfToken: string | null
  onClose: () => void
  onDone: (message: string) => void
}) {
  const queryClient = useQueryClient()
  const [children, setChildren] = useState(false)
  const [state, setState] = useState<CancelStep>({ step: 'loading' })
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()

  useDialogFocus(panel)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload re-reads the count on purpose
  useEffect(() => {
    const controller = new AbortController()
    setState({ step: 'loading' })
    fetchCancelScope(workflowId, children, controller.signal).then(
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
  }, [workflowId, children, reload])

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workflow-detail'] }),
      queryClient.invalidateQueries({ queryKey: ['workflows'] }),
    ])
  }

  async function confirm(scope: CancelScopeView) {
    setNotice(null)
    setState({ step: 'submitting', scope })
    try {
      const outcome = await postCancel(csrfToken, {
        id: workflowId,
        cancelChildren: children,
        expectedCount: scope.affected,
        scope: scope.scope,
      })
      await refresh()
      onDone(`Canceled ${plural(outcome.affected)}.`)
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
  const lastScope = scope ?? (state.step === 'failed' ? state.scope : null)
  const busy = state.step === 'submitting'
  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      data-confirm="cancel"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3"
    >
      <h3 id={titleId} className="font-semibold">
        Cancel this workflow?
      </h3>
      <label className="mt-2 flex items-center gap-2">
        <input
          type="checkbox"
          checked={children}
          disabled={busy}
          onChange={(event) => setChildren(event.target.checked)}
        />
        Also cancel its child workflows
      </label>
      {state.step === 'loading' && (
        <p role="status" className="mt-2 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Counting the workflows this
          affects
        </p>
      )}
      {lastScope !== null && state.step !== 'loading' && (
        <p className="mt-2" data-affected={lastScope.affected}>
          This cancels <strong>{plural(lastScope.affected)}</strong>
          {lastScope.includesChildren
            ? ': this one and every child and grandchild that has not succeeded or failed, including ones already canceled or out of retries, which are marked canceled again.'
            : ': this one. Its children are not touched.'}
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
          data-confirm-action="cancel"
          disabled={scope === null || busy}
          onClick={() => scope !== null && void confirm(scope)}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <Ban aria-hidden="true" size={14} />
          )}
          {scope === null ? 'Confirm cancel' : `Confirm: cancel ${plural(scope.affected)}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not cancel
        </button>
      </div>
    </section>
  )
}
