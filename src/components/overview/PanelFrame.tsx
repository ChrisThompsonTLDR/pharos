import { LoaderCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Panel, PanelResponse } from '../../overview/client'
import { scanBoundWords } from '../../server/dbos/filters'
import type { WorkflowListError } from '../../workflows/client'
import { ListError, StaleBanner } from '../workflows/ListStates'

type Frame<P extends Panel> = {
  panel: P
  title: string
  state: {
    data: PanelResponse<P> | undefined
    failure: WorkflowListError | undefined
    isPending: boolean
    isFetching: boolean
    isRefetchError: boolean
    dataUpdatedAt: number
    retry: () => void
  }
  children: (response: PanelResponse<P>) => ReactNode
}

export function PanelFrame<P extends Panel>({ panel, title, state, children }: Frame<P>) {
  const { data, failure } = state
  return (
    <section
      aria-labelledby={`overview-${panel}`}
      data-panel={panel}
      data-stale={state.isRefetchError && data !== undefined}
      className="min-w-0 rounded-ui border border-line bg-surface p-3"
    >
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={`overview-${panel}`} className="text-[15px] font-semibold">
          {title}
        </h2>
        {data !== undefined && (
          <span className="text-[12px] text-muted" data-range-label>
            {data.rangeLabel}
          </span>
        )}
        {state.isFetching && data !== undefined && (
          <span role="status" className="flex items-center gap-1 text-[12px] text-muted">
            <LoaderCircle aria-hidden="true" size={12} className="spin" /> Refreshing
          </span>
        )}
      </div>
      {state.isPending && failure === undefined && (
        <p role="status" data-state="loading" className="flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading
        </p>
      )}
      {failure !== undefined && data === undefined && (
        <ListError error={failure} onRetry={state.retry} />
      )}
      {failure !== undefined && data !== undefined && state.isRefetchError && (
        <StaleBanner error={failure} updatedAt={state.dataUpdatedAt} onRetry={state.retry} />
      )}
      {data !== undefined && 'scan' in data.data && data.data.scan.cut && (
        <p data-scan-notice className="mb-2 text-[12px] text-muted">
          These figures cover only the{' '}
          {scanBoundWords({ workflows: data.data.scan.rows, since: data.data.scan.since })}. Choose
          a narrower time range to cover every workflow in it.
        </p>
      )}
      {data !== undefined && children(data)}
    </section>
  )
}
