import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ListError, LoadMoreFailed, StaleBanner } from '../../src/components/workflows/ListStates'
import { WorkflowListError } from '../../src/workflows/client'

const failure = new WorkflowListError('database_unreachable', 'the server refused the connection.')
const noop = () => undefined

describe('list failure views', () => {
  it('says "Load more failed" for a failed Load more, and does not call the list stale', () => {
    const html = renderToString(<LoadMoreFailed error={failure} onRetry={noop} />)
    expect(html).toContain('Load more failed')
    expect(html).toContain('the server refused the connection.')
    expect(html).not.toContain('Stale')
    expect(html).not.toContain('refresh failed')
  })

  it('says the refresh failed, and marks the list stale, for a failed refresh', () => {
    const html = renderToString(<StaleBanner error={failure} updatedAt={0} onRetry={noop} />)
    expect(html).toContain('Stale')
    expect(html).toContain('The refresh failed.')
  })

  it('tells busy connections apart from an unreachable database', () => {
    const busy = renderToString(
      <ListError error={new WorkflowListError('pool_busy', 'All 5 stayed busy.')} onRetry={noop} />,
    )
    const down = renderToString(<ListError error={failure} onRetry={noop} />)
    expect(busy).toContain('The database connections are busy')
    expect(busy).not.toContain('could not be read')
    expect(down).toContain('The DBOS database could not be read')
  })
})
