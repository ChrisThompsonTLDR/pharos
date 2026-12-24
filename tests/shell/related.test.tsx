import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RelatedPanel } from '../../src/components/workflows/RelatedPanel'
import type { RelatedWorkflow, WorkflowDetail } from '../../src/server/dbos/read'
import { WorkflowListError } from '../../src/workflows/client'

const now = 1_700_000_000_000

const workflow: WorkflowDetail = {
  id: 'wf-1',
  status: 'SUCCESS',
  name: 'checkout',
  queue: null,
  executorId: null,
  applicationVersion: null,
  applicationName: null,
  createdAt: now - 1_000,
  startedAt: now - 900,
  completedAt: now - 100,
  recoveryAttempts: 1,
  serialization: null,
  error: null,
  errorBytes: null,
}

type Found = Extract<RelatedWorkflow, { found: true }>

function found(id: string, name = 'task', status = 'SUCCESS'): Found {
  return { id, found: true, name, status, createdAt: now - 5_000 }
}

type Seed = {
  parents?: RelatedWorkflow[]
  parentsTruncated?: boolean
  forkSources?: RelatedWorkflow[]
  forkSourcesTruncated?: boolean
  children?: { workflows: Found[]; total: number; more?: boolean }
  forks?: { workflows: Found[]; total: number; more?: boolean }
}

function pagesOf(page: { workflows: Found[]; total: number; more?: boolean }) {
  const last = page.workflows.at(-1)
  return {
    pageParams: [null],
    pages: [
      {
        workflows: page.workflows,
        next:
          page.more === true && last !== undefined
            ? { createdAt: last.createdAt, workflowId: last.id }
            : null,
        total: page.total,
        asOfMs: now,
        pollSeconds: 2,
      },
    ],
  }
}

async function render(seed: Seed): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const empty = { workflows: [], total: 0 }
  client.setQueryData(['workflow-lineage', 'c1', workflow.id], {
    parents: seed.parents ?? [],
    parentsTruncated: seed.parentsTruncated ?? false,
    forkSources: seed.forkSources ?? [],
    forkSourcesTruncated: seed.forkSourcesTruncated ?? false,
    asOfMs: now,
    pollSeconds: 2,
  })
  client.setQueryData(['workflow-children', 'c1', workflow.id], pagesOf(seed.children ?? empty))
  client.setQueryData(['workflow-forks', 'c1', workflow.id], pagesOf(seed.forks ?? empty))
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <RelatedPanel connectionId="c1" workflow={workflow} />
      </QueryClientProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: '/workflows' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/workflows?range=7d'] }),
  })
  await router.load()
  return renderToString(<RouterProvider router={router} />).replaceAll('<!-- -->', '')
}

function sectionOf(html: string, name: string): string {
  const start = html.indexOf(`data-related-section="${name}"`)
  if (start < 0) {
    throw new Error(`no ${name} section`)
  }
  const next = html.indexOf('data-related-section="', start + 1)
  return html.slice(start, next < 0 ? undefined : next)
}

function rows(html: string): string[] {
  return [...html.matchAll(/data-related-row="([^"]*)"/g)].map((m) => m[1] as string)
}

describe('the related tab with no relatives', () => {
  it('shows a clear empty state in each of the four sections', async () => {
    const html = await render({})
    expect(sectionOf(html, 'parent')).toContain(
      'This workflow was not started by another workflow.',
    )
    expect(sectionOf(html, 'children')).toContain('No workflow records this one as its parent.')
    expect(sectionOf(html, 'fork-source')).toContain(
      'This workflow was not forked from another workflow.',
    )
    expect(sectionOf(html, 'forks')).toContain(
      'No workflow has been forked directly from this one.',
    )
    expect(rows(html)).toEqual([])
    expect(html).not.toContain('role="alert"')
  })

  it('shows the four sections in order, each under a heading', async () => {
    const html = await render({})
    const headings = [...html.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map((m) => m[1])
    expect(headings).toEqual(['Parent workflow', 'Child workflows', 'Forked from', 'Direct forks'])
  })
})

describe('the parent and the workflow forked from', () => {
  it('lists the parent with its status, name and a link that selects it', async () => {
    const html = await render({ parents: [found('wf-parent', 'orders', 'ERROR')] })
    const parent = sectionOf(html, 'parent')
    expect(rows(parent)).toEqual(['wf-parent'])
    expect(parent).toContain('orders')
    expect(parent).toContain('data-status="ERROR"')
    const link = /<a [^>]*href="([^"]*)"[^>]*><bdi>wf-parent<\/bdi><\/a>/.exec(parent)
    expect(link?.[1]).toBe('/workflows?range=7d&amp;workflow=wf-parent')
  })

  it('lists the ancestors above the parent nearest first and marks how far up each is', async () => {
    const html = await render({
      parents: [found('wf-parent'), found('wf-grand'), found('wf-root')],
    })
    const parent = sectionOf(html, 'parent')
    expect(rows(parent)).toEqual(['wf-parent', 'wf-grand', 'wf-root'])
    expect(parent).toContain('>parent<')
    expect(parent).toContain('2 levels up')
    expect(parent).toContain('3 levels up')
  })

  it('lists the workflow it was forked from with a link, and the sources of that one', async () => {
    const html = await render({ forkSources: [found('wf-source', 'checkout'), found('wf-origin')] })
    const source = sectionOf(html, 'fork-source')
    expect(rows(source)).toEqual(['wf-source', 'wf-origin'])
    expect(source).toMatch(/<a [^>]*href="\/workflows\?range=7d&amp;workflow=wf-source"/)
  })

  it('shows a parent that no longer exists by id with a label, as plain text and not as an error', async () => {
    const html = await render({
      parents: [{ id: 'wf-gone', found: false }],
      forkSources: [{ id: 'wf-gone-source', found: false }],
    })
    for (const [name, id] of [
      ['parent', 'wf-gone'],
      ['fork-source', 'wf-gone-source'],
    ] as const) {
      const part = sectionOf(html, name)
      expect(part).toContain(`data-related-row="${id}"`)
      expect(part).toContain('data-related-missing')
      expect(part).toContain('no longer exists')
      expect(part).toContain(id)
      expect(part).not.toContain('<a ')
      expect(part).not.toContain('data-related-empty')
    }
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('data-state="error"')
  })

  it('says when a chain is longer than the part shown', async () => {
    const html = await render({ parents: [found('wf-parent')], parentsTruncated: true })
    expect(sectionOf(html, 'parent')).toContain('data-related-truncated')
  })
})

describe('the child workflows and the forks', () => {
  const children = Array.from({ length: 200 }, (_, i) =>
    found(`child-${String(i).padStart(3, '0')}`, 'child_task'),
  )

  it('shows how many of the total are loaded and offers the rest, as 200 of 300', async () => {
    const html = await render({ children: { workflows: children, total: 300, more: true } })
    const part = sectionOf(html, 'children')
    expect(part).toContain('data-related-shown="200"')
    expect(part).toContain('data-related-total="300"')
    expect(part.replace(/<[^>]+>/g, '')).toContain('Showing 200 of 300 child workflows')
    expect(part).toContain('Load more child workflows')
  })

  it('mounts only the first 50 rows of a loaded page, the rest follow in later tasks', async () => {
    const html = await render({ children: { workflows: children, total: 300, more: true } })
    expect(rows(sectionOf(html, 'children'))).toHaveLength(50)
  })

  it('offers no load more once every child is loaded', async () => {
    const html = await render({
      children: { workflows: children.slice(0, 3), total: 3 },
    })
    const part = sectionOf(html, 'children')
    expect(part).not.toContain('Load more')
    expect(part.replace(/<[^>]+>/g, '')).toContain('Showing 3 of 3 child workflows')
  })

  it('says child workflow, not child workflows, for a single one', async () => {
    const html = await render({ children: { workflows: [found('only')], total: 1 } })
    expect(sectionOf(html, 'children').replace(/<[^>]+>/g, '')).toContain(
      'Showing 1 of 1 child workflow',
    )
    expect(sectionOf(html, 'children')).not.toContain('child workflows<')
  })

  it('links each child so a click selects it', async () => {
    const html = await render({ children: { workflows: [found('child-a')], total: 1 } })
    expect(sectionOf(html, 'children')).toMatch(
      /<a [^>]*href="\/workflows\?range=7d&amp;workflow=child-a"/,
    )
  })

  it('lists the forks made from the workflow with a link and a count', async () => {
    const html = await render({
      forks: { workflows: [found('fork-a', 'checkout'), found('fork-b', 'checkout')], total: 2 },
    })
    const part = sectionOf(html, 'forks')
    expect(rows(part)).toEqual(['fork-a', 'fork-b'])
    expect(part.replace(/<[^>]+>/g, '')).toContain('Showing 2 of 2 forks')
    expect(part).toMatch(/<a [^>]*href="\/workflows\?range=7d&amp;workflow=fork-b"/)
  })

  it('names the workflow in the link for a screen reader', async () => {
    const html = await render({
      children: { workflows: [found('child-a', 'child_task')], total: 1 },
    })
    expect(sectionOf(html, 'children')).toContain('aria-label="child_task, child-a"')
  })

  it('shows the total of the latest page that counted, not the number of rows it holds', async () => {
    const html = await render({ children: { workflows: children.slice(0, 5), total: 2 } })
    expect(sectionOf(html, 'children')).toContain('data-related-total="2"')
  })
})

async function renderFailed(failed: 'children' | 'lineage'): Promise<string> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  })
  const error = new WorkflowListError('query_timeout', 'The query took too long.')
  if (failed === 'children') {
    client.setQueryData(['workflow-lineage', 'c1', workflow.id], {
      parents: [],
      parentsTruncated: false,
      forkSources: [],
      forkSourcesTruncated: false,
      asOfMs: now,
      pollSeconds: 2,
    })
  }
  client
    .getQueryCache()
    .build(client, { queryKey: [`workflow-${failed}`, 'c1', workflow.id] })
    .setState({ status: 'error', error, fetchStatus: 'idle', data: undefined })
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <RelatedPanel connectionId="c1" workflow={workflow} />
      </QueryClientProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: '/workflows' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/workflows'] }),
  })
  await router.load()
  return renderToString(<RouterProvider router={router} />)
}

describe('a section that failed to load', () => {
  it('shows the error with a retry control in that section only', async () => {
    const html = await renderFailed('children')
    expect(sectionOf(html, 'children')).toContain('data-error-kind="query_timeout"')
    expect(sectionOf(html, 'children')).toContain('Try again')
    expect(sectionOf(html, 'parent')).not.toContain('role="alert"')
    expect(sectionOf(html, 'forks')).not.toContain('role="alert"')
  })

  it('shows one alert with one retry when the parents and the fork sources both failed', async () => {
    const html = await renderFailed('lineage')
    expect(html.match(/role="alert"/g)).toHaveLength(1)
    expect(html.match(/Try again/g)).toHaveLength(1)
    expect(sectionOf(html, 'lineage')).toContain('data-error-kind="query_timeout"')
  })
})
