import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, ListPlus, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import {
  namedArgumentsNote,
  PortableJsonError,
  parsePortableArguments,
} from '../../server/actions/portable'
import {
  ActionError,
  type EnqueueContextView,
  type EnqueueOutcome,
  fetchEnqueueContext,
  postEnqueue,
} from '../../workflows/actions'
import { newRequestId } from '../../workflows/requestId'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass } from './actionStyles'

type Props = {
  csrfToken: string | null
  connectionId: string
  initialQueue?: string
  onClose: () => void
  onDone: (outcome: EnqueueOutcome) => void
}

type Status = { step: 'editing' } | { step: 'submitting' } | { step: 'failed'; message: string }

type Queues =
  | { state: 'loading' }
  | { state: 'ready'; view: EnqueueContextView }
  | { state: 'failed'; message: string }

const inputClass =
  'mt-1 w-full max-w-[32rem] rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono'

type Checked = { problem: string | null; named: boolean }

function checkArguments(text: string): Checked {
  try {
    return { problem: null, named: parsePortableArguments(text).named !== undefined }
  } catch (error) {
    if (error instanceof PortableJsonError) {
      return { problem: error.message, named: false }
    }
    throw error
  }
}

export function EnqueueForm({
  csrfToken,
  connectionId,
  initialQueue = '',
  onClose,
  onDone,
}: Props) {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<Status>({ step: 'editing' })
  const [queues, setQueues] = useState<Queues>({ state: 'loading' })
  const [name, setName] = useState('')
  const [queue, setQueue] = useState(initialQueue)
  const [argumentsText, setArgumentsText] = useState('[]')
  const [versionText, setVersionText] = useState('')
  const [requestId, setRequestId] = useState(newRequestId)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const nameId = useId()
  const queueId = useId()
  const argumentsId = useId()
  const versionId = useId()
  const problemId = useId()
  const workflowName = name.trim()
  const queueName = queue.trim()
  const version = versionText.trim()
  const { problem, named } = checkArguments(argumentsText)
  const busy = status.step === 'submitting'
  const ready = workflowName !== '' && queueName !== '' && problem === null

  useDialogFocus(panel)

  useEffect(() => {
    const controller = new AbortController()
    fetchEnqueueContext(controller.signal).then(
      (view) => setQueues({ state: 'ready', view }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setQueues({
            state: 'failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      },
    )
    return () => controller.abort()
  }, [])

  function typed(set: (value: string) => void) {
    return (event: { target: { value: string } }) => {
      set(event.target.value)
      setRequestId(newRequestId())
    }
  }

  const known = queues.state === 'ready' ? queues.view.queues : []
  const unknownQueue = queues.state === 'ready' && queueName !== '' && !known.includes(queueName)

  async function confirm() {
    setStatus({ step: 'submitting' })
    try {
      const outcome = await postEnqueue(csrfToken, {
        connectionId,
        workflowName,
        queueName,
        arguments: argumentsText,
        ...(version === '' ? {} : { applicationVersion: version }),
        requestId,
        expectedCount: 1,
      })
      await queryClient.invalidateQueries({ queryKey: ['workflows'] })
      onDone(outcome)
    } catch (error) {
      if (
        error instanceof ActionError &&
        error.kind === 'audit_failed' &&
        error.outcome === 'succeeded'
      ) {
        await queryClient.invalidateQueries({ queryKey: ['workflows'] })
      }
      setStatus({ step: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      data-confirm="enqueue"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <h3 id={titleId} className="font-semibold">
        Enqueue a workflow?
      </h3>
      <div className="mt-2">
        <label htmlFor={nameId} className="block">
          Workflow name
        </label>
        <input
          id={nameId}
          data-enqueue-name
          type="text"
          value={name}
          maxLength={256}
          disabled={busy}
          placeholder="process_order"
          onChange={typed(setName)}
          className={inputClass}
        />
      </div>
      <div className="mt-2">
        <label htmlFor={queueId} className="block">
          Queue
        </label>
        <input
          id={queueId}
          data-enqueue-queue
          type="text"
          value={queue}
          maxLength={256}
          disabled={busy}
          list={`${queueId}-known`}
          onChange={typed(setQueue)}
          className={inputClass}
        />
        <datalist id={`${queueId}-known`} data-known-queues>
          {known.map((queueOption) => (
            <option key={queueOption} value={queueOption} />
          ))}
        </datalist>
        {queues.state === 'failed' && (
          <p role="status" data-queues-failed className="mt-1 text-[12px] text-muted">
            {`The registered queues could not be listed: ${queues.message}`}
          </p>
        )}
        {unknownQueue && (
          <p
            role="status"
            data-queue-warning
            className="mt-1 flex items-start gap-[6px] text-[12px] font-semibold text-warn"
          >
            <TriangleAlert aria-hidden="true" size={14} className="mt-[1px] shrink-0" />
            <span>
              {`No queue named ${queueName} is registered in this database${queues.state === 'ready' && queues.view.queuesTruncated ? ' (the list of queues was cut short)' : ''}, so the workflow may wait there until an application registers it. Check the name.`}
            </span>
          </p>
        )}
      </div>
      <div className="mt-2">
        <label htmlFor={argumentsId} className="block">
          Arguments, as JSON
        </label>
        <textarea
          id={argumentsId}
          data-enqueue-arguments
          value={argumentsText}
          rows={3}
          disabled={busy}
          spellCheck={false}
          aria-invalid={problem !== null}
          aria-describedby={problemId}
          placeholder='[1, "two"]'
          onChange={typed(setArgumentsText)}
          className={inputClass}
        />
        <p className="mt-1 text-[12px] text-muted">
          A JSON array is the list of positional arguments, which Python and TypeScript workflows
          both read. A JSON object gives named arguments: only a Python workflow reads them, as
          keywords, and a TypeScript workflow ignores them and runs with none. To pass one object to
          a TypeScript workflow, wrap it as [{'{...}'}].
        </p>
        <div id={problemId} aria-live="polite" data-json-region>
          {problem !== null && (
            <p
              data-json-error
              className="mt-1 flex items-start gap-[6px] text-[12px] font-semibold text-danger"
            >
              <CircleAlert aria-hidden="true" size={14} className="mt-[1px] shrink-0" />
              <span className="min-w-0 break-words">{problem}</span>
            </p>
          )}
        </div>
      </div>
      <div className="mt-2">
        <label htmlFor={versionId} className="block">
          Application version (optional)
        </label>
        <input
          id={versionId}
          data-enqueue-version
          type="text"
          value={versionText}
          maxLength={256}
          disabled={busy}
          placeholder="latest"
          onChange={typed(setVersionText)}
          className={inputClass}
        />
      </div>
      <div className="mt-2" data-enqueue-preview>
        <p>
          This creates <strong>1 new workflow</strong>:
        </p>
        <ul className="mt-1 list-disc pl-5">
          <li
            data-enqueue-name-after
          >{`named ${workflowName === '' ? '(not typed yet)' : workflowName}, found by that name in whichever application serves the queue;`}</li>
          <li
            data-enqueue-queue-after
          >{`on queue ${queueName === '' ? '(not typed yet)' : queueName}, where it waits as ENQUEUED until an executor picks it up;`}</li>
          <li data-enqueue-version-after>
            {version === ''
              ? 'with no application version, so only an executor running the latest version of its application picks it up;'
              : `for application version ${version}, which only an executor running that version picks up;`}
          </li>
          {named && (
            <li data-enqueue-named-warning className="font-semibold text-warn">
              {namedArgumentsNote}
            </li>
          )}
          <li data-enqueue-format>
            written as portable JSON, which Python and TypeScript applications both read.
          </li>
        </ul>
      </div>
      {status.step === 'failed' && (
        <p
          role="alert"
          data-action-error
          className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
        >
          <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
          <span className="min-w-0 break-words">{status.message}</span>
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          data-confirm-action="enqueue"
          disabled={!ready || busy}
          onClick={() => void confirm()}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <ListPlus aria-hidden="true" size={14} />
          )}
          {workflowName === '' ? 'Confirm enqueue' : `Confirm: enqueue ${workflowName}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not enqueue
        </button>
      </div>
    </section>
  )
}
