import { Link } from '@tanstack/react-router'
import { LoaderCircle } from 'lucide-react'
import { memo } from 'react'
import type { WorkflowDetail } from '../../server/dbos/read'
import { type Lane, placement } from '../../workflows/barPlacement'
import { WorkflowListError } from '../../workflows/client'
import { formatDuration } from '../../workflows/format'
import { useReleaseOnLeave } from '../../workflows/releaseOnLeave'
import {
  type InProgress,
  inProgressStep,
  numberingNote,
  type QueueWait,
  queueWait,
  type StepView,
  stepViews,
  type TimelineAxis,
  timelineAxis,
  waitLaneShare,
} from '../../workflows/timeline'
import { useWorkflowSteps } from '../../workflows/useWorkflowSteps'
import { Bar } from '../bars/Bar'
import { BarLegend } from '../bars/BarLegend'
import { BAR_META } from '../bars/fills'
import { tapLink } from '../responsive/touch'
import { Untrusted } from '../Untrusted'
import { ListError, StaleBanner } from './ListStates'

const number = new Intl.NumberFormat('en-US')

const loadMoreButton =
  'mt-3 inline-flex items-center gap-2 rounded-ui border border-line bg-surface px-3 py-[6px] hover:bg-surface-2 disabled:opacity-60'

function durationText(durationMs: number | null, open: boolean): string {
  if (durationMs === null) {
    return 'not recorded'
  }
  return open ? `${formatDuration(durationMs)} so far` : formatDuration(durationMs)
}

const waitLane: Lane = { start: 0, size: waitLaneShare }
const stepLane: Lane = { start: waitLaneShare, size: 1 - waitLaneShare }

function Track({
  offsetMs,
  durationMs,
  axis,
  waitMs,
  kind,
  label,
}: {
  offsetMs: number | null
  durationMs: number | null
  axis: TimelineAxis
  waitMs?: number
  kind: StepView['kind']
  label?: string
}) {
  if (offsetMs === null) {
    return <span className="text-[12px] text-muted">no start time stored</span>
  }
  let style: ReturnType<typeof placement>
  if (waitMs !== undefined && axis.broken) {
    style = placement(0, waitMs, waitMs, waitLane)
  } else if (axis.broken) {
    style = placement(offsetMs - axis.originMs, durationMs ?? 0, axis.spanMs, stepLane)
  } else {
    style = placement(offsetMs, durationMs ?? 0, axis.spanMs)
  }
  return (
    <span className="relative mt-[3px] block h-[14px] w-full">
      {axis.broken && (
        <span
          aria-hidden="true"
          className="absolute top-[-2px] block h-[18px] border-l border-line"
          style={{ left: `${waitLaneShare * 100}%` }}
        />
      )}
      <span className={`absolute top-0 block h-full ${BAR_META[kind].textClass}`} style={style}>
        <Bar kind={kind} name={label} />
      </span>
    </span>
  )
}

const sameTimelineRow = (
  a: { view: StepView; axis: TimelineAxis },
  b: { view: StepView; axis: TimelineAxis },
) =>
  a.axis.broken === b.axis.broken &&
  a.axis.originMs === b.axis.originMs &&
  a.axis.spanMs === b.axis.spanMs &&
  sameView(a, b)

const sameView = (a: { view: StepView }, b: { view: StepView }) =>
  Object.entries(a.view).every(([key, value]) => value === b.view[key as keyof StepView])

const TimelineRow = memo(function TimelineRow({
  view,
  axis,
}: {
  view: StepView
  axis: TimelineAxis
}) {
  return (
    <li data-timeline-row={view.number} data-bar-kind={view.kind} className="text-[12px]">
      <div className="flex justify-between gap-3">
        <span className="min-w-0 break-words">
          <span className="font-mono text-muted">{view.number}</span> <Untrusted text={view.name} />{' '}
          <span data-timeline-kind className="text-muted">
            ({BAR_META[view.kind].name})
          </span>
        </span>
        <span className="whitespace-nowrap font-mono">
          {durationText(view.durationMs, view.open)}
        </span>
      </div>
      <Track
        offsetMs={view.offsetMs}
        durationMs={view.durationMs}
        axis={axis}
        kind={view.kind}
        label={view.label}
      />
    </li>
  )
}, sameTimelineRow)

function Timeline({
  views,
  wait,
  progress,
  axis,
  hidden,
}: {
  views: readonly StepView[]
  wait: QueueWait | null
  progress: InProgress | null
  axis: TimelineAxis
  hidden: boolean
}) {
  const mounted = useReleaseOnLeave(views.length, hidden)
  if (hidden && mounted === 0) {
    return null
  }
  return (
    <div data-timeline hidden={hidden}>
      {axis.broken ? (
        <div aria-hidden="true" className="mb-1 flex font-mono text-[11px] text-muted">
          <span className="whitespace-nowrap" style={{ width: `${waitLaneShare * 100}%` }}>
            queue wait
          </span>
          <span className="flex flex-1 justify-between">
            <span>0 ms</span>
            <span>{formatDuration(axis.spanMs)}</span>
          </span>
        </div>
      ) : (
        <div
          aria-hidden="true"
          className="mb-1 flex justify-between font-mono text-[11px] text-muted"
        >
          <span>0 ms</span>
          <span>{formatDuration(axis.spanMs)}</span>
        </div>
      )}
      <p className="mb-2 text-[11px] text-muted">
        {axis.broken
          ? 'The queue wait is drawn in its own short section and is not to scale. Time then runs left to right from the first step.'
          : 'Time runs left to right from when the workflow was created.'}
      </p>
      <ol className="grid gap-[10px]" aria-label="Steps on a time axis">
        {wait !== null && (
          <li data-timeline-row="queue-wait" data-bar-kind="waiting" className="text-[12px]">
            <div className="flex justify-between gap-3">
              <span className="min-w-0 break-words">Waiting in queue</span>
              <span className="whitespace-nowrap font-mono">
                {durationText(wait.durationMs, wait.open)}
              </span>
            </div>
            <Track
              offsetMs={0}
              durationMs={wait.durationMs}
              axis={axis}
              waitMs={wait.durationMs}
              kind="waiting"
            />
          </li>
        )}
        {views.slice(0, mounted).map((view) => (
          <TimelineRow key={view.number} view={view} axis={axis} />
        ))}
        {progress !== null && mounted === views.length && (
          <li data-timeline-row="in-progress" data-bar-kind="running" className="text-[12px]">
            <div className="flex justify-between gap-3">
              <span className="min-w-0 break-words">
                In progress (a step is stored only when it finishes)
              </span>
              <span className="whitespace-nowrap font-mono">
                {durationText(progress.durationMs, true)}
              </span>
            </div>
            <Track
              offsetMs={progress.offsetMs}
              durationMs={progress.durationMs}
              axis={axis}
              kind="running"
            />
          </li>
        )}
      </ol>
      <div className="mt-3">
        <BarLegend />
      </div>
    </div>
  )
}

const StepRow = memo(function StepRow({ view }: { view: StepView }) {
  return (
    <tr
      data-step-row={view.number}
      data-step-kind={view.kind}
      className="border-b border-line align-top"
    >
      <td className="whitespace-nowrap py-1 pr-3 font-mono">{view.number}</td>
      <td className="py-1 pr-3 break-words">
        <Untrusted text={view.name} />
        {view.childWorkflowId !== null && (
          <span className="block text-muted">
            Child workflow{' '}
            <Link
              to="/workflows"
              search={(previous) => ({ ...previous, workflow: view.childWorkflowId ?? '' })}
              className={`break-all font-mono text-accent underline ${tapLink}`}
            >
              <Untrusted text={view.childWorkflowId} />
            </Link>
          </span>
        )}
      </td>
      <td className="whitespace-nowrap py-1 pr-3">
        <span className="inline-flex items-center gap-[6px]">
          <span className={`inline-block h-[10px] w-[18px] ${BAR_META[view.kind].textClass}`}>
            <Bar kind={view.kind} decorative />
          </span>
          {BAR_META[view.kind].name}
        </span>
      </td>
      <td className="py-1 font-mono">{durationText(view.durationMs, view.open)}</td>
    </tr>
  )
}, sameView)

function StepsTable({ views, hidden }: { views: readonly StepView[]; hidden: boolean }) {
  const mounted = useReleaseOnLeave(views.length, hidden)
  if (hidden && mounted === 0) {
    return null
  }
  return (
    <div hidden={hidden}>
      <table aria-label="Steps" className="w-full border-collapse text-left text-[12px]">
        <thead>
          <tr className="border-b border-line text-muted">
            <th scope="col" className="py-1 pr-3 font-normal">
              Step
            </th>
            <th scope="col" className="py-1 pr-3 font-normal">
              Name
            </th>
            <th scope="col" className="py-1 pr-3 font-normal">
              State
            </th>
            <th scope="col" className="py-1 font-normal">
              Duration
            </th>
          </tr>
        </thead>
        <tbody>
          {views.slice(0, mounted).map((view) => (
            <StepRow key={view.number} view={view} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function StepsPanel({
  connectionId,
  workflow,
  asOfMs,
  view,
}: {
  connectionId: string | null
  workflow: WorkflowDetail
  asOfMs: number
  view: 'timeline' | 'steps'
}) {
  const { query, loadMore, retry } = useWorkflowSteps(connectionId, workflow.id, workflow.status)
  const failure = query.error instanceof WorkflowListError ? query.error : null
  if (query.error !== null && failure === null) {
    throw query.error
  }
  const pages = query.data?.pages
  const first = pages?.[0]
  if (first === undefined) {
    if (failure !== null) {
      return <ListError error={failure} onRetry={() => void retry()} />
    }
    return (
      <p role="status" className="flex items-center gap-2 text-muted">
        <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading steps
      </p>
    )
  }
  const last = pages?.at(-1) ?? first
  const steps = pages?.flatMap((page) => page.steps) ?? []
  const readAt = Math.max(asOfMs, last.asOfMs)
  const views = stepViews(steps, workflow, readAt)
  const wait = queueWait(workflow, steps, readAt)
  const progress = query.hasNextPage ? null : inProgressStep(views, steps, workflow, readAt)
  const note = numberingNote(first.firstStepNumber)
  const total = Math.max(last.total ?? first.total ?? 0, steps.length)
  return (
    <div data-steps-panel={view} data-stale={query.isRefetchError}>
      {query.isRefetchError && failure !== null && (
        <StaleBanner
          error={failure}
          updatedAt={query.dataUpdatedAt}
          onRetry={() => void retry()}
          what="steps"
        />
      )}
      <p
        data-steps-shown={steps.length}
        data-steps-total={total}
        className="mb-1 text-[12px] text-muted"
      >
        Showing <span className="font-mono text-ink">{number.format(steps.length)}</span> of{' '}
        <span className="font-mono text-ink">{number.format(total)}</span>{' '}
        {total === 1 ? 'step' : 'steps'}
      </p>
      {note !== null && (
        <p data-step-numbering={first.firstStepNumber} className="mb-2 text-[12px] text-muted">
          {note} Step numbers are shown exactly as stored.
        </p>
      )}
      {steps.length === 0 && <p className="py-2">This workflow has no steps.</p>}
      {(steps.length > 0 || wait !== null || progress !== null) && (
        <Timeline
          views={views}
          wait={wait}
          progress={progress}
          axis={timelineAxis(views, wait, progress)}
          hidden={view !== 'timeline'}
        />
      )}
      {steps.length > 0 && <StepsTable views={views} hidden={view !== 'steps'} />}
      {query.isFetchNextPageError && failure !== null && (
        <ListError error={failure} onRetry={() => void loadMore()} />
      )}
      {query.hasNextPage && (
        <button
          type="button"
          disabled={query.isFetchingNextPage}
          onClick={() => void loadMore()}
          className={loadMoreButton}
        >
          {query.isFetchingNextPage && (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          )}
          Load more steps
        </button>
      )}
    </div>
  )
}
