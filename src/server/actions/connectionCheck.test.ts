import type pg from 'pg'
import { describe, expect, it } from 'vitest'
import { scopeOf } from './cancel'
import { bindScope, connectionChanged, connectionOfScope } from './connectionCheck'

const poolWith = (names: Record<string, string>) =>
  ({
    query: async (_text: string, [id]: [string]) => ({
      rows: names[id] === undefined ? [] : [{ name: names[id] }],
    }),
  }) as unknown as pg.Pool

describe('the connection a scope was made on', () => {
  it('is the prefix of the scope', () => {
    expect(connectionOfScope(bindScope('12', 'abc'))).toBe('12')
    expect(connectionOfScope(scopeOf('7', ['wf']))).toBe('7')
  })

  it('is unknown for a value that is not a bound scope', () => {
    expect(connectionOfScope('unchecked')).toBeNull()
    expect(connectionOfScope('x.abc')).toBeNull()
    expect(connectionOfScope('')).toBeNull()
  })
})

describe('a confirmation made on another connection', () => {
  const now = { id: '2', name: 'production' }

  it('is refused naming both connections, as its own kind of refusal', async () => {
    const failure = await connectionChanged(poolWith({ '1': 'staging' }), '1', now)
    expect(failure).toMatchObject({ status: 409, error: 'connection_changed' })
    expect(failure?.message).toContain('staging')
    expect(failure?.message).toContain('production')
    expect(failure?.message).toContain('Nothing was changed')
  })

  it('says so when the connection it was made on no longer exists', async () => {
    const failure = await connectionChanged(poolWith({}), '1', now)
    expect(failure?.message).toContain('no longer exists')
  })

  it('passes when it is the active connection, or the value carries no connection', async () => {
    expect(await connectionChanged(poolWith({}), '2', now)).toBeNull()
    expect(await connectionChanged(poolWith({}), null, now)).toBeNull()
  })
})
