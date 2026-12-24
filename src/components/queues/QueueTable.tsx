import { CircleQuestionMark, ListPlus, Trash2, TriangleAlert } from 'lucide-react'
import { useId } from 'react'
import {
  depthText,
  limitText,
  partitioningLines,
  pollingText,
  rateLimitText,
} from '../../queues/format'
import { deleteBlock, enqueueBlock } from '../../queues/rowActions'
import type { Availability } from '../../server/actions/availability'
import type { QueueSummary } from '../../server/dbos/queueSummary'
import { useReleaseOnLeave } from '../../workflows/releaseOnLeave'
import { cardTable } from '../responsive/cardTable'
import { Untrusted } from '../Untrusted'
import { buttonClass } from '../workflows/actionStyles'

type Props = {
  queues: readonly QueueSummary[]
  depthCapped: boolean
  queueLimit: number
  enqueue: Availability
  remove: Availability
  enqueueReasonId: string | undefined
  removeReasonId: string | undefined
  onEnqueue: (name: string) => void
  onDelete: (name: string) => void
}

const head = 'whitespace-nowrap px-3 py-2 text-left text-[12px] font-semibold text-muted'
const cell = `px-3 py-2 align-top ${cardTable.cell}`
const numberCell = `${cell} whitespace-nowrap text-right font-mono`

export function QueueTable({
  queues,
  depthCapped,
  queueLimit,
  enqueue,
  remove,
  enqueueReasonId,
  removeReasonId,
  onEnqueue,
  onDelete,
}: Props) {
  const shown = useReleaseOnLeave(queues.length)
  const base = useId()
  return (
    <div className="overflow-x-auto rounded-ui border border-line bg-surface">
      <table
        className={`w-full border-collapse text-[13px] ${cardTable.table}`}
        aria-label="Queues"
      >
        <thead className={cardTable.head}>
          <tr className="border-b border-line">
            <th scope="col" className={head}>
              Queue
            </th>
            <th scope="col" className={head}>
              Application
            </th>
            <th scope="col" className={`${head} text-right`}>
              Concurrency
            </th>
            <th scope="col" className={`${head} text-right`}>
              Worker concurrency
            </th>
            <th scope="col" className={head}>
              Polling interval
            </th>
            <th scope="col" className={head}>
              Rate limit
            </th>
            <th scope="col" className={head}>
              Partitioning
            </th>
            <th scope="col" className={`${head} text-right`}>
              Enqueued
            </th>
            <th scope="col" className={`${head} text-right`}>
              Pending
            </th>
            <th scope="col" className={head}>
              Actions
            </th>
          </tr>
        </thead>
        <tbody className={cardTable.body}>
          {queues.slice(0, shown).map((queue, index) => {
            const noEnqueue = enqueue.enabled ? enqueueBlock(queue.name) : null
            const noDelete = remove.enabled ? deleteBlock(queue) : null
            const enqueueNote = `${base}-enqueue-${index}`
            const deleteNote = `${base}-delete-${index}`
            return (
              <tr
                key={queue.name}
                data-queue-name={queue.name}
                data-registered={queue.registered}
                className={`border-b border-line last:border-b-0 ${cardTable.row}`}
              >
                <th
                  scope="row"
                  className={`px-3 py-2 align-top text-left font-mono font-semibold ${cardTable.title}`}
                >
                  <span className="break-all">
                    <Untrusted text={queue.name} />
                  </span>
                  {!queue.registered && !queue.unverified && (
                    <span
                      data-queue-state="not-registered"
                      className="ml-2 inline-flex items-center gap-[4px] whitespace-nowrap rounded-[4px] border border-current px-[6px] font-sans text-[12px] leading-[20px] font-semibold text-warn"
                    >
                      <TriangleAlert aria-hidden="true" size={14} />
                      <span>Not registered</span>
                    </span>
                  )}
                  {queue.unverified && (
                    <span
                      data-queue-state="unverified"
                      className="ml-2 inline-flex items-center gap-[4px] whitespace-nowrap rounded-[4px] border border-current px-[6px] font-sans text-[12px] leading-[20px] font-semibold text-muted"
                    >
                      <CircleQuestionMark aria-hidden="true" size={14} />
                      <span>Settings not loaded</span>
                    </span>
                  )}
                </th>
                {queue.registered ? (
                  <>
                    <td
                      className={`${cell} font-mono`}
                      data-column="application"
                      data-label="Application"
                    >
                      {queue.application === null ? (
                        <span className="text-muted">not bound</span>
                      ) : (
                        <Untrusted text={queue.application} />
                      )}
                    </td>
                    <td className={numberCell} data-column="concurrency" data-label="Concurrency">
                      {limitText(queue.concurrency)}
                    </td>
                    <td
                      className={numberCell}
                      data-column="worker-concurrency"
                      data-label="Worker concurrency"
                    >
                      {limitText(queue.workerConcurrency)}
                    </td>
                    <td
                      className={`${cell} whitespace-nowrap font-mono`}
                      data-column="polling"
                      data-label="Polling interval"
                    >
                      {pollingText(queue.pollingIntervalSec)}
                    </td>
                    <td
                      className={`${cell} whitespace-nowrap font-mono`}
                      data-column="rate-limit"
                      data-label="Rate limit"
                    >
                      {rateLimitText(queue.rateLimit)}
                    </td>
                    <td
                      className={cell}
                      data-column="partitioning"
                      data-label="Partitioning"
                      data-partitioned={queue.partitioned}
                    >
                      {partitioningLines(queue).map((line, index) => (
                        <p
                          key={line}
                          className={
                            index === 0 && queue.partitioned
                              ? 'font-semibold'
                              : 'whitespace-nowrap text-muted'
                          }
                        >
                          {line}
                        </p>
                      ))}
                    </td>
                  </>
                ) : (
                  <td colSpan={6} className={`${cell} text-muted`} data-column="no-configuration">
                    {queue.unverified
                      ? `Settings not loaded: this name has active workflows but is beyond the first ${queueLimit.toLocaleString('en-US')} queues by name, so its row was not looked up. It may be registered.`
                      : 'No stored configuration: workflows are active on this name, but the database has no queue row for it.'}
                  </td>
                )}
                <td className={numberCell} data-column="enqueued" data-label="Enqueued">
                  {depthText(queue.enqueued, depthCapped)}
                </td>
                <td className={numberCell} data-column="pending" data-label="Pending">
                  {depthText(queue.pending, depthCapped)}
                </td>
                <td className={cell} data-column="actions" data-label="Actions">
                  <div className="flex flex-wrap gap-2 max-sm:justify-end">
                    <button
                      type="button"
                      data-queue-enqueue={queue.name}
                      disabled={!enqueue.enabled || noEnqueue !== null}
                      aria-describedby={
                        enqueue.enabled
                          ? noEnqueue === null
                            ? undefined
                            : enqueueNote
                          : enqueueReasonId
                      }
                      aria-label={`Enqueue onto ${queue.name}`}
                      onClick={() => onEnqueue(queue.name)}
                      className={buttonClass}
                    >
                      <ListPlus aria-hidden="true" size={14} /> Enqueue
                    </button>
                    <button
                      type="button"
                      data-queue-delete={queue.name}
                      disabled={!remove.enabled || noDelete !== null}
                      aria-describedby={
                        remove.enabled
                          ? noDelete === null
                            ? undefined
                            : deleteNote
                          : removeReasonId
                      }
                      aria-label={`Delete queue ${queue.name}`}
                      onClick={() => onDelete(queue.name)}
                      className={buttonClass}
                    >
                      <Trash2 aria-hidden="true" size={14} /> Delete
                    </button>
                  </div>
                  {noEnqueue !== null && (
                    <p
                      id={enqueueNote}
                      data-reason="enqueue-unavailable"
                      className="mt-[2px] text-[12px] text-muted"
                    >
                      {noEnqueue}
                    </p>
                  )}
                  {noDelete !== null && (
                    <p
                      id={deleteNote}
                      data-reason="delete-unavailable"
                      className="mt-[2px] text-[12px] text-muted"
                    >
                      {noDelete}
                    </p>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
