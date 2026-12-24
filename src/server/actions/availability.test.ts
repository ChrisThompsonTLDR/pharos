import { describe, expect, it } from 'vitest'
import { WORKFLOW_STATUSES } from '../../components/status/statuses'
import { roles } from '../auth/policy'
import {
  actionNames,
  availability,
  queueAvailability,
  queueLabel,
  standaloneAvailability,
} from './availability'

const cancelable = ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED']

describe('which actions apply, for every status and every role', () => {
  it('knows every status the app shows', () => {
    expect(WORKFLOW_STATUSES).toHaveLength(8)
  })

  it.each(WORKFLOW_STATUSES)('Cancel for %s', (status) => {
    for (const role of roles) {
      const result = availability('cancel', status, role, 132)
      if (role === 'viewer') {
        expect(result).toEqual({
          enabled: false,
          reason: 'Cancel needs the operator role; you are signed in as viewer.',
        })
      } else if (cancelable.includes(status)) {
        expect(result).toEqual({ enabled: true })
      } else {
        expect(result).toEqual({
          enabled: false,
          reason: `Cancel applies to pending, enqueued, delayed or suspended workflows; this one is ${status}.`,
        })
      }
    }
  })

  it.each(WORKFLOW_STATUSES)(
    'Delete is for an admin on a finished workflow only, for %s',
    (status) => {
      const finished = ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']
      for (const role of roles) {
        const result = availability('delete', status, role, 132)
        if (role !== 'admin') {
          expect(result).toEqual({
            enabled: false,
            reason: `Delete needs the admin role; you are signed in as ${role}.`,
          })
        } else if (finished.includes(status)) {
          expect(result).toEqual({ enabled: true })
        } else {
          expect(result).toEqual({
            enabled: false,
            reason: `Delete applies to finished workflows; this one is ${status}.`,
          })
        }
      }
    },
  )

  it.each(WORKFLOW_STATUSES)('Fork is enabled for an operator and an admin on %s', (status) => {
    expect(availability('fork', status, 'operator', 132)).toEqual({ enabled: true })
    expect(availability('fork', status, 'admin', 132)).toEqual({ enabled: true })
    expect(availability('fork', status, 'viewer', 132).enabled).toBe(false)
  })

  it.each(WORKFLOW_STATUSES)(
    'Resume for %s applies only to canceled or out of retries',
    (status) => {
      const result = availability('resume', status, 'operator', 132)
      if (['CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(status)) {
        expect(result).toEqual({ enabled: true })
      } else {
        expect(result.enabled).toBe(false)
        expect(result).toMatchObject({ reason: expect.stringContaining(`this one is ${status}`) })
      }
    },
  )

  it('points a failed workflow to Rewind, because the SDK leaves a workflow in ERROR alone', () => {
    expect(availability('resume', 'ERROR', 'operator', 132)).toEqual({
      enabled: false,
      reason:
        'Resume applies to canceled or out of retries workflows; this one is ERROR, which is finished with its error recorded, so use Rewind to run it again.',
    })
  })

  it.each(WORKFLOW_STATUSES)('Rewind for %s applies only to finished workflows', (status) => {
    const result = availability('rewind', status, 'operator', 132)
    if (['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(status)) {
      expect(result).toEqual({ enabled: true })
    } else {
      expect(result).toEqual({
        enabled: false,
        reason: `Rewind applies to finished workflows; this one is ${status}, so cancel it first.`,
      })
    }
  })

  it('shows Resume and Rewind the viewer role reason first', () => {
    for (const action of ['resume', 'rewind'] as const) {
      expect(availability(action, 'CANCELLED', 'viewer', 132)).toEqual({
        enabled: false,
        reason: `${action === 'resume' ? 'Resume' : 'Rewind'} needs the operator role; you are signed in as viewer.`,
      })
    }
  })

  it('names the state before the wiring when the state does not apply', () => {
    expect(availability('resume', 'SUCCESS', 'operator', 132)).toEqual({
      enabled: false,
      reason: 'Resume applies to canceled or out of retries workflows; this one is SUCCESS.',
    })
    expect(availability('delete', 'PENDING', 'admin', 132)).toEqual({
      enabled: false,
      reason: 'Delete applies to finished workflows; this one is PENDING.',
    })
  })

  it('names the role before anything else, and Delete needs an admin', () => {
    expect(availability('delete', 'SUCCESS', 'operator', 132)).toEqual({
      enabled: false,
      reason: 'Delete needs the admin role; you are signed in as operator.',
    })
    expect(availability('fork', 'PENDING', 'viewer', 132)).toEqual({
      enabled: false,
      reason: 'Fork needs the operator role; you are signed in as viewer.',
    })
  })
})

describe('the action window starts at schema 126', () => {
  it.each(WORKFLOW_STATUSES)(
    'disables every action for every role on schema 125 for %s',
    (status) => {
      for (const action of actionNames) {
        for (const role of roles) {
          if (role === 'viewer' || (action === 'delete' && role === 'operator')) {
            continue
          }
          expect(availability(action, status, role, 125)).toEqual({
            enabled: false,
            reason:
              'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
          })
        }
      }
    },
  )

  it('enables Cancel, Resume, Rewind and Delete at every schema a client serves and keeps the role reason first', () => {
    for (const version of [126, 130, 132, 133, 136, 139, 142]) {
      expect(availability('cancel', 'PENDING', 'operator', version)).toEqual({ enabled: true })
      expect(availability('resume', 'CANCELLED', 'operator', version)).toEqual({ enabled: true })
      expect(availability('rewind', 'SUCCESS', 'operator', version)).toEqual({ enabled: true })
      expect(availability('delete', 'SUCCESS', 'admin', version)).toEqual({ enabled: true })
    }
    expect(availability('cancel', 'PENDING', 'viewer', 125).enabled).toBe(false)
    expect(availability('cancel', 'PENDING', 'viewer', 125)).toMatchObject({
      reason: expect.stringContaining('needs the operator role'),
    })
  })
})

describe('Enqueue and Send, which belong to no workflow', () => {
  it.each(['enqueue', 'send'] as const)('%s needs an operator or an admin', (action) => {
    expect(standaloneAvailability(action, 'viewer', 132)).toEqual({
      enabled: false,
      reason: `${action === 'enqueue' ? 'Enqueue' : 'Send message'} needs the operator role; you are signed in as viewer.`,
    })
    for (const role of ['operator', 'admin'] as const) {
      expect(standaloneAvailability(action, role, 132)).toEqual({ enabled: true })
    }
  })

  it.each(['enqueue', 'send'] as const)(
    '%s is refused below schema 126, after the role',
    (action) => {
      expect(standaloneAvailability(action, 'operator', 125)).toEqual({
        enabled: false,
        reason: 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
      })
      expect(standaloneAvailability(action, 'viewer', 125)).toMatchObject({
        reason: expect.stringContaining('needs the operator role'),
      })
    },
  )

  it.each([126, 130, 132, 133, 136, 139, 142])('both are available at schema %s', (version) => {
    expect(standaloneAvailability('enqueue', 'operator', version)).toEqual({ enabled: true })
    expect(standaloneAvailability('send', 'admin', version)).toEqual({ enabled: true })
  })
})

describe('Register queue and Delete queue, which belong to an admin', () => {
  it.each(['register', 'delete'] as const)('%s needs the admin role', (action) => {
    for (const role of ['viewer', 'operator'] as const) {
      expect(queueAvailability(action, role, 132)).toEqual({
        enabled: false,
        reason: `${queueLabel(action)} needs the admin role; you are signed in as ${role}.`,
      })
    }
    expect(queueAvailability(action, 'admin', 132)).toEqual({ enabled: true })
  })

  it.each(['register', 'delete'] as const)(
    '%s is refused below schema 126, after the role',
    (action) => {
      expect(queueAvailability(action, 'admin', 125)).toEqual({
        enabled: false,
        reason: 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
      })
      expect(queueAvailability(action, 'operator', 125)).toMatchObject({
        reason: expect.stringContaining('needs the admin role'),
      })
    },
  )

  it('is named in words a person reads', () => {
    expect(queueLabel('register')).toBe('Register queue')
    expect(queueLabel('delete')).toBe('Delete queue')
  })
})
