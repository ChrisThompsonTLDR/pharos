import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { renderToString as render } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DeleteConfirm, DeleteWarning } from '../../src/components/workflows/DeleteConfirm'
import { DetailPane } from '../../src/components/workflows/DetailPane'
import { FacetRail } from '../../src/components/workflows/FacetRail'
import type { Role } from '../../src/server/auth/policy'
import type { WorkflowDetail } from '../../src/server/dbos/read'
import { WorkflowListError } from '../../src/workflows/client'
import { announceDeletion, clearDeletionNotice } from '../../src/workflows/deletionNotice'

const now = 1_700_000_000_000
const noop = () => undefined
const noExecutors = { view: undefined, error: null }

function renderToString(node: ReactNode): string {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {node}
    </QueryClientProvider>,
  )
}

const base: WorkflowDetail = {
  id: 'wf-1',
  status: 'SUCCESS',
  name: 'checkout',
  queue: 'payments',
  executorId: 'exec-9',
  applicationVersion: 'v7',
  applicationName: 'shop',
  createdAt: now - 120_000,
  startedAt: now - 119_000,
  completedAt: now - 117_000,
  recoveryAttempts: 1,
  serialization: null,
  error: null,
  errorBytes: null,
}

function pane(
  workflow: Partial<WorkflowDetail> = {},
  role: Role = 'operator',
  schemaVersion = 132,
) {
  return renderToString(
    <DetailPane
      connectionId="c1"
      id={workflow.id ?? base.id}
      workflow={{ ...base, ...workflow }}
      error={null}
      updatedAt={now}
      asOfMs={now}
      actorRole={role}
      schemaVersion={schemaVersion}
      csrfToken={null}
      executors={noExecutors}
      onClose={noop}
      onRetry={noop}
    />,
  )
}

function chip(html: string, name: string): string {
  const found = new RegExp(`<li[^>]*data-chip="${name}"[^>]*>(.*?)</li>`).exec(html)
  if (found === null) {
    throw new Error(`no ${name} chip in the pane`)
  }
  return (
    found[1]
      ?.replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() ?? ''
  )
}

describe('the detail pane of a selected workflow', () => {
  it('shows the status as icon and word, the name, the id and a copy control', () => {
    const html = pane()
    expect(html).toMatch(/data-status="SUCCESS"/)
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/)
    expect(html).toContain('SUCCESS')
    expect(html).toContain('checkout')
    expect(html).toMatch(/data-selected-id[^>]*><bdi>wf-1<\/bdi></)
    expect(html).toMatch(/<button[^>]*aria-label="Copy workflow id"/)
  })

  it('keeps a long workflow id on one line, truncated with the whole id in a title', () => {
    const id = '0192e0a1-82c9-9f47-73bf-a5c1d2e3f4a5-extra-long-suffix'
    const tag = /<p[^>]*data-selected-id[^>]*>/.exec(pane({ id }))?.[0] ?? ''
    expect(tag).toContain('truncate')
    expect(tag).not.toContain('break-all')
    expect(tag).toContain(`title="${id}"`)
  })

  it('has a chip each for queue, application, version, executor, age and duration', () => {
    const html = pane()
    expect(chip(html, 'queue')).toBe('Queue payments')
    expect(chip(html, 'application')).toBe('Application shop')
    expect(chip(html, 'version')).toBe('Version v7')
    expect(chip(html, 'executor')).toBe('Executor exec-9')
    expect(chip(html, 'age')).toBe('Age 2 min ago')
    expect(chip(html, 'duration')).toBe('Duration 2.0 s')
  })

  it('says "none" for a chip whose value is not stored', () => {
    const html = pane({ queue: null, applicationName: null, executorId: null })
    expect(chip(html, 'queue')).toBe('Queue none')
    expect(chip(html, 'application')).toBe('Application none')
    expect(chip(html, 'executor')).toBe('Executor none')
  })

  it.each([
    ['py_pickle', 'Python'],
    ['js_superjson', 'TypeScript'],
  ])('names the language for the proven format %s', (serialization, language) => {
    expect(chip(pane({ serialization }), 'language')).toBe(`Language ${language}`)
    expect(pane({ serialization })).not.toContain('language unknown')
  })

  it.each([['portable_json'], [null], ['something_new']])(
    'says "language unknown" and never guesses for the format %s',
    (serialization) => {
      const html = pane({ serialization })
      expect(chip(html, 'language')).toBe('language unknown')
      expect(html).not.toContain('Python')
      expect(html).not.toContain('TypeScript')
    },
  )

  it('shows no failure block for a workflow that succeeded', () => {
    expect(pane()).not.toContain('data-failure')
  })

  it('shows the error and the attempts at the top for a failed workflow, before the chips', () => {
    const stored = JSON.stringify({ json: { name: 'Error', message: 'card declined' } })
    const html = pane({
      status: 'ERROR',
      serialization: 'js_superjson',
      error: stored,
      errorBytes: stored.length,
      recoveryAttempts: 4,
    })
    expect(html).toContain('data-failure')
    expect(html).toContain('card declined')
    expect(html).toMatch(/data-attempts="4"/)
    expect(html.indexOf('data-failure')).toBeLessThan(html.indexOf('data-chip="queue"'))
  })

  it('states an exhausted retry count as a failure too', () => {
    const html = pane({ status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', recoveryAttempts: 101 })
    expect(html).toContain('data-failure')
    expect(html).toMatch(/data-attempts="101"/)
  })

  it('labels a pickled error and never prints its bytes', () => {
    const html = pane({
      status: 'ERROR',
      serialization: 'py_pickle',
      error: 'gASVBQ==',
      errorBytes: 8,
    })
    expect(html).toContain('pickled, not decoded')
    expect(html).toContain('8 bytes')
    expect(html).not.toContain('gASVBQ==')
  })

  it('says when a failed workflow stored no error text', () => {
    expect(pane({ status: 'ERROR' })).toContain('No error text is stored')
  })

  it('says when the error is too large to show', () => {
    const html = pane({ status: 'ERROR', error: null, errorBytes: 300_000 })
    expect(html).toContain('too large to show here')
    expect(html).not.toContain('load only on request')
    expect(html).toContain('not shown here')
    expect(html).toContain('293 KiB')
  })

  it('escapes the stored error text instead of rendering it', () => {
    const html = pane({ status: 'ERROR', error: '<img src=x onerror=alert(1)>', errorBytes: 28 })
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x')
  })

  it('shows the five actions and the tabs, with the steps loading in the open one', () => {
    const html = pane()
    expect(html).toMatch(/data-slot="actions"/)
    for (const action of ['cancel', 'resume', 'fork', 'rewind', 'delete']) {
      expect(html).toMatch(new RegExp(`<button[^>]*data-action="${action}"`))
    }
    expect(html).toMatch(/role="tablist"/)
    for (const tab of ['Timeline', 'Steps', 'Input / Output', 'Events and streams', 'Related']) {
      expect(html).toContain(tab)
    }
    expect(html).toMatch(/data-slot="tab-panel"/)
    expect(html).toContain('Loading steps')
  })

  it('opens on the timeline tab and enables steps, input / output, events and streams, and related', () => {
    const html = pane()
    const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0])
    expect(tabs).toHaveLength(5)
    const state = (label: string) => {
      const found = tabs.find((t) => t.includes(`id="detail-tab-${label}"`))
      if (found === undefined) throw new Error(`no ${label} tab`)
      return found
    }
    expect(state('timeline')).toContain('aria-selected="true"')
    expect(state('timeline')).toContain('tabindex="0"')
    expect(state('steps')).toContain('tabindex="-1"')
    expect(state('steps')).not.toContain('disabled')
    expect(state('payload')).toContain('tabindex="-1"')
    expect(state('payload')).not.toContain('disabled')
    expect(state('events')).toContain('tabindex="-1"')
    expect(state('events')).not.toContain('disabled')
    expect(state('related')).toContain('tabindex="-1"')
    expect(state('related')).not.toContain('disabled')
  })
})

function actionOf(html: string, action: string) {
  const button = new RegExp(`<button([^>]*)data-action="${action}"([^>]*)>`).exec(html)
  if (button === null) {
    throw new Error(`no ${action} button in the pane`)
  }
  const attributes = `${button[1]}${button[2]}`
  const reason = new RegExp(`<p[^>]*data-reason="${action}"[^>]*>(.*?)</p>`).exec(html)
  return {
    disabled: /\sdisabled(=|\s|$)/.test(attributes),
    reason: reason?.[1]?.replace(/<[^>]+>/g, '') ?? null,
    describedBy: /aria-describedby="([^"]+)"/.exec(attributes)?.[1] ?? null,
    reasonId: new RegExp(`<p id="([^"]+)"[^>]*data-reason="${action}"`).exec(html)?.[1] ?? null,
  }
}

const cancelable = ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED']
const everyStatus = [
  'SUCCESS',
  'ERROR',
  'PENDING',
  'ENQUEUED',
  'DELAYED',
  'CANCELLED',
  'SUSPENDED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
]

describe('the actions in the detail pane', () => {
  it.each(everyStatus)('enables Cancel for an operator only when %s can be canceled', (status) => {
    const cancel = actionOf(pane({ status }, 'operator'), 'cancel')
    if (cancelable.includes(status)) {
      expect(cancel).toMatchObject({ disabled: false, reason: null })
    } else {
      expect(cancel.disabled).toBe(true)
      expect(cancel.reason).toBe(
        `Cancel applies to pending, enqueued, delayed or suspended workflows; this one is ${status}.`,
      )
    }
  })

  it.each(everyStatus)(
    'disables every action for a viewer of a %s workflow, with the role as the reason',
    (status) => {
      const html = pane({ status }, 'viewer')
      for (const action of ['cancel', 'resume', 'fork', 'rewind']) {
        const found = actionOf(html, action)
        expect(found.disabled).toBe(true)
        expect(found.reason).toContain('needs the operator role; you are signed in as viewer')
      }
      expect(actionOf(html, 'delete').reason).toContain('needs the admin role')
    },
  )

  it.each(everyStatus)('enables Delete for an admin only on a finished %s workflow', (status) => {
    const found = actionOf(pane({ status }, 'admin'), 'delete')
    if (['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(status)) {
      expect(found).toMatchObject({ disabled: false, reason: null })
    } else {
      expect(found.disabled).toBe(true)
      expect(found.reason).toContain('applies to finished workflows')
    }
  })

  it.each(everyStatus)('never enables Delete for an operator on a %s workflow', (status) => {
    const found = actionOf(pane({ status }, 'operator'), 'delete')
    expect(found.disabled).toBe(true)
    expect(found.reason).toContain('needs the admin role; you are signed in as operator')
  })

  it.each(everyStatus)('enables Fork for an operator on a %s workflow', (status) => {
    expect(actionOf(pane({ status }, 'operator'), 'fork')).toMatchObject({
      disabled: false,
      reason: null,
    })
  })

  it.each(everyStatus)(
    'enables Resume only for a canceled or out of retries %s workflow',
    (status) => {
      const resume = actionOf(pane({ status }, 'operator'), 'resume')
      if (['CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(status)) {
        expect(resume).toMatchObject({ disabled: false, reason: null })
      } else {
        expect(resume.disabled).toBe(true)
        expect(resume.reason).toContain(`this one is ${status}`)
      }
    },
  )

  it.each(everyStatus)(
    'enables Rewind only for a finished %s workflow, and says to cancel the others first',
    (status) => {
      const rewind = actionOf(pane({ status }, 'operator'), 'rewind')
      if (['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(status)) {
        expect(rewind).toMatchObject({ disabled: false, reason: null })
      } else {
        expect(rewind.disabled).toBe(true)
        expect(rewind.reason).toContain('cancel it first')
      }
    },
  )

  it.each(everyStatus)(
    'disables every action on a schema 125 database for an operator of a %s workflow and says why',
    (status) => {
      const html = pane({ status }, 'operator', 125)
      for (const action of ['cancel', 'resume', 'fork', 'rewind']) {
        const found = actionOf(html, action)
        expect(found.disabled).toBe(true)
        expect(found.reason).toBe(
          'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
        )
      }
    },
  )

  it('shows the reason as text beside the control, tied to it for a screen reader, not as color alone', () => {
    const html = pane({ status: 'SUCCESS' }, 'operator')
    const cancel = actionOf(html, 'cancel')
    expect(cancel.reason).toContain('SUCCESS')
    expect(cancel.describedBy).not.toBeNull()
    expect(cancel.describedBy).toBe(cancel.reasonId)
    expect(html).toMatch(/lucide-ban[^>]*aria-hidden="true"[^>]*>.*?<\/svg> (<!-- -->)?Cancel/)
  })
})

const executorsView = (
  executors: { applicationName: string | null; applicationVersion: string | null }[],
  truncated = false,
) => ({
  executors: executors.map((e) => ({
    executorId: 'exec-1',
    applicationName: e.applicationName,
    applicationVersion: e.applicationVersion,
    lastActivityMs: now - 1_000,
    activeWorkflows: 0,
  })),
  windowMs: 3_600_000,
  asOfMs: now,
  scanCap: 10_000,
  truncated,
})

function enqueuedPane(executors: Parameters<typeof DetailPane>[0]['executors']) {
  return renderToString(
    <DetailPane
      connectionId="c1"
      id="wf-1"
      workflow={{ ...base, status: 'ENQUEUED' }}
      error={null}
      updatedAt={now}
      asOfMs={now}
      actorRole="operator"
      schemaVersion={132}
      csrfToken={null}
      executors={executors}
      onClose={noop}
      onRetry={noop}
    />,
  )
}

describe('the hint for a workflow that stays enqueued', () => {
  it('says no executor of the application version was seen, in words and with an icon', () => {
    const html = enqueuedPane({
      view: executorsView([{ applicationName: 'shop', applicationVersion: 'v6' }]),
      error: null,
    })
    expect(html).toContain('data-executor-hint="none_seen"')
    expect(html).toContain('application shop version v7')
    expect(html).toContain('may wait until one starts')
    expect(html).toContain('<svg')
  })

  it('shows nothing when an executor of that application and version was seen', () => {
    const html = enqueuedPane({
      view: executorsView([{ applicationName: 'shop', applicationVersion: 'v7' }]),
      error: null,
    })
    expect(html).not.toContain('data-executor-hint')
  })

  it('does not claim the executors are missing when the scan stopped at its row limit', () => {
    const html = enqueuedPane({ view: executorsView([], true), error: null })
    expect(html).toContain('data-executor-hint="unverified"')
    expect(html).toContain('one may still be running')
  })

  it('says so when the executors could not be read, instead of staying silent', () => {
    const html = enqueuedPane({ view: undefined, error: 'The server could not be reached.' })
    expect(html).toContain('data-executor-hint="unknown"')
    expect(html).toContain('could not be checked: The server could not be reached.')
  })

  it('shows the read error even when an older answer is still held', () => {
    const html = enqueuedPane({
      view: executorsView([{ applicationName: 'shop', applicationVersion: 'v7' }]),
      error: 'The server could not be reached.',
    })
    expect(html).toContain('data-executor-hint="unknown"')
  })

  it('shows no hint for a workflow that is not enqueued', () => {
    const html = pane({ status: 'PENDING' })
    expect(html).not.toContain('data-executor-hint')
  })
})

describe('the other states of the detail pane', () => {
  it('invites a selection when none is made', () => {
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id={undefined}
        workflow={undefined}
        error={null}
        updatedAt={now}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expect(html).toContain('data-pane="empty"')
    expect(html).toContain('Select a workflow')
  })

  it('says it is loading while the first read is out, and still shows the id', () => {
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id="wf-9"
        workflow={undefined}
        error={null}
        updatedAt={0}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expect(html).toContain('data-pane="loading"')
    expect(html).toContain('Loading workflow')
    expect(html).toMatch(/data-selected-id[^>]*><bdi>wf-9<\/bdi></)
  })

  it('says a deleted workflow no longer exists, with the id and a way out', () => {
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id="wf-gone"
        workflow={undefined}
        error={new WorkflowListError('not_found', 'This workflow no longer exists.')}
        updatedAt={now}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expect(html).toContain('data-pane="missing"')
    expect(html).toContain('no longer exists')
    expect(html).toMatch(/data-selected-id[^>]*><bdi>wf-gone<\/bdi></)
    expect(html).toContain('Clear the selection')
  })

  it('shows a read failure with its reason and a retry, not the missing state', () => {
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id="wf-1"
        workflow={undefined}
        error={new WorkflowListError('query_timeout', 'The query ran past the limit.')}
        updatedAt={now}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expect(html).toContain('data-pane="error"')
    expect(html).toContain('The query ran past the limit.')
    expect(html).toContain('Try again')
    expect(html).not.toContain('data-pane="missing"')
  })
})

describe('a failed refresh of the detail', () => {
  it('keeps the last detail on screen under a stale banner, not an empty pane', () => {
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id="wf-1"
        workflow={base}
        error={new WorkflowListError('database_unreachable', 'the server refused the connection.')}
        updatedAt={now}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expect(html).toContain('data-state="stale"')
    expect(html).toContain('The refresh failed.')
    expect(html.replace(/<!-- -->/g, '')).toContain('The detail below is from')
    expect(html).toContain('data-pane="selected"')
    expect(html).toContain('checkout')
    expect(html).toContain('Try again')
  })

  it('shows no banner when the refresh worked', () => {
    expect(pane()).not.toContain('data-state="stale"')
  })

  it('still says the workflow no longer exists when the refresh finds it gone', () => {
    const html = renderToString(
      <DetailPane
        connectionId="c1"
        id="wf-1"
        workflow={base}
        error={new WorkflowListError('not_found', 'gone')}
        updatedAt={now}
        asOfMs={now}
        actorRole="operator"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )
    expect(html).toContain('data-pane="missing"')
  })
})

describe('the facet rail column', () => {
  it('is reserved with a clear state before the counts have loaded', () => {
    const html = renderToString(
      <FacetRail
        facets={null}
        filters={{}}
        expanded={[]}
        onToggle={noop}
        onExpand={noop}
        onCollapse={noop}
      />,
    )
    expect(html).toContain('data-pane="facets"')
    expect(html).toContain('Counts appear when they have loaded')
  })
})

describe('the deletion confirmation', () => {
  const alone = {
    workflowId: 'wf-1',
    status: 'SUCCESS',
    includesChildren: false,
    affected: 1,
    scope: 'abc',
  }

  it('states that deletion is permanent and how many workflows go, one for a workflow alone', () => {
    const html = renderToString(<DeleteWarning scope={alone} schemaVersion={132} />)
    expect(html).toContain('data-delete-permanent')
    expect(html).toContain('Deletion is permanent')
    expect(html).toContain('cannot be undone')
    expect(html).toMatch(/data-affected="1"/)
    expect(html).toContain('<strong>1 workflow</strong>')
    expect(html).toContain('Its children are not deleted')
  })

  it('states the count that includes the children when they are chosen', () => {
    const html = renderToString(
      <DeleteWarning
        scope={{ ...alone, includesChildren: true, affected: 301 }}
        schemaVersion={132}
      />,
    )
    expect(html).toContain('Deletion is permanent')
    expect(html).toMatch(/data-affected="301"/)
    expect(html).toContain('<strong>301 workflows</strong>')
    expect(html).toContain('every child and grandchild')
    expect(html).not.toContain('Its children are not deleted')
  })

  it('says objects stored for the workflow in an external store remain, from schema 131 only', () => {
    expect(renderToString(<DeleteWarning scope={alone} schemaVersion={131} />)).toContain(
      'storeExternalObject',
    )
    expect(renderToString(<DeleteWarning scope={alone} schemaVersion={130} />)).not.toContain(
      'storeExternalObject',
    )
  })

  it('describes the dialog by its permanence warning once the count is known', () => {
    const html = renderToString(<DeleteWarning scope={alone} id="warn-1" schemaVersion={132} />)
    expect(html).toMatch(/<p[^>]*id="warn-1"[^>]*data-delete-permanent/)
  })

  it('opens counting, with the confirm button off until the count is known and a child option unchecked', () => {
    const html = renderToString(
      <DeleteConfirm
        workflowId="wf-1"
        schemaVersion={132}
        csrfToken={null}
        onClose={noop}
        onDone={noop}
      />,
    )
    expect(html).toContain('data-confirm="delete"')
    expect(html).toContain('Delete this workflow permanently?')
    expect(html).toContain('Counting the workflows this affects')
    expect(html).toMatch(/<input[^>]*type="checkbox"/)
    expect(html).not.toMatch(/<input[^>]*checked/)
    expect(html).toContain('Also delete its child workflows')
    expect(html).toMatch(/<button[^>]*data-confirm-action="delete"[^>]*disabled/)
    expect(html).toContain('Do not delete')
  })
})

describe('the pane of a workflow that was just deleted', () => {
  const missing = (id: string) =>
    renderToString(
      <DetailPane
        connectionId="c1"
        id={id}
        workflow={undefined}
        error={new WorkflowListError('not_found', 'This workflow no longer exists.')}
        updatedAt={now}
        asOfMs={now}
        actorRole="admin"
        schemaVersion={132}
        csrfToken={null}
        executors={noExecutors}
        onClose={noop}
        onRetry={noop}
      />,
    )

  it('shows the deleted count, which survives the pane that replaces the action bar', () => {
    announceDeletion({ id: 'wf-del', tone: 'done', message: 'Deleted 6 workflows.' })
    const html = missing('wf-del')
    clearDeletionNotice()
    expect(html).toContain('data-pane="missing"')
    expect(html).toMatch(/role="status"[^>]*data-action-done/)
    expect(html).toContain('Deleted 6 workflows.')
    expect(html).toContain('no longer exists')
  })

  it('shows a warning, such as a failed read-back or a missing audit entry, in the same place', () => {
    announceDeletion({
      id: 'wf-del',
      tone: 'warning',
      message: 'The action succeeded, but its outcome could not be written to the audit log.',
    })
    const html = missing('wf-del')
    clearDeletionNotice()
    expect(html).toMatch(/role="status"[^>]*data-action-warning/)
    expect(html).toContain('could not be written to the audit log')
  })

  it('shows nothing about another workflow', () => {
    announceDeletion({ id: 'wf-other', tone: 'done', message: 'Deleted 1 workflow.' })
    const html = missing('wf-del')
    clearDeletionNotice()
    expect(html).not.toContain('Deleted 1 workflow.')
  })
})
