import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, LoaderCircle, Plus } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { limitText, pollingText, rateLimitText } from '../../queues/format'
import {
  emptyRegisterForm,
  parseRegisterForm,
  type RegisterFormValues,
} from '../../queues/registerForm'
import { queuesKey } from '../../queues/useQueues'
import { ActionError, postRegisterQueue, type RegisterQueueOutcome } from '../../workflows/actions'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass } from '../workflows/actionStyles'

type Props = {
  csrfToken: string | null
  onClose: () => void
  onDone: (outcome: RegisterQueueOutcome) => void
}

type Status = { step: 'editing' } | { step: 'submitting' } | { step: 'failed'; message: string }

const inputClass =
  'mt-1 w-full max-w-[16rem] rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono'

type FieldProps = {
  label: string
  value: string
  disabled: boolean
  placeholder?: string
  data: string
  onChange: (value: string) => void
}

function Field({ label, value, disabled, placeholder, data, onChange }: FieldProps) {
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className="block">
        {label}
      </label>
      <input
        id={id}
        {...{ [`data-register-${data}`]: true }}
        type="text"
        inputMode="decimal"
        value={value}
        disabled={disabled}
        placeholder={placeholder ?? 'no limit'}
        onChange={(event) => onChange(event.target.value)}
        className={inputClass}
      />
    </div>
  )
}

export function RegisterQueueForm({ csrfToken, onClose, onDone }: Props) {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<Status>({ step: 'editing' })
  const [values, setValues] = useState<RegisterFormValues>(emptyRegisterForm)
  const panel = useRef<HTMLElement>(null)
  const titleId = useId()
  const nameId = useId()
  const problemId = useId()
  const { problem, name, parameters } = parseRegisterForm(values)
  const busy = status.step === 'submitting'
  const ready = name !== '' && problem === null

  useDialogFocus(panel)

  function set(key: keyof RegisterFormValues) {
    return (value: string) => setValues((previous) => ({ ...previous, [key]: value }))
  }

  async function confirm() {
    setStatus({ step: 'submitting' })
    try {
      const outcome = await postRegisterQueue(csrfToken, { name, ...parameters, expectedCount: 1 })
      await queryClient.invalidateQueries({ queryKey: [queuesKey] })
      onDone(outcome)
    } catch (error) {
      if (
        error instanceof ActionError &&
        error.kind === 'audit_failed' &&
        error.outcome === 'succeeded'
      ) {
        await queryClient.invalidateQueries({ queryKey: [queuesKey] })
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
      data-confirm="register-queue"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <h3 id={titleId} className="font-semibold">
        Register a queue?
      </h3>
      <div className="mt-2">
        <label htmlFor={nameId} className="block">
          Queue name
        </label>
        <input
          id={nameId}
          data-register-name
          type="text"
          value={values.name}
          maxLength={256}
          disabled={busy}
          placeholder="orders"
          aria-invalid={problem !== null}
          aria-describedby={problemId}
          onChange={(event) => set('name')(event.target.value)}
          className={`${inputClass} max-w-[32rem]`}
        />
      </div>
      <p className="mt-2 text-[12px] text-muted">
        Every limit is optional; an empty field means no limit. The settings are stored in the
        database exactly as the DBOS client stores them, and applications pick them up from there.
      </p>
      <div className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-2">
        <Field
          label="Concurrency (all workers)"
          data="concurrency"
          value={values.concurrency}
          disabled={busy}
          onChange={set('concurrency')}
        />
        <Field
          label="Worker concurrency (one process)"
          data="worker-concurrency"
          value={values.workerConcurrency}
          disabled={busy}
          onChange={set('workerConcurrency')}
        />
        <Field
          label="Rate limit: workflows"
          data="rate-limit-count"
          value={values.rateLimitCount}
          disabled={busy}
          onChange={set('rateLimitCount')}
        />
        <Field
          label="Rate limit: per seconds"
          data="rate-limit-period"
          value={values.rateLimitPeriod}
          disabled={busy}
          onChange={set('rateLimitPeriod')}
        />
        <Field
          label="Polling interval (milliseconds)"
          data="polling"
          value={values.pollingMs}
          disabled={busy}
          placeholder="1000"
          onChange={set('pollingMs')}
        />
      </div>
      <fieldset className="mt-3 rounded-ui border border-line p-2">
        <legend className="px-1 text-[12px] font-semibold">
          Partitioning (any limit here partitions the queue)
        </legend>
        <p className="text-[12px] text-muted">
          A partitioned queue needs a partition key on every enqueue, and each limit below applies
          within one partition.
        </p>
        <div className="mt-1 grid gap-x-4 gap-y-2 sm:grid-cols-2">
          <Field
            label="Partition concurrency"
            data="partition-concurrency"
            value={values.partitionConcurrency}
            disabled={busy}
            onChange={set('partitionConcurrency')}
          />
          <Field
            label="Partition worker concurrency"
            data="partition-worker-concurrency"
            value={values.partitionWorkerConcurrency}
            disabled={busy}
            onChange={set('partitionWorkerConcurrency')}
          />
          <Field
            label="Partition rate limit: workflows"
            data="partition-rate-limit-count"
            value={values.partitionRateLimitCount}
            disabled={busy}
            onChange={set('partitionRateLimitCount')}
          />
          <Field
            label="Partition rate limit: per seconds"
            data="partition-rate-limit-period"
            value={values.partitionRateLimitPeriod}
            disabled={busy}
            onChange={set('partitionRateLimitPeriod')}
          />
        </div>
      </fieldset>
      <div id={problemId} aria-live="polite" data-register-problem-region>
        {problem !== null && (
          <p
            data-register-problem
            className="mt-2 flex items-start gap-[6px] text-[12px] font-semibold text-danger"
          >
            <CircleAlert aria-hidden="true" size={14} className="mt-[1px] shrink-0" />
            <span className="min-w-0 break-words">{problem}</span>
          </p>
        )}
      </div>
      <div className="mt-2" data-register-preview>
        <p>
          This registers <strong>1 queue</strong> named{' '}
          <span className="font-mono">{name === '' ? '(not typed yet)' : name}</span>:
        </p>
        <ul className="mt-1 list-disc pl-5">
          <li>{`concurrency ${limitText(parameters.concurrency ?? null)}, worker concurrency ${limitText(parameters.workerConcurrency ?? null)};`}</li>
          <li>
            {`rate limit ${rateLimitText(parameters.rateLimit === undefined ? null : { limit: parameters.rateLimit.limitPerPeriod, periodSec: parameters.rateLimit.periodSec })};`}
          </li>
          <li>
            {`polling every ${pollingText((parameters.minPollingIntervalMs ?? 1000) / 1000)}${parameters.minPollingIntervalMs === undefined ? ' (the default)' : ''};`}
          </li>
          <li>
            {parameters.partitionConcurrency !== undefined ||
            parameters.partitionWorkerConcurrency !== undefined ||
            parameters.partitionRateLimit !== undefined
              ? 'partitioned, so every enqueue onto it needs a partition key;'
              : 'not partitioned;'}
          </li>
          <li>
            not bound to an application. An application that registers a queue of this name in its
            own code takes the row over and may replace these settings. A queue that already exists
            under this name is never overwritten here.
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
          data-confirm-action="register-queue"
          disabled={!ready || busy}
          onClick={() => void confirm()}
          className={buttonClass}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          ) : (
            <Plus aria-hidden="true" size={14} />
          )}
          {name === '' ? 'Confirm register' : `Confirm: register queue ${name}`}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={buttonClass}>
          Do not register
        </button>
      </div>
    </section>
  )
}
