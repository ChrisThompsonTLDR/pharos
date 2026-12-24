import { TriangleAlert } from 'lucide-react'
import { type ExecutorHint as Hint, hintMessage } from '../../executors/hint'

export function ExecutorHint({ hint }: { hint: Hint }) {
  const message = hintMessage(hint)
  if (message === null) {
    return null
  }
  return (
    <p
      role="status"
      data-executor-hint={hint.kind}
      className="flex items-start gap-2 rounded-ui border border-warn bg-surface px-3 py-2"
    >
      <TriangleAlert aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-warn" />
      <span>
        <span className="font-semibold text-warn">Check the executors.</span> {message}
      </span>
    </p>
  )
}
