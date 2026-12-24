import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DeleteQueueWarning, waitingWords } from '../../src/components/queues/DeleteQueueConfirm'
import { QueuesEmpty, QueuesError, QueuesStale } from '../../src/components/queues/QueueStates'
import { QueueTable } from '../../src/components/queues/QueueTable'
import { RegisterQueueForm } from '../../src/components/queues/RegisterQueueForm'
import { EnqueueForm } from '../../src/components/workflows/EnqueueForm'
import { QueueListError } from '../../src/queues/client'
import { queueAvailability, standaloneAvailability } from '../../src/server/actions/availability'
import type { Role } from '../../src/server/auth/policy'
import type { QueueSummary } from '../../src/server/dbos/queueSummary'
import { rowChunk } from '../../src/workflows/useProgressiveCount'

const plain: QueueSummary = {
  name: 'plain',
  registered: true,
  unverified: false,
  application: null,
  concurrency: null,
  workerConcurrency: null,
  pollingIntervalSec: 1,
  rateLimit: null,
  partitioned: false,
  partitionConcurrency: null,
  partitionWorkerConcurrency: null,
  partitionRateLimit: null,
  enqueued: 0,
  pending: 0,
}

function table(
  queues: readonly QueueSummary[],
  options: { role?: Role; schemaVersion?: number; depthCapped?: boolean } = {},
): string {
  const { role = 'admin', schemaVersion = 132, depthCapped = false } = options
  return renderToString(
    <QueueTable
      queues={queues}
      depthCapped={depthCapped}
      queueLimit={1000}
      enqueue={standaloneAvailability('enqueue', role, schemaVersion)}
      remove={queueAvailability('delete', role, schemaVersion)}
      enqueueReasonId="why-enqueue"
      removeReasonId="why-delete"
      onEnqueue={() => undefined}
      onDelete={() => undefined}
    />,
  )
}

function rowOf(html: string, name: string): string {
  const found = new RegExp(`<tr[^>]*data-queue-name="${name}"[\\s\\S]*?</tr>`).exec(html)
  if (found === null) {
    throw new Error(`no row for ${name}`)
  }
  return found[0]
}

function cellOf(row: string, column: string): string {
  const found = new RegExp(`<td[^>]*data-column="${column}"[^>]*>([\\s\\S]*?)</td>`).exec(row)
  if (found === null) {
    throw new Error(`no ${column} cell`)
  }
  return (found[1] as string)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const configured: QueueSummary = {
  ...plain,
  name: 'ts-reports',
  application: 'reports-ts',
  concurrency: 1,
  workerConcurrency: 8,
  pollingIntervalSec: 0.25,
  rateLimit: { limit: 5, periodSec: 60 },
  partitioned: true,
  partitionConcurrency: 3,
  partitionRateLimit: { limit: 2, periodSec: 1.5 },
  enqueued: 12,
  pending: 3,
}

describe('the queue table', () => {
  const html = table([plain, configured])

  it('has a column for every stored setting and for the live depth', () => {
    for (const heading of [
      'Queue',
      'Application',
      'Concurrency',
      'Worker concurrency',
      'Polling interval',
      'Rate limit',
      'Partitioning',
      'Enqueued',
      'Pending',
      'Actions',
    ]) {
      expect(html).toContain(`>${heading}</th>`)
    }
  })

  it('shows each stored value as the person reads it', () => {
    const row = rowOf(html, 'ts-reports')
    expect(cellOf(row, 'application')).toBe('reports-ts')
    expect(cellOf(row, 'concurrency')).toBe('1')
    expect(cellOf(row, 'worker-concurrency')).toBe('8')
    expect(cellOf(row, 'polling')).toBe('250 ms')
    expect(cellOf(row, 'rate-limit')).toBe('5 per 60 s')
    expect(cellOf(row, 'partitioning')).toBe(
      'Partitioned Concurrency per partition: 3 Rate limit per partition: 2 per 1.5 s',
    )
    expect(cellOf(row, 'enqueued')).toBe('12')
    expect(cellOf(row, 'pending')).toBe('3')
  })

  it('says no limit, not bound and not partitioned in words, never an empty cell', () => {
    const row = rowOf(html, 'plain')
    expect(cellOf(row, 'application')).toBe('not bound')
    expect(cellOf(row, 'concurrency')).toBe('no limit')
    expect(cellOf(row, 'worker-concurrency')).toBe('no limit')
    expect(cellOf(row, 'rate-limit')).toBe('no limit')
    expect(cellOf(row, 'partitioning')).toBe('Not partitioned')
    expect(cellOf(row, 'enqueued')).toBe('0')
  })

  it('shows the default "Not partitioned" in normal weight and muted, and right-aligns number headers over number cells', () => {
    const row = rowOf(html, 'plain')
    const paragraph = /<p class="([^"]*)">Not partitioned<\/p>/.exec(row)
    expect(paragraph?.[1]).toContain('text-muted')
    expect(paragraph?.[1]).not.toContain('font-semibold')
    for (const heading of ['Concurrency', 'Worker concurrency', 'Enqueued', 'Pending']) {
      expect(html, heading).toMatch(new RegExp(`<th[^>]*text-right[^>]*>${heading}</th>`))
    }
  })

  it('names the queue on every action button, so a screen reader hears which row it acts on', () => {
    expect(html).toContain('aria-label="Enqueue onto ts-reports"')
    expect(html).toContain('aria-label="Delete queue ts-reports"')
  })

  it('shows a queue with workflows but no stored row as not registered, in words and an icon, without inventing settings', () => {
    const unserved: QueueSummary = { ...plain, name: 'unserved', registered: false, enqueued: 2 }
    const row = rowOf(table([unserved]), 'unserved')
    expect(row).toContain('data-queue-state="not-registered"')
    expect(row).toContain('>Not registered</span>')
    expect(row).toContain('<svg')
    expect(row).toContain('No stored configuration')
    expect(row).not.toContain('data-column="concurrency"')
    expect(cellOf(row, 'enqueued')).toBe('2')
    expect(row).toMatch(/<button[^>]*data-queue-delete="unserved"[^>]*disabled=""/)
    expect(row).toContain('Nothing to delete')
  })

  it('does not call a queue unregistered when its row was simply not looked up', () => {
    const far: QueueSummary = {
      ...plain,
      name: 'far',
      registered: false,
      unverified: true,
      enqueued: 4,
    }
    const row = rowOf(table([far]), 'far')
    expect(row).toContain('data-queue-state="unverified"')
    expect(row).toContain('>Settings not loaded</span>')
    expect(row).toContain('<svg')
    expect(row).toContain('beyond the first 1,000 queues')
    expect(row).not.toContain('not-registered')
    expect(row).not.toContain('no queue row')
    expect(row).not.toMatch(/<button[^>]*data-queue-delete="far"[^>]*disabled=""/)
  })

  it('does not offer Enqueue onto an internal queue, and points the button at the reason', () => {
    const internal: QueueSummary = {
      ...plain,
      name: '_dbos_internal_queue',
      registered: false,
      enqueued: 1,
    }
    const row = rowOf(table([internal]), '_dbos_internal_queue')
    const id = /<p id="([^"]+)"[^>]*data-reason="enqueue-unavailable"/.exec(row)?.[1]
    expect(id).toBeDefined()
    expect(row).toMatch(
      new RegExp(
        `<button[^>]*data-queue-enqueue="_dbos_internal_queue"[^>]*disabled=""[^>]*aria-describedby="${id}"`,
      ),
    )
    expect(row).toContain('internal queues of DBOS')
  })

  it('points the disabled Delete of an unregistered row at its "Nothing to delete" text', () => {
    const unserved: QueueSummary = { ...plain, name: 'unserved', registered: false, enqueued: 2 }
    const row = rowOf(table([unserved]), 'unserved')
    const id = /<p id="([^"]+)"[^>]*data-reason="delete-unavailable"/.exec(row)?.[1]
    expect(id).toBeDefined()
    expect(row).toMatch(
      new RegExp(
        `<button[^>]*data-queue-delete="unserved"[^>]*disabled=""[^>]*aria-describedby="${id}"`,
      ),
    )
  })

  it('marks every depth as a lower bound when the scan was cut at its cap', () => {
    const row = rowOf(table([configured], { depthCapped: true }), 'ts-reports')
    expect(cellOf(row, 'enqueued')).toBe('12+')
    expect(cellOf(row, 'pending')).toBe('3+')
  })

  it('enables Enqueue for an operator and Delete only for an admin', () => {
    const operator = rowOf(table([configured], { role: 'operator' }), 'ts-reports')
    expect(operator).not.toMatch(/<button[^>]*data-queue-enqueue[^>]*disabled=""/)
    expect(operator).toMatch(
      /<button[^>]*data-queue-delete[^>]*disabled=""[^>]*aria-describedby="why-delete"/,
    )
    const admin = rowOf(table([configured], { role: 'admin' }), 'ts-reports')
    expect(admin).not.toMatch(/<button[^>]*data-queue-delete[^>]*disabled=""/)
  })

  it('disables both buttons for a viewer and points each at its reason', () => {
    const row = rowOf(table([configured], { role: 'viewer' }), 'ts-reports')
    expect(row).toMatch(
      /<button[^>]*data-queue-enqueue[^>]*disabled=""[^>]*aria-describedby="why-enqueue"/,
    )
    expect(row).toMatch(
      /<button[^>]*data-queue-delete[^>]*disabled=""[^>]*aria-describedby="why-delete"/,
    )
  })

  it('disables the actions on schema 125, where DBOS actions are not supported', () => {
    const row = rowOf(table([configured], { schemaVersion: 125 }), 'ts-reports')
    expect(row).toMatch(/<button[^>]*data-queue-enqueue[^>]*disabled=""/)
    expect(row).toMatch(/<button[^>]*data-queue-delete[^>]*disabled=""/)
  })

  it('mounts at most one chunk of rows in the first commit, however many queues there are', () => {
    const many = Array.from({ length: rowChunk * 4 }, (_, index) => ({
      ...plain,
      name: `queue-${String(index).padStart(4, '0')}`,
    }))
    expect(table(many).match(/data-queue-name=/g)).toHaveLength(rowChunk)
  })
})

describe('the queue screen states', () => {
  it('says there are no queues', () => {
    expect(renderToString(<QueuesEmpty />)).toContain('No queues')
  })

  it('says why a read failed', () => {
    const html = renderToString(
      <QueuesError
        error={new QueueListError('query_timeout', 'Try again in a moment.')}
        onRetry={() => undefined}
      />,
    )
    expect(html).toContain('The query took too long')
    expect(html).toContain('Try again in a moment.')
    expect(html).toContain('data-error-kind="query_timeout"')
  })

  it('says the table is stale, with the word Stale, when a refresh fails', () => {
    const html = renderToString(
      <QueuesStale
        error={new QueueListError('network', 'The server could not be reached.')}
        updatedAt={0}
        onRetry={() => undefined}
      />,
    )
    expect(html).toContain('>Stale</span>')
    expect(html).toContain('The server could not be reached.')
  })
})

describe('the confirmation to delete a queue', () => {
  const scope = {
    name: 'orders',
    application: null,
    enqueued: 40,
    pending: 2,
    waiting: 42,
    capped: false,
  }

  it('shows how many workflows are waiting, split by status', () => {
    const html = renderToString(<DeleteQueueWarning scope={scope} />)
    expect(html).toContain('data-waiting="42"')
    expect(html).toContain('<strong>42 workflows</strong>')
    expect(html).toContain('40 enqueued')
    expect(html).toContain('2 pending')
    expect(html).toContain('cannot be undone')
  })

  it('says one workflow in the singular', () => {
    const html = renderToString(
      <DeleteQueueWarning scope={{ ...scope, enqueued: 1, pending: 0, waiting: 1 }} />,
    )
    expect(html).toContain('<strong>1 workflow</strong>')
    expect(html).toMatch(/is[^<]*waiting on or running from this/)
  })

  it('says none are waiting, and still warns that deletion is permanent', () => {
    const html = renderToString(
      <DeleteQueueWarning scope={{ ...scope, enqueued: 0, pending: 0, waiting: 0 }} />,
    )
    expect(html).toContain('data-waiting="0"')
    expect(html).toContain('<strong>No workflows</strong>')
    expect(html).toContain('data-delete-permanent')
  })

  it('says more than the cap when the count was cut off', () => {
    expect(waitingWords({ ...scope, waiting: 10_001, capped: true })).toBe(
      'more than 10,000 workflows',
    )
  })

  it('marks the split as lower bounds when the count was cut off', () => {
    const html = renderToString(
      <DeleteQueueWarning
        scope={{ ...scope, enqueued: 9_000, pending: 1_001, waiting: 10_001, capped: true }}
      />,
    )
    expect(html).toContain('<strong>more than 10,000 workflows</strong>')
    expect(html).toContain('9,000+ enqueued')
    expect(html).toContain('1,001+ pending')
  })

  it('says pending workflows keep running and return to ENQUEUED if their executor dies', () => {
    const html = renderToString(<DeleteQueueWarning scope={scope} />)
    expect(html).toContain('Pending ones keep running on their executor')
    expect(html).toContain('puts them back to ENQUEUED')
  })

  it('names the application a queue is bound to', () => {
    const html = renderToString(<DeleteQueueWarning scope={{ ...scope, application: 'shop' }} />)
    expect(html).toContain('bound to the application shop')
  })
})

function withClient(node: React.ReactNode): string {
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>,
  )
}

describe('the Enqueue form opened from a queue row', () => {
  it('has the queue filled in', () => {
    const html = withClient(
      <EnqueueForm
        csrfToken={null}
        connectionId="1"
        initialQueue="ts-orders"
        onClose={() => undefined}
        onDone={() => undefined}
      />,
    )
    expect(html).toMatch(/<input[^>]*data-enqueue-queue[^>]*value="ts-orders"/)
    expect(html).toContain('on queue ts-orders, where it waits as ENQUEUED')
  })

  it('stays empty when opened from the workflow list', () => {
    const html = withClient(
      <EnqueueForm
        csrfToken={null}
        connectionId="1"
        onClose={() => undefined}
        onDone={() => undefined}
      />,
    )
    expect(html).toMatch(/<input[^>]*data-enqueue-queue[^>]*value=""/)
  })
})

describe('the Register queue form', () => {
  const html = withClient(
    <RegisterQueueForm csrfToken={null} onClose={() => undefined} onDone={() => undefined} />,
  )

  it('asks for a name and every limit DBOS stores', () => {
    for (const field of [
      'name',
      'concurrency',
      'worker-concurrency',
      'rate-limit-count',
      'rate-limit-period',
      'polling',
      'partition-concurrency',
      'partition-worker-concurrency',
      'partition-rate-limit-count',
      'partition-rate-limit-period',
    ]) {
      expect(html).toContain(`data-register-${field}`)
    }
  })

  it('cannot be confirmed before a name is typed, and says what it will create', () => {
    expect(html).toMatch(/<button[^>]*data-confirm-action="register-queue"[^>]*disabled=""/)
    expect(html).toContain('<strong>1 queue</strong>')
    expect(html).toContain('never overwritten')
  })
})
