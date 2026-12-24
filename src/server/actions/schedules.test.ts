import { describe, expect, it } from 'vitest'
import type { ScheduleActionContext, ScheduleSummary } from '../dbos/read'
import { BadRequest } from './cancel'
import { backfillCap } from './scheduleRules'
import {
  checkCreate,
  checkExisting as checkExistingOn,
  parseBackfillBody,
  parseCreateBody,
  parseUpdateBody,
  scopeOfSchedule as scopeOfScheduleOn,
} from './schedules'

const connection = '1'
const scopeOfSchedule = (schedule: ScheduleSummary, digest: string | null) =>
  scopeOfScheduleOn(connection, schedule, digest)
const checkExisting = (
  ...args: [
    Parameters<typeof checkExistingOn>[0],
    Parameters<typeof checkExistingOn>[1],
    Parameters<typeof checkExistingOn>[2],
  ]
) => checkExistingOn(...args, connection)

const requestId = '3f2b8a1c-5d4e-4f6a-9b7c-1a2b3c4d5e6f'

const typescript: ScheduleSummary = {
  name: 'billing-nightly-report',
  workflow: 'nightly_report',
  cron: '0 3 * * *',
  status: 'ACTIVE',
  queue: null,
  application: 'billing-typescript',
  timezone: 'UTC',
  automaticBackfill: false,
  lastFiredAt: null,
  context: { format: 'superjson', bytes: 61 },
}
const python: ScheduleSummary = {
  ...typescript,
  name: 'orders-nightly-report',
  application: 'orders-python',
  context: { format: 'pickle', bytes: 40 },
}

const owners = [
  { name: 'billing-typescript', typescript: 9, python: 0 },
  { name: 'orders-python', typescript: 0, python: 9 },
]

const contextOf = (
  schedule: ScheduleSummary | null,
  applications: ScheduleActionContext['applications'] = owners,
  digest = 'd1',
): ScheduleActionContext => ({ schemaVersion: 132, schedule, digest, applications })

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof BadRequest) {
      return error.message
    }
    throw error
  }
  throw new Error('the request was accepted but should have been refused')
}

const named = {
  name: 'billing-nightly-report',
  requestId,
  scope: scopeOfSchedule(typescript, 'd1'),
}

describe('the scope of a schedule', () => {
  it('is a stable hash of what a person sees and changes with any of it', () => {
    expect(scopeOfSchedule(typescript, 'd1')).toMatch(/^1\.[0-9a-f]{64}$/)
    expect(scopeOfSchedule(typescript, 'd1')).toBe(scopeOfSchedule({ ...typescript }, 'd1'))
    for (const changed of [
      { cron: '0 4 * * *' },
      { status: 'PAUSED' },
      { queue: 'q' },
      { timezone: 'Asia/Tokyo' },
      { automaticBackfill: true },
      { application: 'other' },
      { workflow: 'other' },
      { context: { format: 'superjson', bytes: 62 } },
      { context: { format: 'json', bytes: 61 } },
    ] as const) {
      expect(scopeOfSchedule({ ...typescript, ...changed }, 'd1')).not.toBe(
        scopeOfSchedule(typescript, 'd1'),
      )
    }
  })
})

describe('what an existing schedule must be before an action runs', () => {
  it('says so when the schedule is gone, without guessing', () => {
    expect(checkExisting('pause', named, contextOf(null))).toMatchObject({
      status: 404,
      error: 'not_found',
    })
  })

  it('refuses a Python schedule for the actions that write the TypeScript format, with the reason', () => {
    for (const action of ['trigger', 'backfill', 'update'] as const) {
      const failure = checkExisting(
        action,
        { ...named, name: python.name, scope: scopeOfSchedule(python, 'd1') },
        contextOf(python),
      )
      expect(failure).toMatchObject({ status: 409, error: 'not_applicable' })
      expect(failure?.message).toContain(
        'a Python application cannot run a schedule the TypeScript client writes',
      )
    }
  })

  it('lets pause and delete through for a Python schedule, and resume once it is paused', () => {
    const scope = scopeOfSchedule(python, 'd1')
    const call = { ...named, name: python.name, scope }
    expect(checkExisting('pause', call, contextOf(python))).toBeNull()
    expect(checkExisting('delete', call, contextOf(python))).toBeNull()
    const paused = { ...python, status: 'PAUSED' }
    expect(
      checkExisting('resume', { ...call, scope: scopeOfSchedule(paused, 'd1') }, contextOf(paused)),
    ).toBeNull()
  })

  it('refuses a context that is neither superjson nor a pickle instead of guessing', () => {
    const plain = { ...typescript, context: { format: 'json' as const, bytes: 17 } }
    const failure = checkExisting(
      'trigger',
      { ...named, scope: scopeOfSchedule(plain, 'd1') },
      contextOf(plain),
    )
    expect(failure?.message).toContain('It never guesses.')
  })

  it('refuses a confirmation that was shown on another connection', () => {
    expect(checkExistingOn('pause', named, contextOf(typescript), '2')).toMatchObject({
      status: 409,
      error: 'count_changed',
    })
    expect(scopeOfScheduleOn('2', typescript, 'd1')).not.toBe(named.scope)
  })

  it('refuses a schedule that changed after the confirmation was shown', () => {
    const changed = { ...typescript, cron: '0 4 * * *' }
    expect(checkExisting('update', named, contextOf(changed))).toMatchObject({
      status: 409,
      error: 'count_changed',
    })
  })

  it('accepts an unchanged TypeScript schedule for every action', () => {
    for (const action of ['trigger', 'backfill', 'update', 'delete', 'pause'] as const) {
      expect(checkExisting(action, named, contextOf(typescript))).toBeNull()
    }
  })
})

describe('the owner of a schedule decides as well as its context', () => {
  const call = { ...named, scope: scopeOfSchedule(typescript, 'd1') }
  const pythonOwned = { ...typescript, application: 'orders-python' }
  const owned = { ...call, scope: scopeOfSchedule(pythonOwned, 'd1') }

  it.each(['trigger', 'backfill', 'update'] as const)(
    'refuses %s for a superjson schedule whose owner records Python workflows',
    (action) => {
      const failure = checkExisting(action, owned, contextOf(pythonOwned))
      expect(failure).toMatchObject({ status: 409, error: 'not_applicable' })
      expect(failure?.message).toContain('are written by Python')
    },
  )

  it.each(['trigger', 'backfill', 'update'] as const)(
    'refuses %s when the owner has no recorded language or both',
    (action) => {
      for (const applications of [[], [{ name: 'billing-typescript', typescript: 1, python: 1 }]]) {
        const failure = checkExisting(action, call, contextOf(typescript, applications))
        expect(failure?.message).toContain('It never guesses.')
      }
    },
  )

  it.each(['trigger', 'backfill', 'update'] as const)(
    'refuses %s for an unclaimed schedule',
    (action) => {
      const unclaimed = { ...typescript, application: null }
      const failure = checkExisting(
        action,
        { ...call, scope: scopeOfSchedule(unclaimed, 'd1') },
        contextOf(unclaimed),
      )
      expect(failure?.message).toContain('no owning application')
    },
  )

  it('refuses a backfill, not the other actions, when no time zone is stored', () => {
    const zoneless = { ...typescript, timezone: null }
    const zoned = { ...call, scope: scopeOfSchedule(zoneless, 'd1') }
    expect(checkExisting('backfill', zoned, contextOf(zoneless))?.message).toContain(
      'stores no time zone',
    )
    for (const action of ['trigger', 'update', 'pause'] as const) {
      expect(checkExisting(action, zoned, contextOf(zoneless))).toBeNull()
    }
  })

  it('lets pause, resume and delete through whatever the owner records', () => {
    expect(checkExisting('pause', owned, contextOf(pythonOwned, []))).toBeNull()
    expect(checkExisting('delete', owned, contextOf(pythonOwned, []))).toBeNull()
  })

  it('treats a changed context, even of the same size, as a changed schedule', () => {
    expect(checkExisting('update', call, contextOf(typescript, owners, 'd2'))).toMatchObject({
      error: 'count_changed',
    })
  })
})

describe('what a new schedule must be before it is created', () => {
  const create = { name: 'fresh', application: 'billing-typescript' }

  it('is allowed for an application whose recorded workflows are all TypeScript', () => {
    expect(
      checkCreate(
        create,
        contextOf(null, [{ name: 'billing-typescript', typescript: 40, python: 0 }]),
      ),
    ).toBeNull()
  })

  it('is refused for a Python application with the Python reason', () => {
    const failure = checkCreate(
      { ...create, application: 'orders-python' },
      contextOf(null, [{ name: 'orders-python', typescript: 0, python: 12 }]),
    )
    expect(failure).toMatchObject({ status: 409, error: 'not_applicable' })
    expect(failure?.message).toContain(
      'a Python application cannot run a schedule the TypeScript client writes',
    )
  })

  it.each([
    ['an application with no recorded language', []],
    ['an application written by both', [{ name: 'billing-typescript', typescript: 1, python: 1 }]],
  ] as const)('is refused, never guessed, for %s', (_label, applications) => {
    const failure = checkCreate(create, contextOf(null, [...applications]))
    expect(failure?.message).toContain('It never guesses.')
  })

  it('is refused when the name is taken', () => {
    expect(
      checkCreate(
        create,
        contextOf(typescript, [{ name: 'billing-typescript', typescript: 1, python: 0 }]),
      ),
    ).toMatchObject({ status: 409, error: 'not_applicable' })
  })
})

describe('the body of a backfill', () => {
  const body = {
    ...named,
    start: '2026-01-01T00:00:00Z',
    end: '2026-01-04T00:00:00Z',
    expectedCount: 3,
  }

  it('reads the range as instants and records it', () => {
    const parsed = parseBackfillBody(body)
    expect(parsed.command.start.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(parsed.command.end.toISOString()).toBe('2026-01-04T00:00:00.000Z')
    expect(parsed.expectedCount).toBe(3)
    expect(parsed.targetIds).toEqual(['billing-nightly-report'])
    expect(parsed.parameters).toMatchObject({
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-04T00:00:00.000Z',
      requestId,
    })
  })

  it('refuses an end in the future, which would run ticks before they are due', () => {
    const later = new Date(Date.now() + 3_600_000).toISOString()
    expect(refusal(() => parseBackfillBody({ ...body, end: later }))).toContain(
      'end must not be in the future',
    )
  })

  it.each([
    ['a start without a time zone', { start: '2026-01-01T00:00:00' }],
    ['a start that is not a date', { start: 'yesterday' }],
    ['an impossible date', { start: '2026-02-31T00:00:00Z' }],
    ['an end that is not text', { end: 5 }],
    ['an end before the start', { end: '2025-12-31T00:00:00Z' }],
    ['an end equal to the start', { end: '2026-01-01T00:00:00Z' }],
    ['a range longer than 366 days', { end: '2027-02-01T00:00:00Z' }],
    ['a missing scope', { scope: undefined }],
    ['a scope that is not a hash', { scope: 'abc' }],
    ['a request id that is not a UUID', { requestId: 'nope' }],
    ['an expected count of zero', { expectedCount: 0 }],
    ['a name with a control character', { name: 'a\nb' }],
  ])('refuses %s', (_label, change) => {
    expect(() => parseBackfillBody({ ...body, ...change })).toThrow(BadRequest)
  })

  it('exposes the cap on runs', () => {
    expect(backfillCap).toBe(1000)
  })
})

describe('the body of an update', () => {
  it('sends only what was changed and never records the context text', () => {
    const parsed = parseUpdateBody({
      ...named,
      expectedCount: 1,
      cron: '0 4 * * *',
      queueName: null,
      context: '{"audience": "secret-ops"}',
    })
    expect(parsed.command).toMatchObject({
      cron: '0 4 * * *',
      queueName: null,
      context: { value: { audience: 'secret-ops' } },
    })
    expect(parsed.command).not.toHaveProperty('timezone')
    expect(parsed.command).not.toHaveProperty('automaticBackfill')
    expect(parsed.parameters).toMatchObject({
      changed: 'cron,queueName,context',
      cron: '0 4 * * *',
      queueName: null,
      serialization: 'superjson',
      contextChars: 26,
    })
    expect(JSON.stringify(parsed.parameters)).not.toContain('secret-ops')
  })

  it('refuses a body that changes nothing', () => {
    expect(refusal(() => parseUpdateBody({ ...named, expectedCount: 1 }))).toContain(
      'nothing to change',
    )
  })

  it.each([
    ['a cron that DBOS rejects', { cron: 'every day' }],
    ['a time zone that DBOS rejects', { timezone: 'Mars/Olympus' }],
    ['a context that is not JSON', { context: 'ops' }],
    ['a context with a number that would be rounded', { context: '12345678901234567890' }],
    ['a flag that is not a boolean', { automaticBackfill: 'yes' }],
    ['a queue that is only spaces', { queueName: '   ' }],
  ])('refuses %s', (_label, change) => {
    expect(() => parseUpdateBody({ ...named, expectedCount: 1, ...change })).toThrow(BadRequest)
  })
})

describe('the body of a create', () => {
  const create = {
    requestId,
    name: 'fresh-report',
    workflowName: 'nightly_report',
    application: 'billing-typescript',
    cron: '0 3 * * *',
    context: '{"audience": "ops"}',
    expectedCount: 1,
  }

  it('reads a JSON context, records its size and format but not its text', () => {
    const parsed = parseCreateBody({ ...create, timezone: 'UTC', queueName: 'ts-reports' })
    expect(parsed.command).toMatchObject({
      name: 'fresh-report',
      application: 'billing-typescript',
      cron: '0 3 * * *',
      timezone: 'UTC',
      queueName: 'ts-reports',
      automaticBackfill: false,
      context: { audience: 'ops' },
    })
    expect(parsed.parameters).toMatchObject({
      serialization: 'superjson',
      contextChars: 19,
      automaticBackfill: false,
    })
    expect(JSON.stringify(parsed.parameters)).not.toContain('ops"')
  })

  it.each([
    ['no application', { application: undefined }],
    ['an empty workflow name', { workflowName: '' }],
    ['a cron DBOS rejects', { cron: '99 * * * *' }],
    ['a time zone DBOS rejects', { timezone: 'Nowhere/Land' }],
    ['no context', { context: undefined }],
    ['a context that is not JSON', { context: '{audience: ops}' }],
  ])('refuses %s', (_label, change) => {
    expect(() => parseCreateBody({ ...create, ...change })).toThrow(BadRequest)
  })
})
