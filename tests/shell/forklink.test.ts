import { describe, expect, it } from 'vitest'
import { searchForNewWorkflow } from '../../src/components/workflows/ForkedNotice'

describe('the link to a new fork', () => {
  it('leaves the page, the cursors and every filter so the new workflow is in the list', () => {
    const search = searchForNewWorkflow(
      {
        after: 'cursor-a',
        through: 'cursor-t',
        status: ['SUCCESS'],
        queue: ['payments'],
        name: ['checkout'],
        version: ['v1'],
        executor: ['exec-1'],
        user: ['ana'],
        application: 'shop',
        range: '7d',
        workflow: 'old-id',
      },
      'new-id',
    )
    expect(search).toEqual({
      after: undefined,
      through: undefined,
      status: undefined,
      queue: undefined,
      name: undefined,
      version: undefined,
      executor: undefined,
      user: undefined,
      application: undefined,
      range: '7d',
      workflow: 'new-id',
    })
  })
})
