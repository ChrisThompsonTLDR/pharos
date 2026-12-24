import { useEffect, useState } from 'react'
import type { ApplicationEvidence } from '../server/actions/scheduleRules'
import { type ContextQuery, fetchScheduleContext, type ScheduleContextView } from './actions'

export type LoadedContext =
  | { state: 'loading' }
  | { state: 'ready'; view: ScheduleContextView }
  | { state: 'failed'; message: string }

export function useScheduleContext(query: ContextQuery | null, reload: number): LoadedContext {
  const [loaded, setLoaded] = useState<LoadedContext>({ state: 'loading' })
  const key = JSON.stringify(query)
  // biome-ignore lint/correctness/useExhaustiveDependencies: key stands for query, reload re-reads on purpose
  useEffect(() => {
    if (query === null) {
      return
    }
    const controller = new AbortController()
    setLoaded({ state: 'loading' })
    fetchScheduleContext(query, controller.signal).then(
      (view) => setLoaded({ state: 'ready', view }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoaded({
            state: 'failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      },
    )
    return () => controller.abort()
  }, [key, reload])
  return loaded
}

export function ownerEvidence(view: ScheduleContextView): ApplicationEvidence {
  const owner = view.applications.find((entry) => entry.name === view.schedule?.application)
  return { typescript: owner?.typescript ?? 0, python: owner?.python ?? 0 }
}
