import { createHash } from 'node:crypto'
import type { BulkTarget } from '../dbos/read'
import { actionLabel, stateRefusal } from './availability'
import type { BulkAction, BulkItem, ReasonedItem } from './bulkRuns'
import { BadRequest, validWorkflowId } from './cancel'

export const maxQueryLength = 16_384

export type Selection = { kind: 'ids'; ids: string[] } | { kind: 'filter'; query: string }

export class SelectionTooLarge extends Error {
  constructor(count: number | null, cap: number) {
    const held =
      count === null ? `More than ${cap.toLocaleString('en-US')}` : count.toLocaleString('en-US')
    super(
      `${held} workflows are selected, which is more than the limit of ${cap.toLocaleString('en-US')} for one bulk action. Nothing was changed; narrow the filter or choose fewer workflows.`,
    )
    this.name = 'SelectionTooLarge'
  }
}

export function parseSelection(value: unknown, cap: number): Selection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BadRequest('selection must be an object')
  }
  const fields = value as Record<string, unknown>
  if (fields.kind === 'ids') {
    if (!Array.isArray(fields.ids) || fields.ids.length === 0) {
      throw new BadRequest('select at least one workflow')
    }
    const ids = [...new Set(fields.ids.map((id) => validWorkflowId(id)))]
    if (ids.length > cap) {
      throw new SelectionTooLarge(ids.length, cap)
    }
    return { kind: 'ids', ids }
  }
  if (fields.kind === 'filter') {
    const query = fields.query
    if (typeof query !== 'string' || query.length > maxQueryLength) {
      throw new BadRequest(`the filter must be text of at most ${maxQueryLength} characters`)
    }
    return { kind: 'filter', query }
  }
  throw new BadRequest('selection.kind must be ids or filter')
}

export function scopeOfPlan(action: BulkAction, applicable: readonly BulkItem[]): string {
  return createHash('sha256')
    .update(
      `${action}\n${applicable
        .map((item) => `${item.id}:${item.status}`)
        .sort()
        .join('\n')}`,
    )
    .digest('hex')
    .slice(0, 64)
}

export function skipReasonOf(action: BulkAction, target: BulkTarget): string | null {
  const refusal = stateRefusal(action, target.status)
  if (refusal !== null) {
    return refusal
  }
  if (action === 'delete' && target.parentStatus !== null) {
    if (stateRefusal('delete', target.parentStatus) !== null) {
      return `Its parent workflow is ${target.parentStatus}, so it may still wait for the result of this one.`
    }
  }
  return null
}

export function changedReason(
  action: BulkAction,
  wasStatus: string,
  target: BulkTarget | undefined,
): string | null {
  if (target === undefined) {
    return 'It matched at confirmation but no longer exists in the DBOS database.'
  }
  if (target.status !== wasStatus) {
    return `It was selected at confirmation, but its state changed since: it was ${wasStatus} and is now ${target.status}.`
  }
  const own = skipReasonOf(action, target)
  return own === null
    ? null
    : `It was selected at confirmation, but ${own.charAt(0).toLowerCase()}${own.slice(1)}`
}

export type Plan = { applicable: BulkItem[]; skipped: ReasonedItem[] }

export function planBulk(
  action: BulkAction,
  requestedIds: readonly string[],
  targets: readonly BulkTarget[],
): Plan {
  const byId = new Map(targets.map((target) => [target.id, target]))
  const applicable: BulkItem[] = []
  const skipped: ReasonedItem[] = []
  for (const id of [...requestedIds].sort()) {
    const target = byId.get(id)
    if (target === undefined) {
      skipped.push({ id, reason: 'It does not exist in the DBOS database.' })
      continue
    }
    const reason = skipReasonOf(action, target)
    if (reason === null) {
      applicable.push({ id, status: target.status })
    } else {
      skipped.push({ id, reason })
    }
  }
  return { applicable, skipped }
}

export function noneApplicableMessage(action: BulkAction, selected: number): string {
  return `${actionLabel(action)} applies to none of the ${selected.toLocaleString('en-US')} selected ${selected === 1 ? 'workflow' : 'workflows'}, so there is nothing to ${action}. Nothing was changed.`
}
