import type { ScheduleActionName } from '../server/actions/scheduleRules'
import { ActionError } from '../workflows/actions'
import type { ScheduleOutcome } from './actions'

export type Finished = {
  tone: 'done' | 'warning'
  message: string
  action: ScheduleActionName
  workflowId: string | null
}

const runs = (n: number) => (n === 1 ? '1 run' : `${n} runs`)

export function describeOutcome(outcome: ScheduleOutcome): string {
  const { name } = outcome
  switch (outcome.action) {
    case 'pause':
      return `Paused ${name}. It starts no new runs until it is resumed.`
    case 'resume':
      return `Resumed ${name}. It fires again at its next cron time.`
    case 'delete':
      return `Deleted ${name}. Workflows it already started are kept.`
    case 'trigger':
      return `Triggered ${name}: started workflow ${outcome.workflowIds[0] ?? ''}. It waits as ENQUEUED until an executor picks it up.`
    case 'backfill':
      return `Backfilled ${name}: ${runs(outcome.affected)} covered, each an ENQUEUED workflow. Runs that already existed were left as they are.`
    case 'update':
      return `Saved the changes to ${name}.`
    case 'create':
      return `Created ${name}. It is ACTIVE and appears in the list.`
  }
}

export function finishedFrom(outcome: ScheduleOutcome): Finished {
  return {
    tone: 'done',
    message: describeOutcome(outcome),
    action: outcome.action,
    workflowId: outcome.action === 'trigger' ? (outcome.workflowIds[0] ?? null) : null,
  }
}

export function settledByError(action: ScheduleActionName, error: unknown): Finished | null {
  if (!(error instanceof ActionError)) {
    return null
  }
  const settled =
    error.kind === 'not_found' || (error.kind === 'audit_failed' && error.outcome === 'succeeded')
  return settled ? { tone: 'warning', message: error.message, action, workflowId: null } : null
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
