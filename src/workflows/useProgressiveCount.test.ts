import { describe, expect, it, vi } from 'vitest'
import {
  nextCount,
  oneChunkPerFrame,
  releasedCount,
  rowChunk,
  visibleCount,
} from './useProgressiveCount'

function commits(start: number, total: number): number[] {
  const sizes: number[] = []
  let shown = start
  while (shown < total) {
    const next = nextCount(shown, total)
    sizes.push(next - shown)
    shown = next
  }
  return sizes
}

describe('nextCount', () => {
  it('adds one chunk at a time', () => {
    expect(nextCount(rowChunk, 400)).toBe(2 * rowChunk)
  })

  it('stops at the total', () => {
    expect(nextCount(rowChunk * 7 + 1, rowChunk * 8)).toBe(rowChunk * 8)
    expect(nextCount(400, 400)).toBe(400)
  })

  it('reaches every total in whole steps', () => {
    for (const total of [0, 1, 49, 50, 51, 600]) {
      let shown = Math.min(rowChunk, total)
      let steps = 0
      while (shown < total) {
        shown = nextCount(shown, total)
        steps += 1
      }
      expect(shown).toBe(total)
      expect(steps).toBeLessThanOrEqual(Math.ceil(total / rowChunk))
    }
  })

  it('grows a mounted list by a loaded page of 200 rows in bounded commits', () => {
    expect(commits(400, 600)).toEqual([50, 50, 50, 50])
  })

  it('never adds more than one chunk in a commit, from any start to any total', () => {
    for (const start of [0, 1, 50, 199, 400]) {
      for (const total of [start, start + 1, start + 200, start + 5000]) {
        const sizes = commits(start, total)
        expect(sizes.every((size) => size > 0 && size <= rowChunk)).toBe(true)
        expect(start + sizes.reduce((sum, size) => sum + size, 0)).toBe(total)
      }
    }
  })
})

describe('visibleCount', () => {
  it('keeps the mounted count when the total grows, so growth is chunked', () => {
    expect(visibleCount(400, 600)).toBe(400)
  })

  it('follows the total down', () => {
    expect(visibleCount(400, 100)).toBe(100)
  })
})

describe('releasedCount', () => {
  it('takes a mounted list down one chunk per commit to zero', () => {
    const sizes: number[] = []
    let shown = 400
    while (shown > 0) {
      const next = releasedCount(shown, 400)
      sizes.push(shown - next)
      shown = next
    }
    expect(sizes).toEqual(Array(8).fill(rowChunk))
  })

  it('counts from the total when the list shrank under the mounted count', () => {
    expect(releasedCount(400, 120)).toBe(120 - rowChunk)
    expect(releasedCount(30, 30)).toBe(0)
  })
})

describe('oneChunkPerFrame', () => {
  it('runs a release in an animation frame, never in a timeout, and cancels the frame', () => {
    const callbacks: (() => void)[] = []
    const request = vi.fn((callback: () => void) => callbacks.push(callback))
    const cancel = vi.fn()
    vi.stubGlobal('requestAnimationFrame', request)
    vi.stubGlobal('cancelAnimationFrame', cancel)
    const released = vi.fn()
    const stop = oneChunkPerFrame(released)
    expect(released).not.toHaveBeenCalled()
    callbacks[0]?.()
    expect(released).toHaveBeenCalledTimes(1)
    stop()
    expect(cancel).toHaveBeenCalledWith(1)
    vi.unstubAllGlobals()
  })
})
