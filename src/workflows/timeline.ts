import { BAR_META, type BarKind } from '../components/bars/fills'
import type { WorkflowDetail, WorkflowStep } from '../server/dbos/read'

export type TimelineWorkflow = Pick<
  WorkflowDetail,
  'status' | 'queue' | 'createdAt' | 'startedAt' | 'completedAt'
>

export type StepView = {
  number: number
  name: string
  kind: BarKind
  label: string
  offsetMs: number | null
  durationMs: number | null
  open: boolean
  childWorkflowId: string | null
}

export type QueueWait = { durationMs: number; open: boolean }

export type InProgress = { offsetMs: number; durationMs: number }

const unfinishedStepKind: Record<string, BarKind> = {
  PENDING: 'running',
  ERROR: 'failed',
  MAX_RECOVERY_ATTEMPTS_EXCEEDED: 'failed',
  CANCELLED: 'cancelled',
  SUCCESS: 'completed',
  ENQUEUED: 'waiting',
  DELAYED: 'waiting',
  SUSPENDED: 'waiting',
}

const stillQueued = new Set(['ENQUEUED', 'DELAYED'])
const finishedStatuses = new Set([
  'SUCCESS',
  'ERROR',
  'CANCELLED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
])

export function readLimitMs(workflow: TimelineWorkflow, asOfMs: number): number {
  return finishedStatuses.has(workflow.status) && workflow.completedAt !== null
    ? workflow.completedAt
    : asOfMs
}

function isUnfinished(step: WorkflowStep, limitMs: number): boolean {
  return step.completedAt === null || step.completedAt > limitMs
}

export function stepKind(step: WorkflowStep, workflowStatus: string, limitMs: number): BarKind {
  if (step.failed) {
    return 'failed'
  }
  const kind = unfinishedStepKind[workflowStatus]
  if (kind === undefined) {
    throw new Error(`the workflow state ${workflowStatus} is not one the timeline knows`)
  }
  return isUnfinished(step, limitMs) ? kind : 'completed'
}

function labelOf(kind: BarKind, workflowStatus: string, name: string): string {
  return kind === 'waiting' && workflowStatus === 'SUSPENDED' ? 'Suspended' : name
}

export function stepViews(
  steps: readonly WorkflowStep[],
  workflow: TimelineWorkflow,
  asOfMs: number,
): StepView[] {
  const limitMs = readLimitMs(workflow, asOfMs)
  return steps.map((step) => {
    const kind = stepKind(step, workflow.status, limitMs)
    const open = kind === 'running' && step.startedAt !== null
    let durationMs: number | null = null
    if (open && step.startedAt !== null) {
      durationMs = Math.max(asOfMs - step.startedAt, 0)
    } else if (step.startedAt !== null && step.completedAt !== null) {
      durationMs = Math.max(Math.min(step.completedAt, limitMs) - step.startedAt, 0)
    }
    return {
      number: step.number,
      name: step.name,
      kind,
      label: labelOf(kind, workflow.status, BAR_META[kind].name),
      offsetMs: step.startedAt === null ? null : step.startedAt - workflow.createdAt,
      durationMs,
      open,
      childWorkflowId: step.childWorkflowId,
    }
  })
}

export function queueWait(
  workflow: TimelineWorkflow,
  steps: readonly WorkflowStep[],
  asOfMs: number,
): QueueWait | null {
  if (stillQueued.has(workflow.status)) {
    return { durationMs: Math.max(asOfMs - workflow.createdAt, 0), open: true }
  }
  if (workflow.queue === null) {
    return null
  }
  const firstStart = steps.reduce<number | null>(
    (least, step) =>
      step.startedAt === null
        ? least
        : least === null
          ? step.startedAt
          : Math.min(least, step.startedAt),
    null,
  )
  if (workflow.status === 'CANCELLED') {
    if (steps.length > 0 || workflow.completedAt === null) {
      return null
    }
    return { durationMs: Math.max(workflow.completedAt - workflow.createdAt, 0), open: false }
  }
  if (workflow.startedAt === null) {
    return null
  }
  if (firstStart !== null && firstStart < workflow.startedAt) {
    return null
  }
  return { durationMs: Math.max(workflow.startedAt - workflow.createdAt, 0), open: false }
}

export function inProgressStep(
  views: readonly StepView[],
  steps: readonly WorkflowStep[],
  workflow: TimelineWorkflow,
  asOfMs: number,
): InProgress | null {
  if (workflow.status !== 'PENDING') {
    return null
  }
  if (views.some((view) => view.kind === 'running')) {
    return null
  }
  let from = workflow.startedAt ?? workflow.createdAt
  for (const step of steps) {
    from = Math.max(from, step.completedAt ?? step.startedAt ?? from)
  }
  const startedAt = Math.min(from, asOfMs)
  return { offsetMs: startedAt - workflow.createdAt, durationMs: Math.max(asOfMs - startedAt, 0) }
}

export function numberingNote(firstStepNumber: number | null): string | null {
  if (firstStepNumber === null) {
    return null
  }
  if (firstStepNumber === 0 || firstStepNumber === 1) {
    return `This workflow numbers its steps from ${firstStepNumber}.`
  }
  return `The lowest stored step number of this workflow is ${firstStepNumber}.`
}

export function timelineSpanMs(
  views: readonly StepView[],
  wait: QueueWait | null,
  progress: InProgress | null = null,
): number {
  let span = wait === null ? 0 : wait.durationMs
  if (progress !== null) {
    span = Math.max(span, progress.offsetMs + progress.durationMs)
  }
  for (const view of views) {
    if (view.offsetMs !== null) {
      span = Math.max(span, view.offsetMs + (view.durationMs ?? 0))
    }
  }
  return Math.max(span, 1)
}

export const waitLaneShare = 0.18

export type TimelineAxis = { broken: boolean; originMs: number; spanMs: number }

export function timelineAxis(
  views: readonly StepView[],
  wait: QueueWait | null,
  progress: InProgress | null = null,
): TimelineAxis {
  const fullSpan = timelineSpanMs(views, wait, progress)
  const starts = views.flatMap((view) => (view.offsetMs === null ? [] : [view.offsetMs]))
  if (progress !== null) {
    starts.push(progress.offsetMs)
  }
  if (wait === null || starts.length === 0 || wait.durationMs <= fullSpan * 0.9) {
    return { broken: false, originMs: 0, spanMs: fullSpan }
  }
  const originMs = Math.min(wait.durationMs, ...starts)
  return { broken: true, originMs, spanMs: Math.max(fullSpan - originMs, 1) }
}
