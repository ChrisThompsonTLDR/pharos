export const bulkActions = ['cancel', 'resume', 'delete'] as const
export type BulkAction = (typeof bulkActions)[number]

export function bulkActionOf(value: string): BulkAction | null {
  return bulkActions.find((action) => action === value) ?? null
}

export const destructiveBulkActions: ReadonlySet<BulkAction> = new Set(['cancel', 'delete'])

export const listedLimit = 500
export const previewLimit = 20
export const retainedRuns = 20
export const retainedConfirmations = 20
export const confirmationsPerPerson = 3
export const confirmationTtlMs = 900_000

export type BulkItem = { id: string; status: string }
export type ReasonedItem = { id: string; reason: string }

export type RunState = 'running' | 'completed' | 'canceled' | 'stopped' | 'audit_failed'

export type BulkRunView = {
  id: string
  action: BulkAction
  state: RunState
  actor: string
  startedAtMs: number
  finishedAtMs: number | null
  selected: number
  total: number
  succeeded: number
  failed: number
  skipped: number
  unknown: number
  remaining: number
  batchSize: number
  inFlight: string[]
  stopRequested: boolean
  message: string | null
  failures: ReasonedItem[]
  skippedItems: ReasonedItem[]
  unknownItems: ReasonedItem[]
  listLimit: number
  listsUnchanged: boolean
}

export type BulkRun = {
  id: string
  action: BulkAction
  state: RunState
  actor: string
  actorKey: string
  startedAtMs: number
  finishedAtMs: number | null
  selected: number
  total: number
  succeeded: number
  failed: number
  skipped: number
  unknown: number
  processed: number
  batchSize: number
  inFlight: string[]
  stoppedBy: string | null
  message: string | null
  failures: ReasonedItem[]
  skippedItems: ReasonedItem[]
  unknownItems: ReasonedItem[]
  done: Promise<void>
}

export function viewOf(run: BulkRun): BulkRunView {
  return {
    id: run.id,
    action: run.action,
    state: run.state,
    actor: run.actor,
    startedAtMs: run.startedAtMs,
    finishedAtMs: run.finishedAtMs,
    selected: run.selected,
    total: run.total,
    succeeded: run.succeeded,
    failed: run.failed,
    skipped: run.skipped,
    unknown: run.unknown,
    remaining: run.total - run.processed,
    batchSize: run.batchSize,
    inFlight: [...run.inFlight],
    stopRequested: run.stoppedBy !== null,
    message: run.message,
    failures: run.failures,
    skippedItems: run.skippedItems,
    unknownItems: run.unknownItems,
    listLimit: listedLimit,
    listsUnchanged: false,
  }
}

export class BulkRegistry {
  readonly #runs = new Map<string, BulkRun>()

  add(run: BulkRun): void {
    this.#runs.set(run.id, run)
    const finished = [...this.#runs.values()].filter((candidate) => candidate.state !== 'running')
    for (const old of finished.slice(0, Math.max(finished.length - retainedRuns, 0))) {
      this.#runs.delete(old.id)
    }
  }

  remove(id: string): void {
    this.#runs.delete(id)
  }

  get(id: string): BulkRun | undefined {
    return this.#runs.get(id)
  }

  active(): BulkRun | undefined {
    return [...this.#runs.values()].find((run) => run.state === 'running')
  }
}

export type Confirmation = {
  token: string
  action: BulkAction
  actorKey: string
  createdAtMs: number
  asOfMs: number
  connectionId: string
  schemaVersion: number
  selection: { kind: 'ids' } | { kind: 'filter'; query: string }
  selectedIds: ReadonlySet<string>
  applicable: BulkItem[]
  skipped: ReasonedItem[]
  scope: string
}

export class ConfirmationStore {
  readonly #held = new Map<string, Confirmation>()

  add(confirmation: Confirmation): void {
    this.#held.set(confirmation.token, confirmation)
    const own = [...this.#held.values()].filter((held) => held.actorKey === confirmation.actorKey)
    for (const old of own.slice(0, Math.max(own.length - confirmationsPerPerson, 0))) {
      this.#held.delete(old.token)
    }
    while (this.#held.size > retainedConfirmations) {
      const held = [...this.#held.values()]
      const counts = new Map<string, number>()
      for (const one of held) {
        counts.set(one.actorKey, (counts.get(one.actorKey) ?? 0) + 1)
      }
      const most = Math.max(...counts.values())
      const victim = held.find((one) => counts.get(one.actorKey) === most)
      if (victim === undefined) {
        break
      }
      this.#held.delete(victim.token)
    }
  }

  get(token: string, nowMs: number): Confirmation | undefined {
    const found = this.#held.get(token)
    if (found === undefined) {
      return undefined
    }
    if (nowMs - found.createdAtMs > confirmationTtlMs) {
      this.#held.delete(token)
      return undefined
    }
    return found
  }

  release(token: string): void {
    this.#held.delete(token)
  }
}

const registryKey = Symbol.for('dbos-ui.bulk-registry')
const confirmationsKey = Symbol.for('dbos-ui.bulk-confirmations')
const shared = globalThis as typeof globalThis & {
  [registryKey]?: BulkRegistry
  [confirmationsKey]?: ConfirmationStore
}

shared[registryKey] ??= new BulkRegistry()
shared[confirmationsKey] ??= new ConfirmationStore()

export const bulkRegistry: BulkRegistry = shared[registryKey]
export const bulkConfirmations: ConfirmationStore = shared[confirmationsKey]
