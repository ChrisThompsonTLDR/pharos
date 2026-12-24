import { describe, expect, it } from 'vitest'
import {
  formatAge,
  formatBytes,
  formatDuration,
  formatOffset,
  formatTotal,
  formatWorkflowDuration,
} from './format'

describe('byte sizes', () => {
  it.each([
    [0, '0 bytes'],
    [1, '1 byte'],
    [8, '8 bytes'],
    [1_023, '1023 bytes'],
    [1_024, '1 KiB'],
    [300_000, '293 KiB'],
    [1_048_575, '1.0 MiB'],
    [1_048_576, '1.0 MiB'],
    [5_452_595, '5.2 MiB'],
  ])('writes %i as %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text)
  })
})

describe('durations', () => {
  it.each([
    [0, '0 ms'],
    [850, '850 ms'],
    [1_000, '1.0 s'],
    [12_340, '12.3 s'],
    [59_949, '59.9 s'],
    [60_000, '1m 0s'],
    [303_000, '5m 3s'],
    [3_600_000, '1h 0m'],
    [7_500_000, '2h 5m'],
    [90_000_000, '25h 0m'],
  ])('writes %i ms as %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text)
  })

  it('refuses a negative duration', () => {
    expect(() => formatDuration(-1)).toThrow(/negative/)
  })
})

describe('ages', () => {
  it.each([
    [0, 'just now'],
    [4_000, '4 s ago'],
    [125_000, '2 min ago'],
    [7_200_000, '2 h ago'],
    [172_800_000, '2 d ago'],
  ])('writes %i ms as %s', (ms, text) => {
    expect(formatAge(ms)).toBe(text)
  })

  it('treats a row created a moment after the server read its clock as just now', () => {
    expect(formatAge(-250)).toBe('just now')
  })
})

describe('totals', () => {
  it('writes an exact count with thousands separators', () => {
    expect(formatTotal({ count: 1234, capped: false })).toBe('1,234')
    expect(formatTotal({ count: 10_000, capped: false })).toBe('10,000')
  })

  it('writes a capped count with a plus', () => {
    expect(formatTotal({ count: 10_000, capped: true })).toBe('10,000+')
  })
})

describe('workflow durations', () => {
  const base = { createdAt: 1_000_000, startedAt: null, completedAt: null }

  it('measures a finished workflow from when it started, not from when it was queued', () => {
    expect(
      formatWorkflowDuration(
        { ...base, status: 'SUCCESS', startedAt: 1_060_000, completedAt: 1_062_500 },
        9_000_000,
      ),
    ).toBe('2.5 s')
  })

  it('measures a running workflow from when it started', () => {
    expect(
      formatWorkflowDuration({ ...base, status: 'PENDING', startedAt: 1_060_000 }, 1_063_000),
    ).toBe('3.0 s so far')
  })

  it.each(['ENQUEUED', 'DELAYED'])('does not run a clock for a %s workflow', (status) => {
    expect(formatWorkflowDuration({ ...base, status }, 9_000_000)).toBe('not started')
  })

  it('says nothing is recorded yet for a stopped workflow with no end time', () => {
    expect(formatWorkflowDuration({ ...base, status: 'CANCELLED' }, 9_000_000)).toBe('none yet')
  })
})

describe('step offsets', () => {
  it('formats an offset like a duration', () => {
    expect(formatOffset(0)).toBe('0 ms')
    expect(formatOffset(1_500)).toBe('1.5 s')
  })

  it('keeps the sign of an offset before the workflow was created', () => {
    expect(formatOffset(-250)).toBe('-250 ms')
  })
})
