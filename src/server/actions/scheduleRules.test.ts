import { describe, expect, it } from 'vitest'
import type { Role } from '../auth/policy'
import type { ContextFormat } from '../dbos/scheduleContext'
import {
  createAvailability,
  languageOfApplication,
  languageOfSchedule,
  languageRefusal,
  type ScheduleActionName,
  type ScheduleSubject,
  scheduleActionNames,
  scheduleActionRole,
  scheduleAuditAction,
  scheduleAvailability,
} from './scheduleRules'

const typescript: ScheduleSubject = {
  status: 'ACTIVE',
  application: 'billing-typescript',
  timezone: 'UTC',
  context: { format: 'superjson' },
}
const python: ScheduleSubject = {
  status: 'ACTIVE',
  application: 'orders-python',
  timezone: 'UTC',
  context: { format: 'pickle' },
}
const existing = scheduleActionNames.filter(
  (name): name is Exclude<ScheduleActionName, 'create'> => name !== 'create',
)
const alwaysAllowed = ['pause', 'resume', 'delete'] as const
const typescriptOnly = ['trigger', 'backfill', 'update'] as const

function subjectFor(action: ScheduleActionName, base: ScheduleSubject): ScheduleSubject {
  return { ...base, status: action === 'resume' ? 'PAUSED' : base.status }
}

describe('the roles of the schedule actions', () => {
  it.each([
    ['pause', 'operator'],
    ['resume', 'operator'],
    ['trigger', 'operator'],
    ['backfill', 'operator'],
    ['delete', 'admin'],
    ['update', 'admin'],
    ['create', 'admin'],
  ] as const)('%s needs the %s role', (action, role) => {
    expect(scheduleActionRole(action)).toBe(role)
  })

  it('names every audit action with the schedule_ prefix', () => {
    expect(scheduleActionNames.map(scheduleAuditAction)).toEqual([
      'schedule_pause',
      'schedule_resume',
      'schedule_delete',
      'schedule_trigger',
      'schedule_backfill',
      'schedule_update',
      'schedule_create',
    ])
  })
})

describe('the language the app decides from stored data', () => {
  it('reads superjson as TypeScript and a pickle as Python', () => {
    expect(languageOfSchedule('superjson')).toEqual({ language: 'typescript' })
    expect(languageOfSchedule('pickle').language).toBe('python')
  })

  it.each(['json', 'unrecognized', 'empty'] as ContextFormat[])(
    'cannot decide from a %s context and says so',
    (format) => {
      const found = languageOfSchedule(format)
      expect(found.language).toBe('undecided')
    },
  )

  it('decides an application from recorded workflows only when they agree', () => {
    expect(languageOfApplication('a', { typescript: 3, python: 0 })).toEqual({
      language: 'typescript',
    })
    expect(languageOfApplication('a', { typescript: 0, python: 2 }).language).toBe('python')
    const mixed = languageOfApplication('a', { typescript: 1, python: 1 })
    expect(mixed.language).toBe('undecided')
    expect(mixed).toMatchObject({ reason: expect.stringContaining('both Python and TypeScript') })
    const none = languageOfApplication('a', { typescript: 0, python: 0 })
    expect(none.language).toBe('undecided')
    expect(none).toMatchObject({ reason: expect.stringContaining('none of the recent workflows') })
  })

  it('refuses nothing for pause, resume and delete, whatever the language', () => {
    for (const action of alwaysAllowed) {
      expect(languageRefusal(action, languageOfSchedule('pickle'))).toBeNull()
      expect(languageRefusal(action, languageOfSchedule('json'))).toBeNull()
    }
  })
})

describe('what a schedule offers each role on schema 132', () => {
  it.each(
    existing.flatMap((action) =>
      (['operator', 'admin'] as Role[]).map((role) => [action, role] as const),
    ),
  )('%s for a %s on a TypeScript schedule', (action, role) => {
    const found = scheduleAvailability(action, role, 132, subjectFor(action, typescript))
    expect(found.enabled).toBe(scheduleActionRole(action) === 'operator' || role === 'admin')
  })

  it.each(alwaysAllowed)('%s works for a Python schedule', (action) => {
    expect(scheduleAvailability(action, 'admin', 132, subjectFor(action, python))).toEqual({
      enabled: true,
    })
  })

  it.each(typescriptOnly)('%s is refused for a Python schedule with the reason', (action) => {
    const found = scheduleAvailability(action, 'admin', 132, python)
    expect(found.enabled).toBe(false)
    if (!found.enabled) {
      expect(found.reason).toContain(
        'a Python application cannot run a schedule the TypeScript client writes',
      )
      expect(found.reason).toContain('Pause, Resume and Delete still work.')
    }
  })

  it.each(typescriptOnly)(
    '%s is refused, never guessed, when the context format is unclear',
    (action) => {
      for (const format of ['json', 'unrecognized', 'empty'] as ContextFormat[]) {
        const found = scheduleAvailability(action, 'admin', 132, {
          ...typescript,
          context: { format },
        })
        expect(found.enabled).toBe(false)
        if (!found.enabled) {
          expect(found.reason).toContain('cannot tell which language runs this')
          expect(found.reason).toContain('It never guesses.')
        }
      }
    },
  )

  it.each(typescriptOnly)('%s is refused for a schedule with no owner', (action) => {
    const found = scheduleAvailability(action, 'admin', 132, { ...typescript, application: null })
    expect(found.enabled).toBe(false)
    if (!found.enabled) {
      expect(found.reason).toContain('no owning application')
    }
    expect(
      scheduleAvailability('pause', 'admin', 132, { ...typescript, application: null }).enabled,
    ).toBe(true)
  })

  it('refuses a backfill when no time zone is stored, and only a backfill', () => {
    const zoneless = { ...typescript, timezone: null }
    const found = scheduleAvailability('backfill', 'operator', 132, zoneless)
    expect(found.enabled).toBe(false)
    if (!found.enabled) {
      expect(found.reason).toContain('stores no time zone')
      expect(found.reason).toContain('Edit')
    }
    expect(scheduleAvailability('trigger', 'operator', 132, zoneless).enabled).toBe(true)
  })

  it('offers pause only to an active schedule and resume only to a paused one', () => {
    expect(scheduleAvailability('pause', 'operator', 132, typescript).enabled).toBe(true)
    expect(
      scheduleAvailability('pause', 'operator', 132, { ...typescript, status: 'PAUSED' }),
    ).toEqual({ enabled: false, reason: 'Pause applies to ACTIVE schedules; this one is PAUSED.' })
    expect(scheduleAvailability('resume', 'operator', 132, typescript)).toEqual({
      enabled: false,
      reason: 'Resume applies to PAUSED schedules; this one is ACTIVE.',
    })
    expect(
      scheduleAvailability('resume', 'operator', 132, { ...typescript, status: 'PAUSED' }).enabled,
    ).toBe(true)
  })

  it('lets a paused schedule be triggered, backfilled and edited', () => {
    for (const action of typescriptOnly) {
      expect(
        scheduleAvailability(action, 'admin', 132, { ...typescript, status: 'PAUSED' }).enabled,
      ).toBe(true)
    }
  })
})

describe('the role and schema reasons come before the language reasons', () => {
  it.each([
    ['pause', 'operator'],
    ['trigger', 'operator'],
    ['backfill', 'operator'],
    ['delete', 'admin'],
    ['update', 'admin'],
  ] as const)('%s tells a viewer to get the %s role', (action, role) => {
    expect(scheduleAvailability(action, 'viewer', 132, python)).toEqual({
      enabled: false,
      reason: `${action === 'update' ? 'Edit' : action.charAt(0).toUpperCase() + action.slice(1)} needs the ${role} role; you are signed in as viewer.`,
    })
  })

  it('tells an operator that delete, edit and create need an admin', () => {
    expect(scheduleAvailability('delete', 'operator', 132, typescript).enabled).toBe(false)
    expect(scheduleAvailability('update', 'operator', 132, typescript).enabled).toBe(false)
    expect(createAvailability('operator', 132)).toEqual({
      enabled: false,
      reason: 'Create schedule needs the admin role; you are signed in as operator.',
    })
    expect(createAvailability('admin', 132)).toEqual({ enabled: true })
  })

  it.each(existing)('%s says actions need schema 126 on schema 125', (action) => {
    expect(scheduleAvailability(action, 'admin', 125, subjectFor(action, typescript))).toEqual({
      enabled: false,
      reason: 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
    })
    expect(createAvailability('admin', 125)).toEqual({
      enabled: false,
      reason: 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
    })
  })
})
