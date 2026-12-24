import { describe, expect, it } from 'vitest'
import { barForStatus, barHeight, barShare } from './format'

describe('overview chart helpers', () => {
  it('gives every failure status the failed pattern and says when a status has none', () => {
    expect(barForStatus('SUCCESS')).toBe('completed')
    expect(barForStatus('ERROR')).toBe('failed')
    expect(barForStatus('MAX_RECOVERY_ATTEMPTS_EXCEEDED')).toBe('failed')
    expect(barForStatus('PENDING')).toBe('running')
    expect(barForStatus('ENQUEUED')).toBe('waiting')
    expect(barForStatus('CANCELLED')).toBe('cancelled')
    expect(barForStatus('SOMETHING_NEW')).toBeNull()
    expect(barForStatus('toString')).toBeNull()
  })

  it('scales bar heights, keeping any non-zero value visible and zero empty', () => {
    expect(barHeight(0, 10, 40)).toBe(0)
    expect(barHeight(10, 10, 40)).toBe(40)
    expect(barHeight(5, 10, 40)).toBe(20)
    expect(barHeight(1, 1000, 40)).toBe(1)
    expect(barHeight(0, 0, 40)).toBe(0)
    expect(() => barHeight(-1, 10, 40)).toThrow(RangeError)
  })

  it('scales shares of the longest bar', () => {
    expect(barShare(50, 100)).toBe(50)
    expect(barShare(1, 1000)).toBe(2)
    expect(barShare(0, 0)).toBe(0)
    expect(() => barShare(-1, 10)).toThrow(RangeError)
  })
})
