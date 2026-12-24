import type pg from 'pg'
import { describe, expect, it } from 'vitest'
import { ReadOnlySession } from './session'
import { listWorkflowsQuery } from './statements'

const range = { fromMs: 1_700_000_000_000, toMs: 1_700_086_400_000 }

function fakeClient(fail: Error | null = null) {
  const sent: string[] = []
  const client = {
    async query(text: string) {
      sent.push(text)
      if (fail !== null && !text.startsWith('SET LOCAL')) {
        throw fail
      }
      return { rows: [{ workflow_uuid: 'w1' }] }
    },
  }
  return { sent, session: new ReadOnlySession(client as unknown as pg.Client, { error: null }) }
}

describe('a statement that drives one scan per value', () => {
  const driven = listWorkflowsQuery(range, null, 51, { name: ['a'] })
  const plain = listWorkflowsQuery(range, null, 51, { status: ['ERROR'] })

  it('turns bitmap scans off for that statement only and back on after it', async () => {
    expect(driven.statement.orderedScan).toBe(true)
    const { sent, session } = fakeClient()
    await session.rows(driven.statement, driven.values)
    expect(sent).toEqual([
      'SET LOCAL enable_bitmapscan = off',
      driven.statement.text,
      'SET LOCAL enable_bitmapscan = on',
    ])
  })

  it('leaves the planner alone for every other statement', async () => {
    expect(plain.statement.orderedScan).toBe(false)
    const { sent, session } = fakeClient()
    await session.rows(plain.statement, plain.values)
    expect(sent).toEqual([plain.statement.text])
  })

  it('rejects with the statement error itself and sends nothing after it', async () => {
    const failure = new Error('canceling statement due to statement timeout')
    const { sent, session } = fakeClient(failure)
    await expect(session.rows(driven.statement, driven.values)).rejects.toBe(failure)
    expect(sent).toEqual(['SET LOCAL enable_bitmapscan = off', driven.statement.text])
  })
})
