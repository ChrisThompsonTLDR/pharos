import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BulkBar } from '../../src/components/workflows/BulkBar'
import { WorkflowCard } from '../../src/components/workflows/WorkflowCard'
import type { Role } from '../../src/server/auth/policy'
import type { WorkflowSummary } from '../../src/server/dbos/read'
import { emptySelection, selectAllMatching, selectLoaded } from '../../src/workflows/selection'

const noop = () => undefined

function bar(role: Role, schemaVersion: number, selection = emptySelection): string {
  return renderToString(
    <BulkBar
      role={role}
      schemaVersion={schemaVersion}
      selection={selection}
      loadedCount={50}
      loadedState={selection.ids.size === 50 ? 'all' : 'none'}
      busy={false}
      onToggleLoaded={noop}
      onSelectAllMatching={noop}
      onClear={noop}
      onStart={noop}
    />,
  )
}

function button(html: string, action: string): string {
  const found = new RegExp(`<button[^>]*data-bulk-action="${action}"[^>]*>`).exec(html)
  if (found === null) {
    throw new Error(`no ${action} button`)
  }
  return found[0]
}

const ids = Array.from({ length: 50 }, (_, i) => `w-${i}`)

describe('the bulk bar above the workflow list', () => {
  it('is hidden on a phone until a row is selected', () => {
    expect(bar('operator', 132)).toMatch(/<section[^>]*data-bulk-bar[^>]*max-lg:hidden/)
    expect(bar('operator', 132, selectLoaded(emptySelection, ['a']))).not.toContain('max-lg:hidden')
  })

  it('disables every action with nothing selected and says so in words', () => {
    const html = bar('operator', 132)
    expect(html).toContain('Nothing selected')
    for (const action of ['cancel', 'resume', 'delete']) {
      expect(button(html, action)).toContain('disabled=""')
    }
  })

  it('lets an operator cancel and resume a selection but gives delete the admin role as its reason', () => {
    const html = bar('operator', 132, selectLoaded(emptySelection, ['a', 'b']))
    expect(html).toContain('2 workflows selected')
    expect(button(html, 'cancel')).not.toContain('disabled=""')
    expect(button(html, 'resume')).not.toContain('disabled=""')
    expect(button(html, 'delete')).toContain('disabled=""')
    expect(html).toContain('Bulk delete needs the admin role; you are signed in as operator.')
  })

  it('enables delete for an admin', () => {
    const html = bar('admin', 132, selectLoaded(emptySelection, ['a']))
    expect(button(html, 'delete')).not.toContain('disabled=""')
    expect(html).not.toContain('data-bulk-reason')
  })

  it('disables everything for a viewer, with the role as the reason', () => {
    const html = bar('viewer', 132, selectLoaded(emptySelection, ['a']))
    for (const action of ['cancel', 'resume', 'delete']) {
      expect(button(html, action)).toContain('disabled=""')
    }
    expect(html).toContain('Bulk cancel needs the operator role; you are signed in as viewer.')
  })

  it('disables everything on schema 125, with the schema as the reason', () => {
    const html = bar('admin', 125, selectLoaded(emptySelection, ['a']))
    for (const action of ['cancel', 'resume', 'delete']) {
      expect(button(html, action)).toContain('disabled=""')
    }
    expect(
      html.match(/Actions need DBOS schema 126 or newer; this database is at 125\./g),
    ).toHaveLength(3)
  })

  it('offers to select every workflow matching the filters only once all loaded rows are selected', () => {
    expect(bar('operator', 132)).not.toContain('data-select-matching')
    const html = bar('operator', 132, selectLoaded(emptySelection, ids))
    expect(html).toContain('data-select-matching')
    expect(html).toContain('Select every workflow matching the current filters')
  })

  it('states that the whole filter is selected, as a filter and not as a count of ids', () => {
    const html = bar('operator', 132, selectAllMatching())
    expect(html).toContain('Every workflow matching the current filters is selected')
    expect(html).not.toContain('data-select-matching')
    expect(button(html, 'cancel')).not.toContain('disabled=""')
  })
})

const workflow: WorkflowSummary = {
  id: 'wf-1',
  status: 'PENDING',
  name: 'job',
  queue: null,
  executorId: null,
  applicationVersion: null,
  applicationName: null,
  createdAt: 1,
  startedAt: null,
  completedAt: null,
  recoveryAttempts: 0,
  bars: [],
}

async function inRouter(element: ReactNode): Promise<string> {
  const rootRoute = createRootRoute({ component: () => element })
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: '/workflows' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/workflows'] }),
  })
  await router.load()
  return renderToString(<RouterProvider router={router} />)
}

describe('the row checkbox', () => {
  it('is a labeled native checkbox, so the selected state is a checkmark and not a color', async () => {
    const html = await inRouter(
      <WorkflowCard
        workflow={workflow}
        asOfMs={10}
        selected={false}
        checked={true}
        selectDisabled={false}
        onToggle={noop}
      />,
    )
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*aria-label="Select workflow wf-1"/)
    expect(html).toMatch(/<label[^>]*data-select-hit[^>]*size-\[32px\]/)
    expect(html).toContain('checked=""')
  })

  it('is absent when the list is not selectable', async () => {
    const html = await inRouter(<WorkflowCard workflow={workflow} asOfMs={10} selected={false} />)
    expect(html).not.toContain('type="checkbox"')
  })
})

describe('the workflow card', () => {
  // The section tabs release the list a chunk per frame, and each step re-renders the list route; an unmemoized card re-renders (and rebuilds its router link) for all 1,000 loaded workflows on the click.
  it('is memoized, so a list re-render skips cards whose props did not change', () => {
    expect((WorkflowCard as unknown as { $$typeof: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    )
  })
})
