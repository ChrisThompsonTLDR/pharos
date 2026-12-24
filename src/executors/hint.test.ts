import { describe, expect, it } from 'vitest'
import type { ExecutorsView } from '../server/dbos/read'
import { executorHintFor, hintMessage, windowWords } from './hint'

const shop = (applicationVersion: string | null) => ({
  applicationName: 'shop',
  applicationVersion,
})

const view = (overrides: Partial<ExecutorsView> = {}): ExecutorsView => ({
  asOfMs: 10_000_000,
  windowMs: 3_600_000,
  scanCap: 10_000,
  truncated: false,
  executors: [
    {
      executorId: 'exec-a',
      applicationName: 'shop',
      applicationVersion: 'v2',
      lastActivityMs: 9_900_000,
      activeWorkflows: 1,
    },
    {
      executorId: 'exec-b',
      applicationName: 'shop',
      applicationVersion: null,
      lastActivityMs: 9_800_000,
      activeWorkflows: 0,
    },
  ],
  ...overrides,
})

describe('the executor hint for a workflow version', () => {
  it('is "seen" when an executor of that version was seen in the window', () => {
    expect(executorHintFor(view(), shop('v2'))).toEqual({ kind: 'seen' })
  })

  it('is "none_seen" when no executor of that version was seen', () => {
    expect(executorHintFor(view(), shop('v1'))).toEqual({
      kind: 'none_seen',
      applicationName: 'shop',
      version: 'v1',
      windowMs: 3_600_000,
    })
  })

  it('is "none_seen" for every version when no executor was seen at all', () => {
    expect(executorHintFor(view({ executors: [] }), shop('v2'))).toEqual({
      kind: 'none_seen',
      applicationName: 'shop',
      version: 'v2',
      windowMs: 3_600_000,
    })
  })

  it('does not treat an executor with no recorded version as one of the workflow version', () => {
    expect(executorHintFor(view(), shop('exec-b')).kind).toBe('none_seen')
  })

  it('is "unverified" when the scan was cut short and the version is not in what was scanned', () => {
    expect(executorHintFor(view({ truncated: true }), shop('v1'))).toEqual({
      kind: 'unverified',
      applicationName: 'shop',
      version: 'v1',
      windowMs: 3_600_000,
    })
    expect(executorHintFor(view({ truncated: true }), shop('v2'))).toEqual({ kind: 'seen' })
  })

  it('has no hint for a workflow that records no version', () => {
    expect(executorHintFor(view(), shop(null))).toEqual({ kind: 'no_version' })
  })
})

describe('the hint across applications', () => {
  it('does not count an executor of another application that runs the same version', () => {
    expect(
      executorHintFor(view(), { applicationName: 'billing', applicationVersion: 'v2' }),
    ).toEqual({ kind: 'none_seen', applicationName: 'billing', version: 'v2', windowMs: 3_600_000 })
  })

  it('names the application in the text', () => {
    const text = hintMessage({
      kind: 'none_seen',
      applicationName: 'billing',
      version: 'v2',
      windowMs: 3_600_000,
    })
    expect(text).toContain('application billing version v2')
  })
})

describe('the window wording', () => {
  it('says hours or minutes from the window the server used', () => {
    expect(windowWords(3_600_000)).toBe('last hour')
    expect(windowWords(7_200_000)).toBe('last 2 hours')
    expect(windowWords(900_000)).toBe('last 15 minutes')
  })
})

describe('the hint wording', () => {
  it('says that no executor of the version has been seen, and that this is inferred', () => {
    const text = hintMessage({
      kind: 'none_seen',
      applicationName: 'shop',
      version: 'v1',
      windowMs: 3_600_000,
    })
    expect(text).toContain('v1')
    expect(text).toContain('No executor')
    expect(text).toContain('last hour')
    expect(text).toContain('inferred')
  })

  it('says the check is incomplete when the scan was cut short', () => {
    expect(
      hintMessage({
        kind: 'unverified',
        applicationName: 'shop',
        version: 'v1',
        windowMs: 3_600_000,
      }),
    ).toContain('newest')
  })

  it('has no text when an executor was seen or the version is unknown', () => {
    expect(hintMessage({ kind: 'seen' })).toBeNull()
    expect(hintMessage({ kind: 'no_version' })).toBeNull()
  })
})
