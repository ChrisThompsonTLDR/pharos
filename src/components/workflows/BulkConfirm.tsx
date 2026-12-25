import { Ban, CircleAlert, LoaderCircle, Play, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { scanBoundWords } from '../../server/dbos/filters'
import { ActionError } from '../../workflows/actions'
import {
  type BulkAction,
  type BulkRunView,
  type BulkScopeView,
  type BulkSelectionRequest,
  postBulkScope,
  postBulkStart,
  typedCountLabel,
  typedCountOf,
} from '../../workflows/bulkActions'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass, plural } from './actionStyles'

type Step =
  | { step: 'loading' }
  | { step: 'confirm'; scope: BulkScopeView }
  | { step: 'starting'; scope: BulkScopeView }
  | { step: 'failed'; message: string; scope: BulkScopeView | null }

type Props = {
  action: BulkAction
  selection: BulkSelectionRequest
  csrfToken: string | null
  onClose: () => void
  onStarted: (run: BulkRunView) => void
  onOpenRun: (runId: string) => void
}

const verbs: Record<BulkAction, { title: string; does: string; confirm: string }> = {
  cancel: { title: 'Cancel', does: 'cancels', confirm: 'cancel' },
  resume: { title: 'Resume', does: 'resumes', confirm: 'resume' },
  delete: { title: 'Delete', does: 'permanently deletes', confirm: 'permanently delete' },
}

const icons = { cancel: Ban, resume: Play, delete: Trash2 }

export function BulkConfirm({
  action,
  selection,
  csrfToken,
  onClose,
  onStarted,
  onOpenRun,
}: Props) {
  const [state, setState] = useState<Step>({ step: 'loading' })
  const [typed, setTyped] = useState('')
  const [activeRun, setActiveRun] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const describedId = useId()
  const typedId = useId()
  const verb = verbs[action]
  const Icon = icons[action]

  useDialogFocus(panel)

  useEffect(() => {
    const controller = new AbortController()
    setState({ step: 'loading' })
    postBulkScope(csrfToken, action, selection, controller.signal).then(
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
  }, [action, selection, csrfToken])

  const typedNumber = typedCountOf(typed)

  async function start(scope: BulkScopeView) {
    setState({ step: 'starting', scope })
    try {
      const run = await postBulkStart(csrfToken, action, {
        token: scope.token,
        ...(typedNumber === null ? {} : { typedCount: typedNumber }),
      })
      onStarted(run)
    } catch (error) {
      if (error instanceof ActionError && error.kind === 'run_active') {
        setActiveRun(error.runId)
      }
      setState({
        step: 'failed',
        message: error instanceof Error ? error.message : String(error),
        scope,
      })
    }
  }

  const scope = state.step === 'confirm' || state.step === 'starting' ? state.scope : null
  const shown = scope ?? (state.step === 'failed' ? state.scope : null)
  const busy = state.step === 'starting'
  const typedOk =
    scope === null || !scope.typedCountRequired || typedCountOf(typed) === scope.applicable
  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={shown === null ? undefined : describedId}
      data-confirm={`bulk-${action}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mb-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <h3 id={titleId} className="font-semibold">
        {shown === null
          ? `${verb.title} the selected workflows?`
          : `${verb.title} ${plural(shown.applicable)}?`}
      </h3>
      {state.step === 'loading' && (
        <p role="status" className="mt-2 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Counting the workflows this
          affects
        </p>
      )}
      {shown !== null && state.step !== 'loading' && (
        <div id={describedId}>
          {action === 'delete' && (
            <p
              data-delete-permanent
              className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
            >
              <TriangleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
              <span>
                Deletion is permanent. It cannot be undone and the workflows cannot be recovered.
              </span>
            </p>
          )}
          <p className="mt-2" data-bulk-applicable={shown.applicable}>
            This {verb.does} <strong>{plural(shown.applicable)}</strong> of the{' '}
            {shown.selected.toLocaleString('en-US')} selected, one batch at a time. Their children
            are not touched.
          </p>
          <p className="mt-2" data-bulk-skipped={shown.skipped}>
            {shown.skipped === 0 ? (
              'None are skipped.'
            ) : (
              <>
                <strong>{plural(shown.skipped)}</strong> will be skipped because {action} does not
                apply to their state. They are not errors; they are listed after the run.
              </>
            )}
          </p>
          {shown.skippedReasons.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted">
              {shown.skippedReasons.slice(0, 5).map((entry) => (
                <li key={entry.reason}>
                  {entry.count.toLocaleString('en-US')}: {entry.reason}
                </li>
              ))}
            </ul>
          )}
          {shown.window?.searchBounded === true && shown.window.scanCut && (
            <p className="mt-2 text-muted" data-bulk-search-window>
              The search by the start of a name or an id covers only the{' '}
              {scanBoundWords({ workflows: shown.window.scanRows, since: shown.window.scanSince })},
              because no database index serves it. Matching workflows older than that are not
              selected. Two text_pattern_ops indexes, one on the name and one on the id, lift the
              limit (docs/index-recipes.md).
            </p>
          )}
          {shown.window?.bounded === true && shown.window.scanCut && (
            <p className="mt-2 text-muted" data-bulk-window>
              The filter covers only the{' '}
              {scanBoundWords({ workflows: shown.window.scanRows, since: shown.window.scanSince })},
              because a filter column has no database index. The count above is exact for those
              workflows. An index on the column and the creation time lifts the limit
              (docs/index-recipes.md).
            </p>
          )}
          <p className="mt-2 text-muted">
            The server acts on these exact workflows. One whose state changes before its batch is
            skipped and reported.
          </p>
        </div>
      )}
      {scope?.typedCountRequired === true && (
        <div className="mt-3">
          <label htmlFor={typedId} className="block font-semibold">
            {typedCountLabel(scope.applicable)}
          </label>
          <input
            id={typedId}
            data-typed-count
            inputMode="numeric"
            autoComplete="off"
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
            className="mt-1 w-40 rounded-ui border border-control bg-surface px-2 py-[4px] font-mono"
          />
        </div>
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
      {activeRun !== null && (
        <p className="mt-2" data-bulk-active-run>
          <button
            type="button"
            data-open-active-run
            onClick={() => onOpenRun(activeRun)}
            className="text-accent underline"
          >
            Show the bulk run that is already running
          </button>
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          data-confirm-action={`bulk-${action}`}
          disabled={scope === null || busy || !typedOk}
          onClick={() => scope !== null && void start(scope)}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <Icon aria-hidden="true" size={14} />
          )}
          {scope === null
            ? `Confirm ${action}`
            : `Confirm: ${verb.confirm} ${plural(scope.applicable)}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not {action}
        </button>
      </div>
    </section>
  )
}
