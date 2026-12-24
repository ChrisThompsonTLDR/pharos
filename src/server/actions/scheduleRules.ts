import { hasRole, type Role } from '../auth/policy'
import type { ContextFormat } from '../dbos/read'
import { type Availability, actionsSupported, actionsUnsupportedMessage } from './availability'

export const scheduleActionNames = [
  'pause',
  'resume',
  'delete',
  'trigger',
  'backfill',
  'update',
  'create',
] as const
export type ScheduleActionName = (typeof scheduleActionNames)[number]

export const backfillCap = 1000
export const backfillMaxDays = 366

export const scheduleAuditActions = scheduleActionNames.map((name) => `schedule_${name}`)

export function scheduleAuditAction(action: ScheduleActionName): string {
  return `schedule_${action}`
}

const roleOf: Record<ScheduleActionName, Role> = {
  pause: 'operator',
  resume: 'operator',
  trigger: 'operator',
  backfill: 'operator',
  delete: 'admin',
  update: 'admin',
  create: 'admin',
}

const labels: Record<ScheduleActionName, string> = {
  pause: 'Pause',
  resume: 'Resume',
  delete: 'Delete',
  trigger: 'Trigger',
  backfill: 'Backfill',
  update: 'Edit',
  create: 'Create schedule',
}

const writesTypeScriptFormat: ReadonlySet<ScheduleActionName> = new Set([
  'trigger',
  'backfill',
  'update',
  'create',
])

const needsOwner: ReadonlySet<ScheduleActionName> = new Set(['trigger', 'backfill', 'update'])

export function scheduleActionLabel(action: ScheduleActionName): string {
  return labels[action]
}

export function scheduleActionRole(action: ScheduleActionName): Role {
  return roleOf[action]
}

export function needsTypeScript(action: ScheduleActionName): boolean {
  return writesTypeScriptFormat.has(action)
}

export type ScheduleLanguage =
  | { language: 'typescript' }
  | { language: 'python'; reason: string }
  | { language: 'undecided'; reason: string }

const contextReasons: Record<Exclude<ContextFormat, 'superjson'>, ScheduleLanguage> = {
  pickle: {
    language: 'python',
    reason: 'its context is stored as a Python pickle, so a Python application owns it',
  },
  json: {
    language: 'undecided',
    reason:
      'its context is plain JSON, which is neither the TypeScript default (superjson) nor a Python pickle',
  },
  unrecognized: {
    language: 'undecided',
    reason: 'its context is in a format this app does not recognize',
  },
  empty: { language: 'undecided', reason: 'its context is empty' },
}

export function languageOfSchedule(format: ContextFormat): ScheduleLanguage {
  return format === 'superjson' ? { language: 'typescript' } : contextReasons[format]
}

export type ApplicationEvidence = { typescript: number; python: number }

export function languageOfApplication(application: string, evidence: ApplicationEvidence) {
  const { typescript, python } = evidence
  if (typescript > 0 && python === 0) {
    return { language: 'typescript' } satisfies ScheduleLanguage
  }
  if (python > 0 && typescript === 0) {
    return {
      language: 'python',
      reason: `the recorded workflows of application ${application} are written by Python`,
    } satisfies ScheduleLanguage
  }
  return {
    language: 'undecided',
    reason:
      typescript === 0
        ? `none of the recent workflows of application ${application} records whether Python or TypeScript wrote it`
        : `the recent workflows of application ${application} are written by both Python and TypeScript`,
  } satisfies ScheduleLanguage
}

const stillWork = 'Pause, Resume and Delete still work.'

export function languageRefusal(
  action: ScheduleActionName,
  found: ScheduleLanguage,
): string | null {
  if (!needsTypeScript(action) || found.language === 'typescript') {
    return null
  }
  const label = labels[action]
  if (found.language === 'python') {
    return `${label} is refused: ${found.reason}, and a Python application cannot run a schedule the TypeScript client writes. ${stillWork}`
  }
  return `${label} is refused: the app cannot tell which language runs this, because ${found.reason}. It never guesses. ${stillWork}`
}

export type ScheduleSubject = {
  status: string
  application: string | null
  timezone: string | null
  context: { format: ContextFormat }
}

export function scheduleStateRefusal(
  action: ScheduleActionName,
  subject: Pick<ScheduleSubject, 'status'>,
): string | null {
  if (action === 'pause' && subject.status !== 'ACTIVE') {
    return `Pause applies to ACTIVE schedules; this one is ${subject.status}.`
  }
  if (action === 'resume' && subject.status !== 'PAUSED') {
    return `Resume applies to PAUSED schedules; this one is ${subject.status}.`
  }
  return null
}

export function scheduleOwnerRefusal(
  action: ScheduleActionName,
  subject: Pick<ScheduleSubject, 'application'>,
): string | null {
  if (needsOwner.has(action) && subject.application === null) {
    return `${labels[action]} is refused: this schedule has no owning application, so the app cannot tell which application and which language run it. ${stillWork}`
  }
  return null
}

export function scheduleZoneRefusal(
  action: ScheduleActionName,
  subject: Pick<ScheduleSubject, 'timezone'>,
): string | null {
  if (action === 'backfill' && subject.timezone === null) {
    return `Backfill is refused: this schedule stores no time zone, so its application fires it in the local zone of the machine it runs on, which this app cannot know, and backfilled instants could be shifted against the real ticks. An admin can choose a time zone with Edit. ${stillWork}`
  }
  return null
}

export function scheduleRoleRefusal(action: ScheduleActionName, role: Role): string | null {
  const needed = roleOf[action]
  return hasRole(role, needed)
    ? null
    : `${labels[action]} needs the ${needed} role; you are signed in as ${role}.`
}

export function scheduleSchemaRefusal(schemaVersion: number): string | null {
  return actionsSupported(schemaVersion) ? null : actionsUnsupportedMessage(schemaVersion)
}

export function scheduleRefusal(
  action: Exclude<ScheduleActionName, 'create'>,
  subject: ScheduleSubject,
  ownerEvidence?: ApplicationEvidence,
): string | null {
  const ownerLanguage =
    ownerEvidence === undefined || subject.application === null || !needsOwner.has(action)
      ? null
      : languageRefusal(action, languageOfApplication(subject.application, ownerEvidence))
  return (
    scheduleStateRefusal(action, subject) ??
    languageRefusal(action, languageOfSchedule(subject.context.format)) ??
    scheduleOwnerRefusal(action, subject) ??
    ownerLanguage ??
    scheduleZoneRefusal(action, subject)
  )
}

export function scheduleAvailability(
  action: Exclude<ScheduleActionName, 'create'>,
  role: Role,
  schemaVersion: number,
  subject: ScheduleSubject,
): Availability {
  const reason =
    scheduleRoleRefusal(action, role) ??
    scheduleSchemaRefusal(schemaVersion) ??
    scheduleRefusal(action, subject)
  return reason === null ? { enabled: true } : { enabled: false, reason }
}

export function createAvailability(role: Role, schemaVersion: number): Availability {
  const reason = scheduleRoleRefusal('create', role) ?? scheduleSchemaRefusal(schemaVersion)
  return reason === null ? { enabled: true } : { enabled: false, reason }
}
