import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Bar } from '../../src/components/bars/Bar'
import { BarLegend } from '../../src/components/bars/BarLegend'
import { BAR_KINDS, BAR_META } from '../../src/components/bars/fills'

describe('bar fill patterns', () => {
  it('covers completed, failed, running, waiting and cancelled', () => {
    expect(BAR_KINDS).toEqual(['completed', 'failed', 'running', 'waiting', 'cancelled'])
  })

  it.each(BAR_KINDS)('%s has its own pattern class and an accessible name', (kind) => {
    const html = renderToStaticMarkup(<Bar kind={kind} />)
    expect(html).toContain(`bar-${kind}`)
    expect(html).toContain('role="img"')
    expect(html).toContain(`aria-label="${BAR_META[kind].name} (${BAR_META[kind].pattern})"`)
  })

  it('names every pattern differently', () => {
    expect(new Set(BAR_KINDS.map((kind) => BAR_META[kind].pattern)).size).toBe(BAR_KINDS.length)
  })

  it('lists every pattern in the legend with its word', () => {
    const html = renderToStaticMarkup(<BarLegend />)
    for (const kind of BAR_KINDS) {
      expect(html).toContain(`bar-${kind}`)
      expect(html).toContain(`(${BAR_META[kind].pattern})`)
    }
    expect(html.match(/<li/g)).toHaveLength(BAR_KINDS.length)
  })
})
