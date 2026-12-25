import { useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, useRouteContext } from '@tanstack/react-router'
import { CircleCheck, LoaderCircle, Plus } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { DeleteQueueConfirm } from '../components/queues/DeleteQueueConfirm'
import {
  QueuesEmpty,
  QueuesError,
  QueuesLoading,
  QueuesNoConnection,
  QueuesStale,
} from '../components/queues/QueueStates'
import { QueueTable } from '../components/queues/QueueTable'
import { RegisterQueueForm } from '../components/queues/RegisterQueueForm'
import { tapLink } from '../components/responsive/touch'
import { buttonClass } from '../components/workflows/actionStyles'
import { EnqueueForm } from '../components/workflows/EnqueueForm'
import { searchForNewWorkflow } from '../components/workflows/ForkedNotice'
import { QueueListError } from '../queues/client'
import { waitingPhrase } from '../queues/format'
import { queuesKey, useQueues } from '../queues/useQueues'
import {
  type Availability,
  queueAvailability,
  queueLabel,
  standaloneAvailability,
} from '../server/actions/availability'
import type { EnqueueOutcome } from '../workflows/actions'
import { schemaVersionOf, signedInRole } from '../workflows/sessionFacts'

export const Route = createFileRoute('/queues')({
  component: QueuesScreen,
})

type Panel =
  | { kind: 'register' }
  | { kind: 'enqueue'; queue: string }
  | { kind: 'delete'; queue: string }
  | null

type Done =
  | { kind: 'registered'; queue: string; already: boolean }
  | { kind: 'deleted'; queue: string; waiting: number; capped: boolean; note: string | null }
  | { kind: 'enqueued'; outcome: EnqueueOutcome }
  | null

const count = new Intl.NumberFormat('en-US')

function QueuesScreen() {
  const { connections, session, activeGate } = useRouteContext({ from: '__root__' })
  const activeId = connections?.activeId ?? null
  const queryClient = useQueryClient()
  const { query, retry } = useQueues(activeId)
  const [panel, setPanel] = useState<Panel>(null)
  const [done, setDone] = useState<Done>(null)
  const opener = useRef<HTMLElement | null>(null)
  const doneRegion = useRef<HTMLDivElement>(null)
  const reasonId = useId()
  useEffect(() => {
    if (done !== null) {
      doneRegion.current?.focus()
    }
  }, [done])
  const failure = query.error instanceof QueueListError ? query.error : undefined
  if (query.error !== null && failure === undefined) {
    throw query.error
  }
  if (activeId === null) {
    return (
      <section aria-labelledby="queues-heading" className="p-4">
        <h1 id="queues-heading" className="mb-3 text-[18px] font-semibold">
          Queues
        </h1>
        <QueuesNoConnection canManage={session.user?.role === 'admin'} />
      </section>
    )
  }
  const role = signedInRole(session.user?.role, 'queues')
  const schemaVersion = schemaVersionOf(activeGate, 'queues')
  const register = queueAvailability('register', role, schemaVersion)
  const remove = queueAvailability('delete', role, schemaVersion)
  const enqueue = standaloneAvailability('enqueue', role, schemaVersion)
  const data = query.data

  function open(next: NonNullable<Panel>) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDone(null)
    setPanel(next)
  }

  function close() {
    setPanel(null)
    const target = opener.current
    if (target?.isConnected) {
      target.focus()
    }
  }

  const reasons = [
    ...new Set(
      [register, enqueue, remove].flatMap((state) => (state.enabled ? [] : [state.reason])),
    ),
  ]
  const reasonIdOf = (state: Availability) =>
    state.enabled ? undefined : `${reasonId}-${reasons.indexOf(state.reason)}`

  return (
    <section aria-labelledby="queues-heading" className="p-4" data-stale={query.isRefetchError}>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 id="queues-heading" className="text-[18px] font-semibold">
          Queues
        </h1>
        {data !== undefined && (
          <p className="text-muted" data-total={data.queues.length}>
            <span className="font-mono text-ink">
              {data.queues.length}
              {data.capped ? '+' : ''}
            </span>{' '}
            {data.queues.length === 1 && !data.capped ? 'queue' : 'queues'}
          </p>
        )}
        {query.isFetching && data !== undefined && (
          <span role="status" className="flex items-center gap-1 text-[12px] text-muted">
            <LoaderCircle aria-hidden="true" size={12} className="spin" /> Refreshing
          </span>
        )}
        <button
          type="button"
          data-queue-register
          disabled={!register.enabled}
          aria-describedby={reasonIdOf(register)}
          onClick={() => open({ kind: 'register' })}
          className={`${buttonClass} ml-auto`}
        >
          <Plus aria-hidden="true" size={14} /> {queueLabel('register')}
        </button>
      </div>
      {reasons.length > 0 && (
        <ul className="mb-3 grid gap-1 text-[12px] text-muted" data-queue-reasons>
          {reasons.map((reason, index) => (
            <li key={reason} id={`${reasonId}-${index}`} data-reason>
              {reason}
            </li>
          ))}
        </ul>
      )}
      {done !== null && (
        <div ref={doneRegion} tabIndex={-1} data-done-region className="outline-none">
          {done?.kind === 'registered' && (
            <p
              role="status"
              data-action-done
              data-registered={done.queue}
              className="mb-3 flex items-start gap-[6px] font-semibold text-ok"
            >
              <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
              <span className="min-w-0 break-words">
                {done.already
                  ? `The queue ${done.queue} was already registered with exactly these settings, so nothing changed.`
                  : `Registered the queue ${done.queue}.`}
              </span>
            </p>
          )}
          {done?.kind === 'deleted' && (
            <p
              role="status"
              data-action-done
              data-deleted={done.queue}
              className="mb-3 flex items-start gap-[6px] font-semibold text-ok"
            >
              <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
              <span className="min-w-0 break-words">
                {`Deleted the queue ${done.queue}, which had ${waitingPhrase(done.waiting, done.capped)}.${done.note === null ? '' : ` ${done.note}`}`}
              </span>
            </p>
          )}
          {done?.kind === 'enqueued' && (
            <div data-action-done data-enqueued={done.outcome.newWorkflowId} className="mb-3">
              <p role="status" className="flex items-start gap-[6px] font-semibold text-ok">
                <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
                <span className="min-w-0 break-words">
                  {`Enqueued ${done.outcome.workflowName} on queue ${done.outcome.queueName} as portable JSON. It waits as ENQUEUED until an executor picks it up.`}
                </span>
              </p>
              <p className="mt-1">
                New workflow:{' '}
                <Link
                  to="/workflows"
                  search={(previous) => searchForNewWorkflow(previous, done.outcome.newWorkflowId)}
                  data-enqueue-link
                  className={`break-all font-mono text-accent underline ${tapLink}`}
                >
                  {done.outcome.newWorkflowId}
                </Link>
              </p>
            </div>
          )}
        </div>
      )}
      {panel?.kind === 'register' && (
        <RegisterQueueForm
          csrfToken={session.csrfToken}
          onClose={close}
          onDone={(outcome) => {
            setPanel(null)
            setDone({
              kind: 'registered',
              queue: outcome.queueName,
              already: outcome.alreadyRegistered,
            })
          }}
        />
      )}
      {panel?.kind === 'enqueue' && (
        <EnqueueForm
          key={panel.queue}
          csrfToken={session.csrfToken}
          connectionId={activeId}
          initialQueue={panel.queue}
          onClose={close}
          onDone={(outcome) => {
            setPanel(null)
            setDone({ kind: 'enqueued', outcome })
            void queryClient.invalidateQueries({ queryKey: [queuesKey] })
          }}
        />
      )}
      {panel?.kind === 'delete' && (
        <DeleteQueueConfirm
          key={panel.queue}
          name={panel.queue}
          csrfToken={session.csrfToken}
          connectionId={activeId}
          onClose={close}
          onDone={(outcome) => {
            setPanel(null)
            setDone({
              kind: 'deleted',
              queue: outcome.queueName,
              waiting: outcome.waiting,
              capped: outcome.capped,
              note: outcome.note,
            })
          }}
        />
      )}
      {query.isRefetchError && failure !== undefined && data !== undefined && (
        <QueuesStale error={failure} updatedAt={query.dataUpdatedAt} onRetry={retry} />
      )}
      {query.isPending && failure === undefined && <QueuesLoading />}
      {failure !== undefined && data === undefined && (
        <QueuesError error={failure} onRetry={retry} />
      )}
      {data !== undefined && data.queues.length === 0 && <QueuesEmpty />}
      {data !== undefined && data.queues.length > 0 && (
        <>
          <div className="mt-3">
            <QueueTable
              queues={data.queues}
              depthCapped={data.depthCapped}
              queueLimit={data.limits.queues}
              enqueue={enqueue}
              remove={remove}
              enqueueReasonId={reasonIdOf(enqueue)}
              removeReasonId={reasonIdOf(remove)}
              onEnqueue={(name) => open({ kind: 'enqueue', queue: name })}
              onDelete={(name) => open({ kind: 'delete', queue: name })}
            />
          </div>
          {data.depthCapped && (
            <p className="mt-3 text-muted" data-state="depth-capped">
              {`The depth is counted over the first ${count.format(data.limits.depthScan)} active workflows, so every count marked + is a lower bound.`}
            </p>
          )}
          {data.capped && (
            <p className="mt-3 text-muted" data-state="capped">
              {`Only the first ${count.format(data.limits.queues)} registered queues by name are shown.`}
            </p>
          )}
        </>
      )}
    </section>
  )
}
