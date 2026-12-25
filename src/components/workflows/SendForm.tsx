import { CircleAlert, LoaderCircle, SendHorizontal } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { PortableJsonError, parsePortableMessage } from '../../server/actions/portable'
import { postSend, type SendOutcome } from '../../workflows/actions'
import { newRequestId } from '../../workflows/requestId'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass } from './actionStyles'

type Props = {
  csrfToken: string | null
  connectionId: string
  onClose: () => void
  onDone: (outcome: SendOutcome) => void
}

type Status = { step: 'editing' } | { step: 'submitting' } | { step: 'failed'; message: string }

const inputClass =
  'mt-1 w-full max-w-[32rem] rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono'

function messageProblem(text: string): string | null {
  try {
    parsePortableMessage(text)
    return null
  } catch (error) {
    if (error instanceof PortableJsonError) {
      return error.message
    }
    throw error
  }
}

export function SendForm({ csrfToken, connectionId, onClose, onDone }: Props) {
  const [status, setStatus] = useState<Status>({ step: 'editing' })
  const [destination, setDestination] = useState('')
  const [topic, setTopic] = useState('')
  const [messageText, setMessageText] = useState('')
  const [requestId, setRequestId] = useState(newRequestId)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const destinationId = useId()
  const topicId = useId()
  const messageId = useId()
  const problemId = useId()
  const destinationText = destination.trim()
  const topicName = topic.trim()
  const problem = messageText.trim() === '' ? null : messageProblem(messageText)
  const busy = status.step === 'submitting'
  const ready = destinationText !== '' && messageText.trim() !== '' && problem === null

  useDialogFocus(panel)

  function typed(set: (value: string) => void) {
    return (event: { target: { value: string } }) => {
      set(event.target.value)
      setRequestId(newRequestId())
    }
  }

  async function confirm() {
    setStatus({ step: 'submitting' })
    try {
      const outcome = await postSend(csrfToken, {
        connectionId,
        destinationId: destinationText,
        ...(topicName === '' ? {} : { topic: topicName }),
        message: messageText,
        requestId,
        expectedCount: 1,
      })
      onDone(outcome)
    } catch (error) {
      setStatus({ step: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      data-confirm="send"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <h3 id={titleId} className="font-semibold">
        Send a message?
      </h3>
      <div className="mt-2">
        <label htmlFor={destinationId} className="block">
          Destination workflow id
        </label>
        <input
          id={destinationId}
          data-send-destination
          type="text"
          value={destination}
          maxLength={1024}
          disabled={busy}
          onChange={typed(setDestination)}
          className={inputClass}
        />
      </div>
      <div className="mt-2">
        <label htmlFor={topicId} className="block">
          Topic (optional)
        </label>
        <input
          id={topicId}
          data-send-topic
          type="text"
          value={topic}
          maxLength={256}
          disabled={busy}
          placeholder="the default topic"
          onChange={typed(setTopic)}
          className={inputClass}
        />
      </div>
      <div className="mt-2">
        <label htmlFor={messageId} className="block">
          Message, as JSON
        </label>
        <textarea
          id={messageId}
          data-send-message
          value={messageText}
          rows={3}
          disabled={busy}
          spellCheck={false}
          aria-invalid={problem !== null}
          aria-describedby={problemId}
          placeholder='"approved"'
          onChange={typed(setMessageText)}
          className={inputClass}
        />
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
      <div className="mt-2" data-send-preview>
        <p>
          This sends <strong>1 message</strong>:
        </p>
        <ul className="mt-1 list-disc pl-5">
          <li
            data-send-destination-after
          >{`to workflow ${destinationText === '' ? '(not typed yet)' : destinationText};`}</li>
          <li data-send-topic-after>
            {topicName === '' ? 'on the default topic;' : `on topic ${topicName};`}
          </li>
          <li data-send-format>
            written as portable JSON, which Python and TypeScript applications both read. A workflow
            that is waiting for that topic receives it and continues.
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
          data-confirm-action="send"
          disabled={!ready || busy}
          onClick={() => void confirm()}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <SendHorizontal aria-hidden="true" size={14} />
          )}
          Confirm: send message
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not send
        </button>
      </div>
    </section>
  )
}
