import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleAlert, CircleCheck, LoaderCircle, OctagonX } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  type BulkRunView,
  fetchBulkRun,
  postBulkStop,
  runPollMs,
} from '../../workflows/bulkActions'
import { Untrusted } from '../Untrusted'
import { buttonClass, plural } from './actionStyles'

type Props = {
  runId: string
  csrfToken: string | null
  onDismiss: () => void
}

export const maxPollFailures = 5

export function announcement(
  action: string,
  state: BulkRunView['state'],
  processed: number,
  total: number,
): string {
  const heading = `Bulk ${action}: ${stateWords[state]}`
  if (state !== 'running') {
    return `${heading}. ${processed.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} processed.`
  }
  const tenths = total === 0 ? 0 : Math.floor((processed / total) * 10) * 10
  return `${heading}, ${tenths} percent processed.`
}

const stateWords: Record<BulkRunView['state'], string> = {
  running: 'Running',
  completed: 'Finished',
  canceled: 'Stopped on request',
  stopped: 'Stopped on a problem',
  audit_failed: 'Ended, but its audit entries could not be written',
}

function Listing({
  name,
  title,
  total,
  items,
  limit,
}: {
  name: string
  title: string
  total: number
  items: BulkRunView['failures']
  limit: number
}) {
  if (total === 0) {
    return null
  }
  return (
    <div className="mt-3" data-bulk-list={name}>
      <h4 className="font-semibold">
        {title}: {total.toLocaleString('en-US')}
      </h4>
      {total > items.length && (
        <p className="text-muted">
          Showing the first {limit.toLocaleString('en-US')}; the audit log has every one.
        </p>
      )}
      <table className="mt-1 w-full border-collapse text-left">
        <thead>
          <tr className="text-muted">
            <th className="pr-3 font-normal">Workflow</th>
            <th className="font-normal">Reason</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} data-bulk-row={item.id} className="align-top">
              <td className="whitespace-nowrap pr-3 font-mono">
                <Untrusted text={item.id} />
              </td>
              <td className="min-w-0 break-words">
                <Untrusted text={item.reason} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function BulkProgress({ runId, csrfToken, onDismiss }: Props) {
  const queryClient = useQueryClient()
  const [stopError, setStopError] = useState<string | null>(null)
  const failures = useRef(0)
  const query = useQuery({
    queryKey: ['bulk-run', runId],
    queryFn: async ({ signal }) => {
      try {
        const view = await fetchBulkRun(
          runId,
          queryClient.getQueryData<BulkRunView>(['bulk-run', runId]),
          signal,
        )
        failures.current = 0
        return view
      } catch (error) {
        failures.current += 1
        throw error
      }
    },
    refetchInterval: (current) =>
      current.state.data?.state === 'running' && failures.current < maxPollFailures
        ? runPollMs
        : false,
    retry: false,
  })
  const run = query.data
  const state = run?.state
  const refreshed = useRef<string | null>(null)
  useEffect(() => {
    if (state !== undefined && state !== 'running' && refreshed.current !== runId) {
      refreshed.current = runId
      void queryClient.invalidateQueries({ queryKey: ['workflows'] })
    }
  }, [state, runId, queryClient])

  async function stop() {
    setStopError(null)
    try {
      const stopping = await postBulkStop(csrfToken, runId)
      queryClient.setQueryData(['bulk-run', runId], stopping)
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error))
    }
  }

  const gaveUp = failures.current >= maxPollFailures
  const retryNow = () => {
    failures.current = 0
    void query.refetch()
  }
  const pollError =
    query.error === null
      ? null
      : query.error instanceof Error
        ? query.error.message
        : String(query.error)
  if (pollError !== null && run === undefined) {
    return (
      <section
        aria-label="Bulk run"
        data-bulk-run={runId}
        className="mb-3 rounded-ui border border-danger p-3 text-[13px]"
      >
        <p
          role="alert"
          data-action-error
          className="flex items-start gap-[6px] font-semibold text-danger"
        >
          <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
          <span className="min-w-0 break-words">{pollError}</span>
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            data-run-retry
            disabled={query.isFetching}
            onClick={retryNow}
            className={buttonClass}
          >
            Try again
          </button>
          <button type="button" onClick={onDismiss} className={buttonClass}>
            Dismiss
          </button>
        </div>
      </section>
    )
  }
  if (run === undefined) {
    return (
      <p role="status" className="mb-3 flex items-center gap-2 text-muted">
        <LoaderCircle aria-hidden="true" size={14} className="spin" /> Reading the bulk run
      </p>
    )
  }
  const processed = run.total - run.remaining
  const Icon =
    run.state === 'running' ? LoaderCircle : run.state === 'completed' ? CircleCheck : OctagonX
  return (
    <section
      aria-label="Bulk run"
      data-bulk-run={runId}
      data-run-state={run.state}
      className="mb-3 rounded-ui border border-line bg-surface p-3 text-[13px]"
    >
      <p role="status" className="sr-only" data-run-announcement>
        {announcement(run.action, run.state, processed, run.total)}
      </p>
      <h3 className="flex items-center gap-2 font-semibold">
        <Icon
          aria-hidden="true"
          size={14}
          className={run.state === 'running' ? 'spin' : undefined}
        />
        Bulk {run.action}: {stateWords[run.state]}
      </h3>
      <p data-run-line className="mt-1">
        {processed.toLocaleString('en-US')} of {run.total.toLocaleString('en-US')} processed.{' '}
        <progress max={run.total} value={processed} className="align-middle" />
      </p>
      <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1">
        <div>
          <dt className="inline text-muted">Done: </dt>
          <dd className="inline font-mono" data-run-done>
            {run.succeeded}
          </dd>
        </div>
        <div>
          <dt className="inline text-muted">Remaining: </dt>
          <dd className="inline font-mono" data-run-remaining>
            {run.remaining}
          </dd>
        </div>
        <div>
          <dt className="inline text-muted">Failed: </dt>
          <dd className="inline font-mono" data-run-failed>
            {run.failed}
          </dd>
        </div>
        <div>
          <dt className="inline text-muted">Skipped: </dt>
          <dd className="inline font-mono" data-run-skipped>
            {run.skipped}
          </dd>
        </div>
        {run.unknown > 0 && (
          <div>
            <dt className="inline text-muted">Outcome unknown: </dt>
            <dd className="inline font-mono" data-run-unknown>
              {run.unknown}
            </dd>
          </div>
        )}
      </dl>
      {run.state === 'running' && run.inFlight.length > 0 && (
        <p className="mt-1 text-muted" data-run-in-flight={run.inFlight.length}>
          In flight now: {plural(run.inFlight.length)}.
        </p>
      )}
      {run.message !== null && (
        <p role="alert" data-run-message className="mt-2 font-semibold text-danger">
          {run.message}
        </p>
      )}
      {run.state === 'canceled' && (
        <p className="mt-2" data-run-canceled>
          The run was stopped. {plural(run.remaining)} did not run.
        </p>
      )}
      {pollError !== null && (
        <p
          role={gaveUp ? 'alert' : 'status'}
          data-run-poll-error
          data-run-gave-up={gaveUp}
          className="mt-2 font-semibold text-danger"
        >
          {gaveUp
            ? `Stopped reading the run after ${maxPollFailures} failed attempts in a row, so the numbers above are out of date. The run continues on the server: ${pollError} `
            : `The last update could not be read, so the numbers above may be behind the run, which continues on the server. Trying again. ${pollError} `}
          <button
            type="button"
            data-run-retry
            disabled={query.isFetching}
            onClick={retryNow}
            className="text-accent underline"
          >
            {gaveUp ? 'Read it again' : 'Try again now'}
          </button>
        </p>
      )}
      {stopError !== null && (
        <p role="alert" data-action-error className="mt-2 font-semibold text-danger">
          {stopError}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {run.state === 'running' && (
          <button
            type="button"
            data-run-stop
            disabled={run.stopRequested}
            onClick={() => void stop()}
            className={buttonClass}
          >
            {run.stopRequested ? 'Stopping after the current call' : 'Stop the run'}
          </button>
        )}
        {run.state !== 'running' && (
          <button type="button" data-run-dismiss onClick={onDismiss} className={buttonClass}>
            Dismiss
          </button>
        )}
      </div>
      <Listing
        name="failed"
        title="Failed"
        total={run.failed}
        items={run.failures}
        limit={run.listLimit}
      />
      <Listing
        name="skipped"
        title="Skipped"
        total={run.skipped}
        items={run.skippedItems}
        limit={run.listLimit}
      />
      <Listing
        name="unknown"
        title="Outcome unknown"
        total={run.unknown}
        items={run.unknownItems}
        limit={run.listLimit}
      />
    </section>
  )
}
