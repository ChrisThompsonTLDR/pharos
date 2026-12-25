import { describe, expect, it } from 'vitest'
import { type AuditEntry, assertAuditSafe } from './audit'

const entry: AuditEntry = {
  actor: 'ada',
  actorId: '7',
  actorRole: 'operator',
  action: 'cancel',
  connectionId: '1',
  connectionName: 'shop',
  targetIds: ['wf-1'],
  parameters: { cancelChildren: false, expectedCount: 1 },
  outcome: 'succeeded',
  message: null,
}

describe('an audit entry never holds a secret', () => {
  it('accepts the parameters an action records', () => {
    expect(() => assertAuditSafe(entry)).not.toThrow()
  })

  it.each(['password', 'writeUrl', 'readUrl', 'apiToken', 'client_secret', 'credentials'])(
    'refuses a parameter named %s',
    (key) => {
      expect(() => assertAuditSafe({ ...entry, parameters: { [key]: 'x' } })).toThrow(/secret/)
    },
  )

  it('refuses a URL with a password in a value or in the message', () => {
    expect(() =>
      assertAuditSafe({
        ...entry,
        parameters: { note: 'postgres://pharos_rw:hunter2@db:5432/app' },
      }),
    ).toThrow(/password/)
    expect(() =>
      assertAuditSafe({ ...entry, message: 'failed at postgres://u:hunter2@db/app' }),
    ).toThrow(/password/)
  })
})
