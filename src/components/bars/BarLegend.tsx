import { Bar } from './Bar'
import { BAR_KINDS, BAR_META } from './fills'

export function BarLegend() {
  return (
    <ul
      aria-label="Bar fill legend"
      className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line px-3 py-2 text-xs text-muted"
    >
      {BAR_KINDS.map((kind) => {
        const meta = BAR_META[kind]
        return (
          <li key={kind} className="flex items-center">
            <span className={`mr-1 inline-block h-2.5 w-5 align-middle ${meta.textClass}`}>
              <Bar kind={kind} decorative />
            </span>
            {meta.name.toLowerCase()} ({meta.pattern})
          </li>
        )
      })}
    </ul>
  )
}
