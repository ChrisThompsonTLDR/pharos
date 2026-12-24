import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { announcement, BulkProgress } from '../../src/components/workflows/BulkProgress'
import type { BulkRunView } from '../../src/workflows/bulkActions'

const base: BulkRunView = {
  id: 'r1',
  action: 'cancel',
  state: 'running',
  actor: 'otto',
  startedAtMs: 1,
  finishedAtMs: null,
  selected: 300,
  total: 250,
  succeeded: 100,
  failed: 2,
  skipped: 50,
  unknown: 0,
  remaining: 148,
  batchSize: 100,
  inFlight: ['a', 'b'],
  stopRequested: false,
  message: null,
  failures: [
    { id: 'wf-3', reason: 'Workflow wf-3 is held by another executor' },
    { id: 'wf-9', reason: 'unexpected failure (Error)' },
  ],
  skippedItems: [
    { id: 'wf-1', reason: 'Cancel applies to pending workflows; this one is SUCCESS.' },
  ],
  unknownItems: [],
  listLimit: 500,
  listsUnchanged: false,
}

function render(run: BulkRunView): string {
  const client = new QueryClient()
  client.setQueryData(['bulk-run', run.id], run)
  return renderToString(
    <QueryClientProvider client={client}>
      <BulkProgress runId={run.id} csrfToken={null} onDismiss={() => undefined} />
    </QueryClientProvider>,
  ).replaceAll('<!-- -->', '')
}

function renderFailedPoll(run: BulkRunView, message: string): string {
  const client = new QueryClient()
  const key = ['bulk-run', base.id]
  client.setQueryData(key, run)
  const query = client.getQueryCache().build(client, { queryKey: key })
  query.setState({ ...query.state, status: 'error', error: new Error(message) })
  return renderToString(
    <QueryClientProvider client={client}>
      <BulkProgress runId={base.id} csrfToken={null} onDismiss={() => undefined} />
    </QueryClientProvider>,
  ).replaceAll('<!-- -->', '')
}

describe('a bulk run whose update could not be read', () => {
  it('keeps showing the last numbers, says the update failed and offers a retry', () => {
    const html = renderFailedPoll(base, 'The server could not be reached.')
    expect(html).toContain('Bulk cancel: Running')
    expect(html).toContain('data-run-poll-error')
    expect(html).toContain('The server could not be reached.')
    expect(html).toContain('which continues on the server')
    expect(html).toContain('data-run-retry')
  })
})

describe('what a screen reader hears of a bulk run', () => {
  it('keeps the state as a heading and announces it from a separate status region', () => {
    const html = render(base)
    expect(html).toMatch(/<h3[^>]*>[^<]*(<svg[^>]*>.*?<\/svg>)?[^<]*Bulk cancel: Running/)
    expect(html).not.toMatch(/<h3[^>]*role=/)
    expect(html).toMatch(
      /<p role="status" class="sr-only"[^>]*>Bulk cancel: Running, 40 percent processed\./,
    )
  })

  it('announces a running run only every tenth, and a finished one exactly', () => {
    expect(announcement('cancel', 'running', 41, 100)).toBe(
      'Bulk cancel: Running, 40 percent processed.',
    )
    expect(announcement('cancel', 'running', 49, 100)).toBe(
      announcement('cancel', 'running', 40, 100),
    )
    expect(announcement('delete', 'completed', 250, 250)).toBe(
      'Bulk delete: Finished. 250 of 250 processed.',
    )
  })
})

describe('the progress of a bulk run', () => {
  it('states done, remaining, failed and skipped in words and numbers', () => {
    const html = render(base)
    expect(html).toContain('Bulk cancel: Running')
    expect(html).toMatch(/data-run-done[^>]*>100</)
    expect(html).toMatch(/data-run-remaining[^>]*>148</)
    expect(html).toMatch(/data-run-failed[^>]*>2</)
    expect(html).toMatch(/data-run-skipped[^>]*>50</)
    expect(html).toContain('102 of 250 processed.')
    expect(html).toContain('In flight now: 2 workflows.')
  })

  it('lists failures with their reasons, and skipped ones apart from them', () => {
    const html = render(base)
    expect(html).toContain('Failed: 2')
    expect(html).toContain('Workflow wf-3 is held by another executor')
    expect(html).toContain('unexpected failure (Error)')
    expect(html).toContain('Skipped: 50')
    expect(html).toContain('data-bulk-row="wf-1"')
  })

  it('offers Stop while running, and Dismiss with the stopped message after', () => {
    expect(render(base)).toContain('data-run-stop')
    expect(render(base)).not.toContain('data-run-dismiss')
    const html = render({ ...base, state: 'canceled', inFlight: [], remaining: 50 })
    expect(html).toContain('Stopped on request')
    expect(html).toContain('The run was stopped. 50 workflows did not run.')
    expect(html).toContain('data-run-dismiss')
    expect(html).not.toContain('data-run-stop')
  })

  it('says in words that the audit entries of a run could not be written', () => {
    const html = render({
      ...base,
      state: 'audit_failed',
      inFlight: [],
      message: 'The closing audit entry of this run could not be written: the store refused it.',
    })
    expect(html).toContain('Ended, but its audit entries could not be written')
    expect(html).toContain('The closing audit entry of this run could not be written')
    expect(html).toContain('data-run-dismiss')
  })

  it('says how many are listed when the lists are cut', () => {
    const html = render({ ...base, failed: 900 })
    expect(html).toContain('Showing the first 500; the audit log has every one.')
  })
})
