import type { StepBar, StepBarState } from '../../server/dbos/read'
import { Bar } from '../bars/Bar'
import { BAR_META, type BarKind } from '../bars/fills'

const kindOf: Record<StepBarState, BarKind> = {
  completed: 'completed',
  failed: 'failed',
  running: 'running',
}

const maxHeight = 20
const minHeight = 8

function summary(bars: readonly StepBar[]): string {
  const steps = bars.reduce((sum, bar) => sum + bar.steps, 0)
  const parts = (['completed', 'failed', 'running'] as const)
    .map((state) => {
      const count = bars.filter((bar) => bar.state === state).reduce((s, bar) => s + bar.steps, 0)
      return count === 0 ? null : `${count} ${BAR_META[kindOf[state]].name.toLowerCase()}`
    })
    .filter((part) => part !== null)
  return `${steps} ${steps === 1 ? 'step' : 'steps'}: ${parts.join(', ')}`
}

export function StepBars({
  bars,
  fallback,
}: {
  bars: readonly StepBar[]
  fallback: BarKind | null
}) {
  if (bars.length === 0) {
    if (fallback === null) {
      return <span className="text-[12px] text-muted">no steps</span>
    }
    return (
      <span className="inline-flex items-center gap-[6px] text-[12px] text-muted">
        <span className={`inline-block h-[10px] w-[48px] ${BAR_META[fallback].textClass}`}>
          <Bar kind={fallback} decorative />
        </span>
        {BAR_META[fallback].name.toLowerCase()}
      </span>
    )
  }
  const longest = Math.max(...bars.map((bar) => bar.durationMs), 1)
  return (
    <span
      role="img"
      aria-label={summary(bars)}
      title={summary(bars)}
      data-step-bars={bars.length}
      className="inline-flex items-end gap-[2px]"
      style={{ height: maxHeight }}
    >
      {bars.map((bar, index) => {
        const kind = kindOf[bar.state]
        const height = Math.max(minHeight, Math.round((bar.durationMs / longest) * maxHeight))
        return (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the bars are an ordered, fixed aggregation
            key={index}
            className={`inline-block w-[10px] ${BAR_META[kind].textClass}`}
            style={{ height }}
          >
            <Bar kind={kind} decorative />
          </span>
        )
      })}
    </span>
  )
}
