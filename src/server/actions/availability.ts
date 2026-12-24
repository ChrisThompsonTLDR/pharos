import { hasRole, type Role } from '../auth/policy'
import { clientSdkFor, clientWindows } from './clientVersions'

export const actionNames = ['cancel', 'resume', 'fork', 'rewind', 'delete'] as const
export type ActionName = (typeof actionNames)[number]

export type Availability = { enabled: true } | { enabled: false; reason: string }

type Rule = {
  role: Role
  appliesTo: (status: string) => boolean
  needs: string
  advice?: (status: string) => string | undefined
}

const unfinished = ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED']
const finished = ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']

export const cancelableStatuses: ReadonlySet<string> = new Set(unfinished)
export const resumableStatuses: ReadonlySet<string> = new Set([
  'CANCELLED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
])
export const rewindableStatuses: ReadonlySet<string> = new Set(finished)

const rules: Record<ActionName, Rule> = {
  cancel: {
    role: 'operator',
    appliesTo: (status) => cancelableStatuses.has(status),
    needs: 'pending, enqueued, delayed or suspended',
  },
  resume: {
    role: 'operator',
    appliesTo: (status) => resumableStatuses.has(status),
    needs: 'canceled or out of retries',
    advice: (status) =>
      status === 'ERROR'
        ? 'which is finished with its error recorded, so use Rewind to run it again'
        : undefined,
  },
  fork: {
    role: 'operator',
    appliesTo: () => true,
    needs: 'any state',
  },
  rewind: {
    role: 'operator',
    appliesTo: (status) => rewindableStatuses.has(status),
    needs: 'finished',
    advice: (status) => (unfinished.includes(status) ? 'so cancel it first' : undefined),
  },
  delete: {
    role: 'admin',
    appliesTo: (status) => finished.includes(status),
    needs: 'finished',
  },
}

export function actionRole(action: ActionName): Role {
  return rules[action].role
}

export function actionLabel(action: ActionName): string {
  return action.charAt(0).toUpperCase() + action.slice(1)
}

export function stateRefusal(action: ActionName, status: string): string | null {
  const rule = rules[action]
  if (rule.appliesTo(status)) {
    return null
  }
  const advice = rule.advice?.(status)
  const base = `${actionLabel(action)} applies to ${rule.needs} workflows; this one is ${status}`
  return advice === undefined ? `${base}.` : `${base}, ${advice}.`
}

export const firstActionSchema = 126

export function actionsSupported(schemaVersion: number): boolean {
  return schemaVersion >= firstActionSchema && clientSdkFor(schemaVersion) !== null
}

export function actionsUnsupportedMessage(schemaVersion: number): string {
  const next = clientWindows.find((window) => window.min > schemaVersion)
  if (schemaVersion >= firstActionSchema && next !== undefined) {
    return `Actions are off at DBOS schema ${schemaVersion}: it is a step inside a DBOS upgrade that did not finish, and no DBOS release writes it correctly. Start an application on a current DBOS release to bring the database to schema ${next.min} or newer, then try again. Reads still work.`
  }
  return `Actions need DBOS schema ${firstActionSchema} or newer; this database is at ${schemaVersion}. Reads still work.`
}

export function availability(
  action: ActionName,
  status: string,
  role: Role,
  schemaVersion: number,
): Availability {
  const rule = rules[action]
  if (!hasRole(role, rule.role)) {
    return {
      enabled: false,
      reason: `${actionLabel(action)} needs the ${rule.role} role; you are signed in as ${role}.`,
    }
  }
  if (!actionsSupported(schemaVersion)) {
    return { enabled: false, reason: actionsUnsupportedMessage(schemaVersion) }
  }
  const refusal = stateRefusal(action, status)
  if (refusal !== null) {
    return { enabled: false, reason: refusal }
  }
  return { enabled: true }
}

export type StandaloneAction = 'enqueue' | 'send'

const standaloneLabels: Record<StandaloneAction, string> = {
  enqueue: 'Enqueue',
  send: 'Send message',
}

export function standaloneLabel(action: StandaloneAction): string {
  return standaloneLabels[action]
}

export function bulkAvailability(
  action: 'cancel' | 'resume' | 'delete',
  role: Role,
  schemaVersion: number,
): Availability {
  const required = rules[action].role
  if (!hasRole(role, required)) {
    return {
      enabled: false,
      reason: `Bulk ${action} needs the ${required} role; you are signed in as ${role}.`,
    }
  }
  if (!actionsSupported(schemaVersion)) {
    return { enabled: false, reason: actionsUnsupportedMessage(schemaVersion) }
  }
  return { enabled: true }
}

export function standaloneAvailability(
  action: StandaloneAction,
  role: Role,
  schemaVersion: number,
): Availability {
  if (!hasRole(role, 'operator')) {
    return {
      enabled: false,
      reason: `${standaloneLabels[action]} needs the operator role; you are signed in as ${role}.`,
    }
  }
  if (!actionsSupported(schemaVersion)) {
    return { enabled: false, reason: actionsUnsupportedMessage(schemaVersion) }
  }
  return { enabled: true }
}

export type QueueAction = 'register' | 'delete'

const queueLabels: Record<QueueAction, string> = {
  register: 'Register queue',
  delete: 'Delete queue',
}

export function queueLabel(action: QueueAction): string {
  return queueLabels[action]
}

export function queueAvailability(
  action: QueueAction,
  role: Role,
  schemaVersion: number,
): Availability {
  if (!hasRole(role, 'admin')) {
    return {
      enabled: false,
      reason: `${queueLabels[action]} needs the admin role; you are signed in as ${role}.`,
    }
  }
  if (!actionsSupported(schemaVersion)) {
    return { enabled: false, reason: actionsUnsupportedMessage(schemaVersion) }
  }
  return { enabled: true }
}
