import type pg from 'pg'
import { describe, expect, it } from 'vitest'
import { AuditUnsafeError } from '../actions/audit'
import type { Principal } from '../auth/gate'
import { recordChange } from './changes'

const admin: Principal = { userId: '3', username: 'root', role: 'admin', csrfToken: 'x' }

function fakeDb() {
  const calls: { sql: string; values: unknown[] }[] = []
  const db = {
    query: async (sql: string, values: unknown[]) => {
      calls.push({ sql, values })
      return { rows: [{ id: '41' }] }
    },
  }
  return { db: db as unknown as pg.PoolClient, calls }
}

describe('recording a change to users or connections', () => {
  it('writes one succeeded entry with the actor, role, target and parameters', async () => {
    const { db, calls } = fakeDb()
    const id = await recordChange(db, admin, {
      action: 'user_role',
      targetIds: ['9'],
      parameters: { username: 'vera', from: 'viewer', to: 'admin' },
    })
    expect(id).toBe('41')
    expect(calls).toHaveLength(1)
    const values = (calls[0] as { values: unknown[] }).values
    const [actor, actorId, actorRole, action, connectionId, connectionName, targets, parameters] =
      values
    expect([actor, actorId, actorRole, action, connectionId, connectionName]).toEqual([
      'root',
      '3',
      'admin',
      'user_role',
      null,
      null,
    ])
    expect(targets).toEqual(['9'])
    expect(JSON.parse(parameters as string)).toEqual({
      username: 'vera',
      from: 'viewer',
      to: 'admin',
    })
    expect(values[8]).toBe('succeeded')
  })

  it('names the connection on a connection change', async () => {
    const { db, calls } = fakeDb()
    await recordChange(db, admin, {
      action: 'connection_update',
      targetIds: ['5'],
      connection: { id: '5', name: 'prod' },
      parameters: { changed: 'writeUrl' },
    })
    const values = (calls[0] as { values: unknown[] }).values
    expect([values[4], values[5]]).toEqual(['5', 'prod'])
  })

  it('accepts the parameters a connection create, a connection update and a password change write', async () => {
    const { db, calls } = fakeDb()
    await recordChange(db, admin, {
      action: 'connection_create',
      targetIds: ['5'],
      connection: { id: '5', name: 'prod' },
      parameters: { endpoints: 'read and write' },
    })
    await recordChange(db, admin, {
      action: 'connection_update',
      targetIds: ['5'],
      connection: { id: '5', name: 'prod' },
      parameters: { changed: 'name, read, write', previousName: 'old' },
    })
    await recordChange(db, admin, {
      action: 'user_password_change',
      targetIds: ['9'],
      parameters: { username: 'vera' },
    })
    expect(calls).toHaveLength(3)
  })

  it('refuses an entry that would carry a password or a connection string, writing nothing', async () => {
    const { db, calls } = fakeDb()
    await expect(
      recordChange(db, admin, {
        action: 'user_create',
        targetIds: ['9'],
        parameters: { password: 'hunter2-hunter2' },
      }),
    ).rejects.toThrow(AuditUnsafeError)
    await expect(
      recordChange(db, admin, {
        action: 'connection_create',
        targetIds: ['5'],
        parameters: { target: 'postgres://u:secret@host/db' },
      }),
    ).rejects.toThrow(AuditUnsafeError)
    expect(calls).toHaveLength(0)
  })
})
