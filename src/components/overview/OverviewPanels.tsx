import { Link } from '@tanstack/react-router'
import type { OverviewRange } from '../../overview/client'
import { barForStatus, barShare } from '../../overview/format'
import { usePanel } from '../../overview/usePanel'
import { overviewLimit } from '../../server/dbos/limits'
import { formatAge, formatCount, formatDuration } from '../../workflows/format'
import { Bar } from '../bars/Bar'
import { BAR_META } from '../bars/fills'
import { tapLink } from '../responsive/touch'
import { Untrusted } from '../Untrusted'
import { StatusLabel } from '../workflows/WorkflowCard'
import { PanelFrame } from './PanelFrame'
import { RateChart } from './RateChart'
import { ScrollBox } from './ScrollBox'

type Props = { connectionId: string | null; range: OverviewRange }

const th = 'py-1 pr-3 font-normal text-muted'
const tdNumber = 'py-1 pr-3 text-right font-mono'

function Truncated({ what }: { what: string }) {
  return (
    <p data-truncated className="mt-2 text-[12px] text-muted">
      Only the first {overviewLimit} {what} are shown.
    </p>
  )
}

function Empty({ children }: { children: string }) {
  return (
    <p data-state="empty" className="text-muted">
      {children}
    </p>
  )
}

export function CountsPanel({ connectionId, range }: Props) {
  const { query, failure, retry } = usePanel('counts', connectionId, range)
  return (
    <PanelFrame panel="counts" title="Status and queue counts" state={{ ...query, failure, retry }}>
      {({ data }) => {
        const maxStatus = Math.max(...data.statuses.map((s) => s.count), 0)
        const maxQueue = Math.max(...data.queues.map((q) => q.count), 0)
        return (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4 md:grid-cols-2">
            <div>
              <h3 className="mb-1 font-semibold">By status</h3>
              {data.statuses.length === 0 ? (
                <Empty>No workflows were created in this range.</Empty>
              ) : (
                <ScrollBox label="Workflows by status">
                  <table className="w-full text-left text-[13px]">
                    <caption className="sr-only">Workflows by status</caption>
                    <thead>
                      <tr className="border-b border-line">
                        <th scope="col" className={th}>
                          Status
                        </th>
                        <th scope="col" className={`${th} text-right`}>
                          Workflows
                        </th>
                        <th scope="col" className={th}>
                          <span className="sr-only">Share of the largest</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.statuses.map((row) => {
                        const kind = barForStatus(row.status)
                        return (
                          <tr
                            key={row.status}
                            data-status-row={row.status}
                            className="border-b border-line"
                          >
                            <td className="py-1 pr-3">
                              <StatusLabel status={row.status} />
                            </td>
                            <td data-count={row.count} className={tdNumber}>
                              {formatCount(row.count)}
                            </td>
                            <td className="w-1/3 py-1">
                              {kind === null ? (
                                <span data-no-pattern className="text-[12px] text-muted">
                                  no pattern for this status
                                </span>
                              ) : (
                                <span
                                  className={`block h-[10px] ${BAR_META[kind].textClass}`}
                                  style={{ width: `${barShare(row.count, maxStatus)}%` }}
                                >
                                  <Bar kind={kind} decorative />
                                </span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </ScrollBox>
              )}
            </div>
            <div>
              <h3 className="mb-1 font-semibold">By queue</h3>
              {data.queues.length === 0 ? (
                <Empty>No queued workflows were created in this range.</Empty>
              ) : (
                <ScrollBox label="Workflows by queue">
                  <table className="w-full text-left text-[13px]">
                    <caption className="sr-only">Workflows by queue</caption>
                    <thead>
                      <tr className="border-b border-line">
                        <th scope="col" className={th}>
                          Queue
                        </th>
                        <th scope="col" className={`${th} text-right`}>
                          Workflows
                        </th>
                        <th scope="col" className={th}>
                          <span className="sr-only">Share of the largest</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.queues.map((row) => (
                        <tr
                          key={row.queue}
                          data-queue-row={row.queue}
                          className="border-b border-line"
                        >
                          <td className="py-1 pr-3 font-mono">
                            <Untrusted text={row.queue} />
                          </td>
                          <td data-count={row.count} className={tdNumber}>
                            {formatCount(row.count)}
                          </td>
                          <td className="w-1/3 py-1">
                            <span
                              className={`block h-[10px] ${BAR_META.waiting.textClass}`}
                              style={{ width: `${barShare(row.count, maxQueue)}%` }}
                            >
                              <Bar kind="waiting" decorative />
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollBox>
              )}
              {data.queuesTruncated && <Truncated what="queues" />}
            </div>
          </div>
        )
      }}
    </PanelFrame>
  )
}

export function RatesPanel({ connectionId, range }: Props) {
  const { query, failure, retry } = usePanel('rates', connectionId, range)
  return (
    <PanelFrame
      panel="rates"
      title="Started, succeeded and failed"
      state={{ ...query, failure, retry }}
    >
      {({ data, range: resolved }) => (
        <>
          <RateChart rates={data} spanMs={resolved.toMs - resolved.fromMs} />
          <p className="mt-2 text-[12px] text-muted">
            Counts workflows created in the range, placed by when they started or finished.
          </p>
        </>
      )}
    </PanelFrame>
  )
}

export function QueueWaitPanel({ connectionId, range }: Props) {
  const { query, failure, retry } = usePanel('queue-wait', connectionId, range)
  return (
    <PanelFrame panel="queue-wait" title="Queue wait" state={{ ...query, failure, retry }}>
      {({ data }) =>
        data.queues.length === 0 ? (
          <Empty>No queued workflow started in this range.</Empty>
        ) : (
          <>
            <ScrollBox label="Time from creation to start, by queue">
              <table className="w-full text-left text-[13px]">
                <caption className="sr-only">Time from creation to start, by queue</caption>
                <thead>
                  <tr className="border-b border-line">
                    <th scope="col" className={th}>
                      Queue
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      Started
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      Median
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      95th percentile
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      Longest
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.queues.map((row) => (
                    <tr
                      key={row.queue}
                      data-queue-wait-row={row.queue}
                      className="border-b border-line"
                    >
                      <td className="py-1 pr-3 font-mono">
                        <Untrusted text={row.queue} />
                      </td>
                      <td data-samples={row.samples} className={tdNumber}>
                        {formatCount(row.samples)}
                      </td>
                      <td data-ms={row.p50Ms} data-cell="p50" className={tdNumber}>
                        {formatDuration(row.p50Ms)}
                      </td>
                      <td data-ms={row.p95Ms} data-cell="p95" className={tdNumber}>
                        {formatDuration(row.p95Ms)}
                      </td>
                      <td data-ms={row.maxMs} data-cell="max" className={tdNumber}>
                        {formatDuration(row.maxMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollBox>
            {data.truncated && <Truncated what="queues" />}
          </>
        )
      }
    </PanelFrame>
  )
}

export function OldestEnqueuedPanel({ connectionId, range }: Props) {
  const { query, failure, retry } = usePanel('oldest-enqueued', connectionId, range)
  return (
    <PanelFrame
      panel="oldest-enqueued"
      title="Oldest enqueued workflow"
      state={{ ...query, failure, retry }}
    >
      {({ data, asOfMs }) =>
        data.oldest === null ? (
          <Empty>No workflow is waiting in a queue.</Empty>
        ) : (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-muted">Workflow</dt>
            <dd>
              <Link
                to="/workflows"
                search={(previous) => ({ ...previous, workflow: data.oldest?.id })}
                data-oldest-id={data.oldest.id}
                className={`font-mono text-accent underline ${tapLink}`}
              >
                <Untrusted text={data.oldest.id} />
              </Link>
            </dd>
            <dt className="text-muted">Name</dt>
            <dd data-oldest-name>
              <Untrusted text={data.oldest.name} />
            </dd>
            <dt className="text-muted">Queue</dt>
            <dd className="font-mono" data-oldest-queue>
              <Untrusted text={data.oldest.queue} />
            </dd>
            <dt className="text-muted">Waiting</dt>
            <dd data-oldest-created={data.oldest.createdAt}>
              {formatAge(asOfMs - data.oldest.createdAt)}
            </dd>
          </dl>
        )
      }
    </PanelFrame>
  )
}

export function DurationsPanel({ connectionId, range }: Props) {
  const { query, failure, retry } = usePanel('durations', connectionId, range)
  return (
    <PanelFrame
      panel="durations"
      title="Duration of finished workflows by name"
      state={{ ...query, failure, retry }}
    >
      {({ data }) =>
        data.names.length === 0 ? (
          <Empty>No workflow succeeded or failed in this range.</Empty>
        ) : (
          <>
            <ScrollBox label="Duration of finished workflows, by name">
              <table className="w-full text-left text-[13px]">
                <caption className="sr-only">Duration of finished workflows, by name</caption>
                <thead>
                  <tr className="border-b border-line">
                    <th scope="col" className={th}>
                      Name
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      Finished
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      Median
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      95th
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      99th
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      Longest
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.names.map((row) => (
                    <tr
                      key={row.name}
                      data-duration-row={row.name}
                      className="border-b border-line"
                    >
                      <td className="py-1 pr-3 font-mono">
                        <Untrusted text={row.name} />
                      </td>
                      <td data-samples={row.samples} className={tdNumber}>
                        {formatCount(row.samples)}
                      </td>
                      {(
                        [
                          ['p50', row.p50Ms],
                          ['p95', row.p95Ms],
                          ['p99', row.p99Ms],
                          ['max', row.maxMs],
                        ] as const
                      ).map(([cell, ms]) => (
                        <td key={cell} data-cell={cell} data-ms={ms} className={tdNumber}>
                          {formatDuration(ms)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollBox>
            {data.truncated && <Truncated what="workflow names" />}
            <p className="mt-2 text-[12px] text-muted">
              Counts workflows that succeeded or failed, from start (or creation) to finish.
              Step-level durations are on each workflow's timeline, because aggregating every step
              is too slow on large databases.
            </p>
          </>
        )
      }
    </PanelFrame>
  )
}
