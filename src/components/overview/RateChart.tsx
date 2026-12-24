import { useLayoutEffect, useRef, useState } from 'react'
import { barHeight, bucketTime } from '../../overview/format'
import type { OverviewRates } from '../../server/dbos/read'
import { formatCount, formatDuration } from '../../workflows/format'
import { BAR_META, type BarKind } from '../bars/fills'

const series = [
  { key: 'started', label: 'Started', kind: 'running' },
  { key: 'succeeded', label: 'Succeeded', kind: 'completed' },
  { key: 'failed', label: 'Failed', kind: 'failed' },
] as const satisfies readonly {
  key: keyof OverviewRates['buckets'][number]
  label: string
  kind: BarKind
}[]

const barArea = 40
const initialWidth = 600

function patternFill(kind: BarKind): string {
  return kind === 'completed' ? 'currentColor' : `url(#rate-${kind})`
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(initialWidth)
  useLayoutEffect(() => {
    const node = ref.current
    if (node === null) {
      throw new Error('the rate chart has no element to measure')
    }
    setWidth(node.clientWidth)
    const observer = new ResizeObserver(() => setWidth(node.clientWidth))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return { ref, width }
}

export function RateChart({ rates, spanMs }: { rates: OverviewRates; spanMs: number }) {
  const { ref, width } = useWidth()
  const slot = width / rates.buckets.length
  return (
    <div>
      <svg width="0" height="0" aria-hidden="true" className="absolute">
        <defs>
          <pattern
            id="rate-failed"
            width="6"
            height="6"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
            className="text-danger"
          >
            <rect width="6" height="6" fill="none" />
            <rect width="2" height="6" fill="currentColor" />
          </pattern>
          <pattern
            id="rate-unread"
            width="6"
            height="6"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-45)"
            className="text-muted"
          >
            <rect width="6" height="6" fill="none" />
            <rect width="1" height="6" fill="currentColor" />
          </pattern>
          <pattern
            id="rate-running"
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            className="text-info"
          >
            <rect width="5" height="5" fill="none" />
            <rect width="2" height="5" fill="currentColor" />
          </pattern>
        </defs>
      </svg>
      <div
        ref={ref}
        data-rate-chart
        role="img"
        aria-label="Started, succeeded and failed workflows per time bucket; the same numbers are in the table below"
        className="flex flex-col gap-[10px]"
      >
        {series.map((entry) => {
          const max = Math.max(...rates.buckets.map((bucket) => bucket[entry.key]))
          const total = rates.buckets.reduce((sum, bucket) => sum + bucket[entry.key], 0)
          const collapsed =
            total === 0 && rates.buckets.every((bucket) => bucket.coverage === 'read')
          const label = `${entry.label} (${BAR_META[entry.kind].pattern}): ${total} total`
          return (
            <div key={entry.key} data-series={entry.key} className={BAR_META[entry.kind].textClass}>
              <p className="text-[13px] leading-[18px] font-semibold">
                {collapsed ? label : `${label}, at most ${max} in a bucket`}
              </p>
              {!collapsed && (
                <svg
                  aria-hidden="true"
                  width={width}
                  height={barArea + 1}
                  className="mt-[2px] block"
                >
                  <line
                    x1="0"
                    x2={width}
                    y1={barArea}
                    y2={barArea}
                    stroke="currentColor"
                    strokeOpacity="0.4"
                  />
                  {rates.buckets.map((bucket, index) => {
                    if (bucket.coverage === 'not-read') {
                      return (
                        <rect
                          key={bucket.startMs}
                          data-bucket={bucket.startMs}
                          data-coverage="not-read"
                          x={index * slot + 1}
                          y={0}
                          width={slot - 2}
                          height={barArea}
                          fill="url(#rate-unread)"
                          stroke="currentColor"
                          strokeOpacity="0.4"
                          strokeDasharray="2 2"
                        />
                      )
                    }
                    const h = barHeight(bucket[entry.key], max, barArea)
                    return (
                      <rect
                        key={bucket.startMs}
                        data-bucket={bucket.startMs}
                        data-value={bucket[entry.key]}
                        data-coverage={bucket.coverage}
                        strokeDasharray={bucket.coverage === 'partial' ? '3 2' : undefined}
                        x={index * slot + 1}
                        y={barArea - h}
                        width={slot - 2}
                        height={h}
                        fill={patternFill(entry.kind)}
                        stroke="currentColor"
                        strokeWidth="1"
                      />
                    )
                  })}
                </svg>
              )}
            </div>
          )
        })}
      </div>
      <p className="mt-1 text-[12px] text-muted">
        Each bar is {formatDuration(rates.bucketMs)} wide; every row has its own scale.
      </p>
      {rates.buckets.some((bucket) => bucket.coverage !== 'read') && (
        <p data-rate-unread className="mt-1 text-[12px] text-muted">
          Hatched buckets are not read: they end before the oldest workflow that was read, so they
          are not zero. The bucket with a dashed outline was read only from that workflow on, and
          succeeded and failed counts after it miss workflows created before it.
        </p>
      )}
      <details className="mt-2" data-rate-table>
        <summary className="cursor-pointer text-accent">Show as table</summary>
        <div className="mt-2 max-h-72 overflow-auto">
          <table className="w-full text-left text-[13px]">
            <caption className="sr-only">Workflows per time bucket</caption>
            <thead>
              <tr className="border-b border-line text-muted">
                <th scope="col" className="py-1 pr-3 font-normal">
                  From
                </th>
                {series.map((entry) => (
                  <th key={entry.key} scope="col" className="py-1 pr-3 text-right font-normal">
                    {entry.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rates.buckets.map((bucket) => (
                <tr
                  key={bucket.startMs}
                  data-bucket-start={bucket.startMs}
                  className="border-b border-line"
                >
                  <th scope="row" className="py-1 pr-3 font-mono font-normal">
                    {bucketTime(bucket.startMs, spanMs)}
                    {bucket.coverage === 'partial' && (
                      <span className="ml-2 font-sans text-muted">(partly read)</span>
                    )}
                  </th>
                  {series.map((entry) => (
                    <td
                      key={entry.key}
                      data-cell={entry.key}
                      className="py-1 pr-3 text-right font-mono"
                    >
                      {bucket.coverage === 'not-read' ? (
                        <span className="font-sans text-muted">not read</span>
                      ) : (
                        formatCount(bucket[entry.key])
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-semibold">
                <th scope="row" className="py-1 pr-3 text-left">
                  Total
                </th>
                {series.map((entry) => (
                  <td
                    key={entry.key}
                    data-total={entry.key}
                    className="py-1 pr-3 text-right font-mono"
                  >
                    {formatCount(rates.buckets.reduce((sum, bucket) => sum + bucket[entry.key], 0))}
                  </td>
                ))}
              </tr>
            </tfoot>
          </table>
        </div>
      </details>
    </div>
  )
}
