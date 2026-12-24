import { describe, expect, it } from 'vitest'
import type { WorkflowStep } from '../server/dbos/read'
import {
  inProgressStep,
  numberingNote,
  queueWait,
  stepKind,
  stepViews,
  type TimelineWorkflow,
  timelineAxis,
  timelineSpanMs,
  waitLaneShare,
} from './timeline'

const created = 1_000_000
const day = 86_400_000

function step(over: Partial<WorkflowStep> & { number: number }): WorkflowStep {
  return {
    name: `step_${over.number}`,
    startedAt: created + 100,
    completedAt: created + 250,
    failed: false,
    childWorkflowId: null,
    ...over,
  }
}

function workflow(over: Partial<TimelineWorkflow> = {}): TimelineWorkflow {
  return {
    status: 'SUCCESS',
    queue: null,
    createdAt: created,
    startedAt: created + 50,
    completedAt: created + 900,
    ...over,
  }
}

const sleeping = (over: Partial<WorkflowStep> = {}) =>
  step({
    number: 0,
    name: 'DBOS.sleep',
    startedAt: created + 100,
    completedAt: created + 100 + day,
    ...over,
  })

describe('stepKind', () => {
  it('shows a step with a completion time at or before the limit as completed', () => {
    expect(stepKind(step({ number: 1 }), 'SUCCESS', created + 900)).toBe('completed')
    expect(stepKind(step({ number: 1 }), 'ERROR', created + 900)).toBe('completed')
  })

  it('shows a step with a stored error as failed whatever the workflow state is', () => {
    expect(stepKind(step({ number: 1, failed: true }), 'PENDING', created + 900)).toBe('failed')
    expect(stepKind(step({ number: 1, failed: true }), 'SUCCESS', created + 900)).toBe('failed')
  })

  it('shows a step without a completion time as running while the workflow runs', () => {
    expect(stepKind(step({ number: 1, completedAt: null }), 'PENDING', created + 900)).toBe(
      'running',
    )
  })

  it('shows a sleep whose stored completion is a future wake time as still running', () => {
    expect(stepKind(sleeping(), 'PENDING', created + 5_000)).toBe('running')
  })

  it('shows a sleep whose wake time has passed as completed', () => {
    expect(stepKind(sleeping(), 'PENDING', created + day + 200)).toBe('completed')
  })

  it.each([
    ['ERROR', 'failed'],
    ['MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'failed'],
    ['CANCELLED', 'cancelled'],
    ['SUCCESS', 'completed'],
    ['ENQUEUED', 'waiting'],
    ['DELAYED', 'waiting'],
    ['SUSPENDED', 'waiting'],
  ])('shows an unfinished step in a %s workflow as %s', (status, kind) => {
    expect(stepKind(step({ number: 1, completedAt: null }), status, created + 900)).toBe(kind)
  })

  it('refuses a workflow state it does not know', () => {
    expect(() =>
      stepKind(step({ number: 1, completedAt: null }), 'EXPLODED', created + 900),
    ).toThrow(/EXPLODED/)
  })
})

describe('stepViews', () => {
  it('computes the offset from the workflow creation and the duration from the stored times', () => {
    const [view] = stepViews([step({ number: 4 })], workflow(), created + 5_000)
    expect(view).toMatchObject({
      number: 4,
      name: 'step_4',
      kind: 'completed',
      label: 'Completed',
      offsetMs: 100,
      durationMs: 150,
      open: false,
    })
  })

  it('measures a running step up to the time of the read and marks it open', () => {
    const [view] = stepViews(
      [step({ number: 2, completedAt: null, startedAt: created + 400 })],
      workflow({ status: 'PENDING', completedAt: null }),
      created + 1_000,
    )
    expect(view).toMatchObject({ kind: 'running', offsetMs: 400, durationMs: 600, open: true })
  })

  it('measures a sleeping step up to the time of the read, not to its wake time', () => {
    const [view] = stepViews(
      [sleeping()],
      workflow({ status: 'PENDING', completedAt: null }),
      created + 5_100,
    )
    expect(view).toMatchObject({ kind: 'running', offsetMs: 100, durationMs: 5_000, open: true })
  })

  it('ends a step of a canceled workflow at the cancellation, not at the wake time', () => {
    const [view] = stepViews(
      [sleeping()],
      workflow({ status: 'CANCELLED', startedAt: null, completedAt: created + 1_100 }),
      created + 9_000,
    )
    expect(view).toMatchObject({ kind: 'cancelled', durationMs: 1_000, open: false })
  })

  it('gives no duration to a failed step that never recorded a completion', () => {
    const [view] = stepViews(
      [step({ number: 2, completedAt: null })],
      workflow({ status: 'ERROR' }),
      created + 1_000,
    )
    expect(view).toMatchObject({ kind: 'failed', durationMs: null, open: false })
  })

  it('gives no offset to a step that stored no start time', () => {
    const [view] = stepViews(
      [step({ number: 2, startedAt: null, completedAt: null })],
      workflow({ status: 'PENDING' }),
      created + 1_000,
    )
    expect(view).toMatchObject({ offsetMs: null, durationMs: null })
  })

  it('keeps the child workflow id and the stored number untouched', () => {
    const [view] = stepViews(
      [step({ number: 0, childWorkflowId: 'child-1' })],
      workflow(),
      created + 1_000,
    )
    expect(view).toMatchObject({ number: 0, childWorkflowId: 'child-1' })
  })

  it('calls an unfinished step of a suspended workflow suspended, not waiting in a queue', () => {
    const [view] = stepViews(
      [step({ number: 0, completedAt: null })],
      workflow({ status: 'SUSPENDED', completedAt: null }),
      created + 1_000,
    )
    expect(view).toMatchObject({ kind: 'waiting', label: 'Suspended' })
  })

  it('calls an unfinished step of an enqueued workflow waiting in a queue', () => {
    const [view] = stepViews(
      [step({ number: 0, completedAt: null })],
      workflow({ status: 'ENQUEUED', completedAt: null }),
      created + 1_000,
    )
    expect(view).toMatchObject({ kind: 'waiting', label: 'Waiting in queue' })
  })
})

describe('queueWait', () => {
  it('measures from creation to the start for a workflow that waited in a queue', () => {
    expect(
      queueWait(
        workflow({ queue: 'payments', startedAt: created + 700 }),
        [step({ number: 0, startedAt: created + 710 })],
        created + 9_000,
      ),
    ).toEqual({ durationMs: 700, open: false })
  })

  it('is still open for an enqueued workflow and measures to the time of the read', () => {
    expect(
      queueWait(
        workflow({ status: 'ENQUEUED', queue: 'q', startedAt: null, completedAt: null }),
        [],
        created + 3_000,
      ),
    ).toEqual({ durationMs: 3_000, open: true })
  })

  it('is still open for a delayed workflow', () => {
    expect(
      queueWait(
        workflow({ status: 'DELAYED', queue: 'q', startedAt: null, completedAt: null }),
        [],
        created + 4_000,
      ),
    ).toEqual({ durationMs: 4_000, open: true })
  })

  it('ends at the cancellation for a workflow canceled in the queue before any step ran', () => {
    expect(
      queueWait(
        workflow({ status: 'CANCELLED', queue: 'q', startedAt: null, completedAt: created + 800 }),
        [],
        created + 9_000,
      ),
    ).toEqual({ durationMs: 800, open: false })
  })

  it('is absent for a canceled workflow that had run steps: cancel clears the start time', () => {
    expect(
      queueWait(
        workflow({
          status: 'CANCELLED',
          queue: 'q',
          startedAt: null,
          completedAt: created + 5_000,
        }),
        [step({ number: 0 })],
        created + 9_000,
      ),
    ).toBeNull()
  })

  it('is absent for a recovered workflow whose steps began before its restarted start time', () => {
    expect(
      queueWait(
        workflow({
          status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
          queue: '_dbos_internal_queue',
          startedAt: created + 30_000,
        }),
        [step({ number: 0, startedAt: created + 20 })],
        created + 90_000,
      ),
    ).toBeNull()
  })

  it('is absent for a workflow that never used a queue', () => {
    expect(queueWait(workflow(), [], created + 1_000)).toBeNull()
  })
})

describe('inProgressStep', () => {
  it('starts after the last recorded step of a running workflow and runs to the read', () => {
    const steps = [step({ number: 0, startedAt: created + 100, completedAt: created + 300 })]
    const wf = workflow({ status: 'PENDING', completedAt: null })
    const views = stepViews(steps, wf, created + 1_000)
    expect(inProgressStep(views, steps, wf, created + 1_000)).toEqual({
      offsetMs: 300,
      durationMs: 700,
    })
  })

  it('starts at the workflow start when no step is recorded yet', () => {
    const wf = workflow({ status: 'PENDING', startedAt: created + 50, completedAt: null })
    expect(inProgressStep([], [], wf, created + 1_050)).toEqual({ offsetMs: 50, durationMs: 1_000 })
  })

  it('starts at the creation for a running workflow that stored no start time, as the Python SDK does for a direct start', () => {
    const wf = workflow({ status: 'PENDING', startedAt: null, completedAt: null })
    expect(inProgressStep([], [], wf, created + 2_000)).toEqual({ offsetMs: 0, durationMs: 2_000 })
  })

  it('is absent when a recorded step is already running, such as a sleep', () => {
    const steps = [sleeping()]
    const wf = workflow({ status: 'PENDING', completedAt: null })
    const views = stepViews(steps, wf, created + 1_000)
    expect(inProgressStep(views, steps, wf, created + 1_000)).toBeNull()
  })

  it.each(['SUCCESS', 'ERROR', 'CANCELLED', 'ENQUEUED'])(
    'is absent for a %s workflow',
    (status) => {
      expect(inProgressStep([], [], workflow({ status }), created + 1_000)).toBeNull()
    },
  )
})

describe('numberingNote', () => {
  it('says 0 for a workflow whose lowest stored step is 0', () => {
    expect(numberingNote(0)).toBe('This workflow numbers its steps from 0.')
  })

  it('says 1 for a workflow whose lowest stored step is 1', () => {
    expect(numberingNote(1)).toBe('This workflow numbers its steps from 1.')
  })

  it('states the lowest stored number when it is neither', () => {
    expect(numberingNote(3)).toBe('The lowest stored step number of this workflow is 3.')
  })

  it('shows no note when the workflow has no steps', () => {
    expect(numberingNote(null)).toBeNull()
  })
})

describe('timelineSpanMs', () => {
  it('covers the end of the latest bar and never shrinks below 1 ms', () => {
    const views = stepViews(
      [step({ number: 1, startedAt: created + 100, completedAt: created + 300 })],
      workflow(),
      created + 1_000,
    )
    expect(timelineSpanMs(views, { durationMs: 50, open: false })).toBe(300)
    expect(timelineSpanMs([], null)).toBe(1)
  })

  it('is not stretched to a sleeping step wake time a day away', () => {
    const wf = workflow({ status: 'PENDING', completedAt: null })
    const views = stepViews([sleeping()], wf, created + 5_100)
    expect(timelineSpanMs(views, null)).toBe(5_100)
  })

  it('covers the in-progress bar', () => {
    expect(timelineSpanMs([], null, { offsetMs: 300, durationMs: 700 })).toBe(1_000)
  })
})

describe('timelineAxis', () => {
  const hours = 3 * 3_600_000
  const queued = workflow({ queue: 'orders', startedAt: created + hours })
  const fast = [
    step({ number: 0, startedAt: created + hours, completedAt: created + hours + 1 }),
    step({
      number: 1,
      startedAt: created + hours + 1,
      completedAt: created + hours + 2,
      failed: true,
    }),
  ]

  it('keeps one linear axis from the creation when the wait is not most of the span', () => {
    const wf = workflow({ queue: 'orders', startedAt: created + 100 })
    const views = stepViews([step({ number: 0 })], wf, created + 1_000)
    const wait = queueWait(wf, [step({ number: 0 })], created + 1_000)
    expect(timelineAxis(views, wait)).toEqual({ broken: false, originMs: 0, spanMs: 250 })
  })

  it('breaks the axis after the wait when the wait is more than 90 percent of the span', () => {
    const wf = { ...queued, completedAt: created + hours + 2 }
    const views = stepViews(fast, wf, created + hours + 10)
    const wait = queueWait(wf, fast, created + hours + 10)
    expect(timelineAxis(views, wait)).toEqual({ broken: true, originMs: hours, spanMs: 2 })
  })

  it('stays linear while the workflow is still queued and has no step to scale', () => {
    const wf = workflow({ status: 'ENQUEUED', queue: 'orders', startedAt: null, completedAt: null })
    const wait = queueWait(wf, [], created + hours)
    expect(timelineAxis([], wait)).toEqual({ broken: false, originMs: 0, spanMs: hours })
  })

  it('reserves a lane of the track for the wait only on a broken axis', () => {
    expect(waitLaneShare).toBeGreaterThan(0)
    expect(waitLaneShare).toBeLessThan(0.5)
  })
})
