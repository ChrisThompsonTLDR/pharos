import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { StatusBadge } from '../../src/components/status/StatusBadge'
import { STATUS_META, WORKFLOW_STATUSES } from '../../src/components/status/statuses'

describe('status badges', () => {
  it('covers the eight workflow statuses', () => {
    expect(WORKFLOW_STATUSES).toEqual([
      'SUCCESS',
      'ERROR',
      'PENDING',
      'ENQUEUED',
      'DELAYED',
      'CANCELLED',
      'SUSPENDED',
      'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
    ])
  })

  it.each(WORKFLOW_STATUSES)('%s renders an icon and a word', (status) => {
    const html = renderToStaticMarkup(<StatusBadge status={status} />)
    expect(html).toContain('<svg')
    const text = html
      .replace(/<svg[\s\S]*?<\/svg>/g, '')
      .replace(/<[^>]+>/g, '')
      .trim()
    expect(text).toBe(STATUS_META[status].label)
    expect(text.length).toBeGreaterThan(0)
  })

  it('gives every status its own icon and its own word', () => {
    const icons = new Set(WORKFLOW_STATUSES.map((status) => STATUS_META[status].icon))
    const labels = new Set(WORKFLOW_STATUSES.map((status) => STATUS_META[status].label))
    expect(icons.size).toBe(WORKFLOW_STATUSES.length)
    expect(labels.size).toBe(WORKFLOW_STATUSES.length)
  })
})
