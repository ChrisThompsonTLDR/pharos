import { describe, expect, it } from 'vitest'
import {
  type BulkItemResult,
  batchDeadlineMs,
  bulkThroughClientWith,
  maxBatchDeadlineMs,
  singleCallThroughClient,
} from './client'
import { ClientDeadlineError, isInDoubt } from './errors'

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('the deadline of one batch', () => {
  it('grows with the number of calls, up to a stated maximum', () => {
    expect(batchDeadlineMs(30_000, 1)).toBe(30_000)
    expect(batchDeadlineMs(1_000, 3)).toBe(3_000)
    expect(batchDeadlineMs(30_000, 100)).toBe(maxBatchDeadlineMs)
    expect(batchDeadlineMs(30_000, 0)).toBe(30_000)
  })
})

describe('a batch that passes its deadline while the client is slow to close', () => {
  it('stops calling the destroyed client and reports nothing after the deadline', async () => {
    let destroyed = false
    const called: string[] = []
    const fake = {
      cancelWorkflow: async (id: string) => {
        if (destroyed) {
          throw new Error('the pool was closed')
        }
        await pause(8)
        called.push(id)
      },
      destroy: async () => {
        await pause(200)
        destroyed = true
      },
    } as unknown as Awaited<ReturnType<Parameters<typeof bulkThroughClientWith>[0]>>
    const reported: [string, BulkItemResult][] = []
    const ids = Array.from({ length: 100 }, (_, i) => `wf-${i}`)
    const attempt = bulkThroughClientWith(
      async () => fake,
      {
        action: 'cancel',
        workflowIds: ids,
        verify: async (ids) => ids.map(() => null),
        shouldStop: () => false,
      },
      { deadlineMs: 60, statementTimeoutMs: 1_000 },
      (id, result) => {
        reported.push([id, result])
        return true
      },
    )
    await expect(attempt).rejects.toBeInstanceOf(ClientDeadlineError)
    const atRejection = { reports: reported.length, calls: called.length }
    await pause(400)
    expect(destroyed).toBe(true)
    expect(reported.length).toBe(atRejection.reports)
    expect(called.length).toBeLessThanOrEqual(atRejection.calls + 1)
    expect(reported.length).toBeLessThan(ids.length)
    expect(reported.every(([, result]) => result.kind === 'done')).toBe(true)
  })
})

describe('what a deadline says was in progress', () => {
  const never = () => new Promise<never>(() => undefined)
  const client = (cancel: () => Promise<unknown>) =>
    ({ cancelWorkflow: cancel, destroy: async () => undefined }) as unknown as Awaited<
      ReturnType<Parameters<typeof bulkThroughClientWith>[0]>
    >

  it('names the workflow whose call was running', async () => {
    const attempt = bulkThroughClientWith(
      async () => client(never),
      {
        action: 'cancel',
        workflowIds: ['wf-0', 'wf-1'],
        verify: async (ids) => ids.map(() => null),
        shouldStop: () => false,
      },
      { deadlineMs: 30, statementTimeoutMs: 1_000 },
      () => true,
    )
    await expect(attempt).rejects.toMatchObject({ inFlight: 'wf-0' })
  })

  it('names none when the deadline passes while the state is being read', async () => {
    const attempt = bulkThroughClientWith(
      async () => client(never),
      {
        action: 'cancel',
        workflowIds: ['wf-0'],
        verify: never,
        shouldStop: () => false,
      },
      { deadlineMs: 30, statementTimeoutMs: 1_000 },
      () => true,
    )
    await expect(attempt).rejects.toMatchObject({ inFlight: null })
  })

  it('stops at once when the run is stopped, before the next workflow', async () => {
    const changed: string[] = []
    let stop = false
    await bulkThroughClientWith(
      async () =>
        client(async () => {
          changed.push('x')
          stop = true
        }),
      {
        action: 'cancel',
        workflowIds: ['wf-0', 'wf-1', 'wf-2'],
        verify: async (ids) => ids.map(() => null),
        shouldStop: () => stop,
      },
      { deadlineMs: 1_000, statementTimeoutMs: 1_000 },
      () => true,
    )
    expect(changed).toEqual(['x'])
  })
})

describe('a single action that meets its deadline', () => {
  const settings = { deadlineMs: 40, statementTimeoutMs: 1_000 }
  const fake = (calls: string[]) =>
    ({
      cancelWorkflow: async (id: string) => {
        calls.push(id)
      },
      destroy: async () => undefined,
    }) as unknown as Awaited<ReturnType<Parameters<typeof bulkThroughClientWith>[0]>>

  it('never makes the call when the client arrives after the deadline', async () => {
    const calls: string[] = []
    const attempt = singleCallThroughClient(
      async () => {
        await pause(120)
        return fake(calls)
      },
      settings,
      (client) => client.cancelWorkflow('wf-late'),
    )
    const error = await attempt.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ClientDeadlineError)
    expect(isInDoubt(error)).toBe(false)
    expect((error as Error).message).toContain('nothing was applied')
    expect((error as Error).message).not.toContain('may or may not')
    await pause(250)
    expect(calls).toEqual([])
  })

  it('is in doubt when the deadline passes during the call', async () => {
    const error = await singleCallThroughClient(
      async () => fake([]),
      settings,
      () => new Promise<never>(() => undefined),
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ClientDeadlineError)
    expect(isInDoubt(error)).toBe(true)
    expect((error as Error).message).toContain('may or may not have been applied')
  })

  it('treats a throw that is not an error as in doubt', () => {
    expect(isInDoubt('boom')).toBe(true)
    expect(isInDoubt(new Error('refused'))).toBe(false)
  })
})
