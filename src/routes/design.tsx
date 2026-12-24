import { createFileRoute } from '@tanstack/react-router'
import { Bar } from '../components/bars/Bar'
import { BarLegend } from '../components/bars/BarLegend'
import { BAR_KINDS, BAR_META } from '../components/bars/fills'
import { StatusBadge } from '../components/status/StatusBadge'
import { WORKFLOW_STATUSES } from '../components/status/statuses'
import { useReleaseOnLeave } from '../workflows/releaseOnLeave'

const chunkedRowCount = 600

function ChunkedRows() {
  const mounted = useReleaseOnLeave(chunkedRowCount)
  return (
    <table aria-label="Chunked rows" className="w-full text-[13px]">
      <tbody>
        {Array.from({ length: mounted }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the rows are a counter, not data
          <tr key={index} data-design-row>
            <td className="px-3 py-1">{`Row ${index + 1}`}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export const Route = createFileRoute('/design')({
  component: () => (
    <section className="space-y-4 p-4">
      <h1 className="text-base font-semibold">Design reference</h1>
      <div className="flex flex-wrap gap-2">
        {WORKFLOW_STATUSES.map((status) => (
          <StatusBadge key={status} status={status} />
        ))}
      </div>
      <div className="overflow-hidden rounded-ui border border-line bg-surface">
        {BAR_KINDS.map((kind) => (
          <div key={kind} className={`relative h-7 ${BAR_META[kind].textClass}`}>
            <Bar
              kind={kind}
              className="absolute top-[3px] bottom-[3px] left-[10%] h-auto w-[40%]"
            />
          </div>
        ))}
        <BarLegend />
      </div>
      <div className="rounded-ui border border-line bg-surface">
        <ChunkedRows />
      </div>
    </section>
  ),
})
