import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ExecutorHint } from '../../src/components/executors/ExecutorHint'
import {
  ExecutorsEmpty,
  ExecutorsNotice,
  ExecutorsTable,
} from '../../src/components/executors/ExecutorsView'
import { executorsRefetchInterval } from '../../src/executors/useExecutors'
import type { ExecutorSummary } from '../../src/server/dbos/read'

const asOfMs = 10_000_000
const rows: ExecutorSummary[] = [
  {
    executorId: 'exec-a',
    applicationName: 'shop',
    applicationVersion: 'v2',
    lastActivityMs: asOfMs - 150_000,
    activeWorkflows: 3,
  },
  {
    executorId: 'exec-b',
    applicationName: null,
    applicationVersion: null,
    lastActivityMs: asOfMs - 5_000,
    activeWorkflows: 0,
  },
]

describe('the inferred-list notice', () => {
  it('says plainly that the list is inferred from recent executor ids and is not a live registry', () => {
    const html = renderToString(<ExecutorsNotice windowMs={3_600_000} />)
    expect(html).toContain('inferred from recent executor ids')
    expect(html).toContain('not a live registry')
    expect(html).toContain('no executors table')
  })

  it('says that the id "local" can be several processes', () => {
    const html = renderToString(<ExecutorsNotice windowMs={3_600_000} />)
    expect(html).toContain('DBOS__VMID')
    expect(html).toContain('&quot;local&quot;')
    expect(html).toContain('several processes')
  })

  it('names the window the server used, not a fixed one', () => {
    const html = renderToString(<ExecutorsNotice windowMs={7_200_000} />)
    expect(html).toContain('last 2 hours')
    expect(html).not.toContain('last hour')
  })
})

describe('the executors table', () => {
  const html = renderToString(
    <ExecutorsTable executors={rows} asOfMs={asOfMs} windowMs={3_600_000} />,
  )

  it('shows each executor id with its version, last activity and active workflows', () => {
    expect(html).toContain('exec-a')
    expect(html).toContain('v2')
    expect(html).toContain('2 min ago')
    expect(html).toContain('data-active="3"')
    expect(html).toContain('exec-b')
    expect(html).toContain('5 s ago')
  })

  it('says when an executor recorded no version, in words', () => {
    expect(html).toContain('No version recorded')
    expect(html).toContain('No name recorded')
    expect(html).toContain('shop')
  })

  it('has column headers', () => {
    for (const heading of [
      'Executor',
      'Application',
      'Application version',
      'Last activity',
      'Pending workflows (last hour)',
    ]) {
      expect(html).toContain(heading)
    }
  })
})

describe('the empty list', () => {
  it('says no executor id was seen in the last hour', () => {
    const html = renderToString(<ExecutorsEmpty windowMs={3_600_000} />)
    expect(html).toContain('No executor ids seen in the last hour')
    expect(html).toContain('data-state="empty"')
  })
})

describe('the refresh interval', () => {
  it('follows the interval the server reported, in milliseconds', () => {
    expect(
      executorsRefetchInterval({ state: { status: 'success', data: { pollSeconds: 30 } } }),
    ).toBe(30_000)
  })

  it('does not refresh before the first answer, or after a failure', () => {
    expect(executorsRefetchInterval({ state: { status: 'pending', data: undefined } })).toBe(false)
    expect(
      executorsRefetchInterval({ state: { status: 'error', data: { pollSeconds: 30 } } }),
    ).toBe(false)
  })
})

describe('the resume, fork and enqueue hint component', () => {
  it('shows nothing when an executor of the version was seen', () => {
    expect(renderToString(<ExecutorHint hint={{ kind: 'seen' }} />)).toBe('')
  })

  it('warns with an icon and words when no executor of the version was seen', () => {
    const html = renderToString(
      <ExecutorHint
        hint={{ kind: 'none_seen', applicationName: 'shop', version: 'v9', windowMs: 3_600_000 }}
      />,
    )
    expect(html).toContain('role="status"')
    expect(html).toContain('v9')
    expect(html).toContain('No executor')
    expect(html).toContain('<svg')
  })
})
