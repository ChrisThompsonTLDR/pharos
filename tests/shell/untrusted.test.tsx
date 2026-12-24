import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { renderToString as render } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AuditTable } from '../../src/components/audit/AuditTable'
import { QueueTable } from '../../src/components/queues/QueueTable'
import { ScheduleConfirm } from '../../src/components/schedules/ScheduleConfirm'
import { ScheduleTable } from '../../src/components/schedules/ScheduleTable'
import { DetailPane } from '../../src/components/workflows/DetailPane'
import { WorkflowCard } from '../../src/components/workflows/WorkflowCard'
import { queueAvailability, standaloneAvailability } from '../../src/server/actions/availability'
import type { WorkflowDetail, WorkflowSummary } from '../../src/server/dbos/read'

const now = 1_700_000_000_000
const noop = () => undefined
const rlo = String.fromCodePoint(0x202e)
const zeroWidthSpace = String.fromCodePoint(0x200b)
const reversing = `invoice${rlo}gpj.exe`
const hidden = `wf-${zeroWidthSpace}1`
const reversingEscaped = 'invoice⟨U+202E⟩gpj.exe'
const hiddenEscaped = 'wf-⟨U+200B⟩1'

function renderToString(node: ReactNode): string {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {node}
    </QueryClientProvider>,
  )
}

const invisibleCharacter = new RegExp(
  `[${zeroWidthSpace}${String.fromCodePoint(0x202a)}-${rlo}${String.fromCodePoint(0x2066)}-${String.fromCodePoint(0x2069)}]`,
  'u',
)

function expectEscaped(html: string, ...escapes: string[]) {
  for (const expected of escapes) {
    expect(html).toContain(expected)
  }
  expect(invisibleCharacter.test(visibleText(html))).toBe(false)
}

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ')
}

const summary: WorkflowSummary = {
  id: hidden,
  status: 'SUCCESS',
  name: reversing,
  queue: `pay${rlo}ments`,
  executorId: null,
  applicationVersion: null,
  applicationName: null,
  createdAt: now - 120_000,
  startedAt: null,
  completedAt: null,
  recoveryAttempts: 0,
  bars: [],
}

describe('untrusted names and ids', () => {
  it('are shown with visible escapes in the workflow list', async () => {
    const rootRoute = createRootRoute({
      component: () => (
        <ul>
          <WorkflowCard workflow={summary} asOfMs={now} selected={false} />
        </ul>
      ),
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: '/workflows' }),
      ]),
      history: createMemoryHistory({ initialEntries: ['/workflows'] }),
    })
    await router.load()
    const html = render(<RouterProvider router={router} />)
    expectEscaped(html, reversingEscaped, hiddenEscaped, 'pay⟨U+202E⟩ments')
    expect(html).toContain('<bdi>')
  })

  it('are shown with visible escapes in the workflow detail', () => {
    const { bars: _bars, ...rest } = summary
    const workflow: WorkflowDetail = { ...rest, serialization: null, error: null, errorBytes: null }
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id={workflow.id}
        workflow={workflow}
        error={null}
        updatedAt={now}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={{ view: undefined, error: null }}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expectEscaped(html, reversingEscaped, hiddenEscaped)
  })

  it('are shown with visible escapes in a confirmation', () => {
    const html = renderToString(
      <ScheduleConfirm
        action="delete"
        name={reversing}
        csrfToken={null}
        onClose={noop}
        onDone={noop}
      />,
    )
    expectEscaped(html, reversingEscaped)
  })

  it('are shown with visible escapes in the schedule table', () => {
    const html = renderToString(
      <ScheduleTable
        schedules={[
          {
            name: reversing,
            workflow: hidden,
            cron: '0 3 * * *',
            status: 'ACTIVE',
            queue: null,
            application: null,
            timezone: 'UTC',
            automaticBackfill: false,
            lastFiredAt: null,
            context: { format: 'pickle', bytes: 1 },
          },
        ]}
        controls={{ role: 'admin', schemaVersion: 132, onOpen: noop }}
      />,
    )
    expectEscaped(html, reversingEscaped, hiddenEscaped)
  })

  it('are shown with visible escapes in the queue table', () => {
    const html = renderToString(
      <QueueTable
        queues={[
          {
            name: reversing,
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
          },
        ]}
        depthCapped={false}
        queueLimit={1000}
        enqueue={standaloneAvailability('enqueue', 'admin', 132)}
        remove={queueAvailability('delete', 'admin', 132)}
        enqueueReasonId="why-enqueue"
        removeReasonId="why-delete"
        onEnqueue={noop}
        onDelete={noop}
      />,
    )
    expectEscaped(html, reversingEscaped)
  })

  it('are shown with visible escapes in the audit log', () => {
    const html = renderToString(
      <AuditTable
        entries={[
          {
            id: '7',
            occurredAt: '2026-11-20T08:30:15.123456Z',
            actor: `os${rlo}car`,
            actorId: '4',
            actorRole: 'operator',
            action: 'cancel',
            connectionId: '2',
            connectionName: 'shop',
            targetIds: [hidden],
            targetCount: 1,
            parameters: {},
            outcome: 'succeeded',
            message: null,
            parentId: null,
            detailCount: 0,
          },
        ]}
        onShowDetails={noop}
      />,
    )
    expectEscaped(html, hiddenEscaped, 'os⟨U+202E⟩car')
  })
})
