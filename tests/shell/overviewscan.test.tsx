import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PanelFrame } from '../../src/components/overview/PanelFrame'
import { RateChart } from '../../src/components/overview/RateChart'
import type { PanelResponse } from '../../src/overview/client'

const since = Date.UTC(2026, 10, 3, 14, 41)

function frame(scan: { rows: number; cut: boolean; since: number | null }) {
  const data: PanelResponse<'durations'> = {
    panel: 'durations',
    asOfMs: 0,
    range: { fromMs: 0, toMs: 1 },
    rangeLabel: 'in the last 7 days',
    refreshSeconds: 30,
    cache: 'miss',
    data: { names: [], truncated: false, scan },
  }
  return renderToString(
    <PanelFrame
      panel="durations"
      title="Durations"
      state={{
        data,
        failure: undefined,
        isPending: false,
        isFetching: false,
        isRefetchError: false,
        dataUpdatedAt: 0,
        retry: () => undefined,
      }}
    >
      {() => <p>body</p>}
    </PanelFrame>,
  )
}

describe('the overview scan notice', () => {
  it('says in words which rows were read when the range held more than the bound', () => {
    const html = frame({ rows: 250_000, cut: true, since })
    expect(html).toContain('data-scan-notice')
    expect(html).toContain('newest 250,000 workflows of the range (created since Nov 3, 2026')
    expect(html).toContain('Choose a narrower time range')
  })

  it('shows no notice when the figures are exact', () => {
    expect(frame({ rows: 250_000, cut: false, since: null })).not.toContain('data-scan-notice')
  })
})

describe('the rates chart when the read stopped partway', () => {
  const bucket = (startMs: number, coverage: 'read' | 'partial' | 'not-read') => ({
    startMs,
    started: coverage === 'not-read' ? 0 : 3,
    succeeded: 0,
    failed: 0,
    coverage,
  })

  it('hatches the buckets it never read and says "not read" in the table, so a gap is not a zero', () => {
    const html = renderToString(
      <RateChart
        rates={{
          bucketMs: 1000,
          buckets: [bucket(0, 'not-read'), bucket(1000, 'partial'), bucket(2000, 'read')],
          scan: { rows: 5, cut: true, since: 1500 },
        }}
        spanMs={3000}
      />,
    )
    expect(html).toContain('data-coverage="not-read"')
    expect(html).toContain('url(#rate-unread)')
    expect(html).toContain('>not read<')
    expect(html).toContain('(partly read)')
    expect(html).toContain('Hatched buckets are not read')
  })

  it('shows none of it when every bucket was read', () => {
    const html = renderToString(
      <RateChart
        rates={{
          bucketMs: 1000,
          buckets: [bucket(0, 'read'), bucket(1000, 'read')],
          scan: { rows: 5, cut: false, since: null },
        }}
        spanMs={2000}
      />,
    )
    expect(html).not.toContain('not read')
    expect(html).not.toContain('data-rate-unread')
  })
})

describe('the rates chart text size', () => {
  const bucket = (startMs: number, failed: number) => ({
    startMs,
    started: 3,
    succeeded: 2,
    failed,
    coverage: 'read' as const,
  })
  const chart = (failed: number) =>
    renderToString(
      <RateChart
        rates={{
          bucketMs: 1000,
          buckets: [bucket(0, failed), bucket(1000, failed)],
          scan: { rows: 5, cut: false, since: null },
        }}
        spanMs={2000}
      />,
    )

  it('draws labels as HTML text, not SVG text that scales with the screen', () => {
    const html = chart(1)
    expect(html).not.toContain('<text')
    expect(html).not.toContain('viewBox="0 0 600')
    expect(html).toContain('text-[13px]')
  })

  it('collapses a series with no workflows to one line without bars', () => {
    const html = chart(0)
    expect(html).toContain('Failed (diagonal hatch): 0 total')
    const failed = /data-series="failed"[\s\S]*?<\/div>/.exec(html)?.[0]
    expect(failed).toBeDefined()
    expect(failed).not.toContain('<rect')
    expect(/data-series="started"[\s\S]*?<\/div>/.exec(html)?.[0]).toContain('<rect')
  })
})
