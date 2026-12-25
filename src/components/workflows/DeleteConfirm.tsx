import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, LoaderCircle, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { externalObjectsSince } from '../../server/dbos/grants'
import {
  ActionError,
  type DeleteScopeView,
  fetchDeleteScope,
  postDelete,
} from '../../workflows/actions'
import { announceDeletion } from '../../workflows/deletionNotice'
import { invalidateRelated } from '../../workflows/relatedQueries'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass, plural } from './actionStyles'

type Step =
  | { step: 'loading' }
  | { step: 'confirm'; scope: DeleteScopeView }
  | { step: 'submitting'; scope: DeleteScopeView }
  | { step: 'failed'; message: string; scope: DeleteScopeView | null }

type Props = {
  workflowId: string
  schemaVersion: number
  csrfToken: string | null
  onClose: () => void
  onDone: (message: string) => void
}

export function DeleteWarning({
  scope,
  id,
  schemaVersion,
}: {
  scope: DeleteScopeView
  id?: string
  schemaVersion: number
}) {
  return (
    <>
      <p
        id={id}
        data-delete-permanent
        className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
      >
        <TriangleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
        <span>
          Deletion is permanent. It cannot be undone and the workflow cannot be recovered.
        </span>
      </p>
      <p className="mt-2" data-affected={scope.affected}>
        This deletes <strong>{plural(scope.affected)}</strong>
        {scope.includesChildren
          ? ': this one and every child and grandchild, each with its input, output, steps, events, streams and messages.'
          : ': this one, with its input, output, steps, events, streams and messages. Its children are not deleted.'}
      </p>
      {schemaVersion >= externalObjectsSince && (
        <p className="mt-2 text-muted" data-delete-external>
          Objects stored for it with storeExternalObject remain in the external store, and their
          rows in external_objects are kept.
        </p>
      )}
    </>
  )
}

export function DeleteConfirm({ workflowId, schemaVersion, csrfToken, onClose, onDone }: Props) {
  const queryClient = useQueryClient()
  const [children, setChildren] = useState(false)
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
    fetchDeleteScope(workflowId, children, controller.signal).then(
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
      invalidateRelated(queryClient),
    ])
  }

  async function confirm(scope: DeleteScopeView) {
    setNotice(null)
    setState({ step: 'submitting', scope })
    try {
      const outcome = await postDelete(csrfToken, {
        id: workflowId,
        deleteChildren: scope.includesChildren,
        expectedCount: scope.affected,
        scope: scope.scope,
      })
      const text = `Deleted ${plural(outcome.affected)}.`
      const message = outcome.note === null ? text : `${text} ${outcome.note}`
      announceDeletion({
        id: workflowId,
        tone: outcome.note === null ? 'done' : 'warning',
        message,
      })
      await refresh()
      onDone(message)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ActionError && error.kind === 'not_found') {
        announceDeletion({ id: workflowId, tone: 'warning', message })
        await refresh()
        return
      }
      if (
        error instanceof ActionError &&
        error.kind === 'audit_failed' &&
        error.outcome === 'succeeded'
      ) {
        announceDeletion({ id: workflowId, tone: 'warning', message })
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
      aria-describedby={lastScope === null ? undefined : warningId}
      data-confirm="delete"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3"
    >
      <h3 id={titleId} className="font-semibold">
        Delete this workflow permanently?
      </h3>
      <label className="mt-2 flex items-center gap-2">
        <input
          type="checkbox"
          checked={children}
          disabled={busy}
          onChange={(event) => setChildren(event.target.checked)}
        />
        Also delete its child workflows
      </label>
      {state.step === 'loading' && (
        <p role="status" className="mt-2 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Counting the workflows this
          affects
        </p>
      )}
      {lastScope !== null && state.step !== 'loading' && (
        <DeleteWarning scope={lastScope} id={warningId} schemaVersion={schemaVersion} />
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
          data-confirm-action="delete"
          disabled={scope === null || busy}
          onClick={() => scope !== null && void confirm(scope)}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <Trash2 aria-hidden="true" size={14} />
          )}
          {scope === null
            ? 'Confirm delete'
            : `Confirm: permanently delete ${plural(scope.affected)}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not delete
        </button>
      </div>
    </section>
  )
}
