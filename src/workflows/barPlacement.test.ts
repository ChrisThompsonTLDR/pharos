import { describe, expect, it } from 'vitest'
import { minBarWidthPx, placement } from './barPlacement'

describe('the placement of a step on the timeline', () => {
  it('keeps a very short step visible without drawing it past the start of the next one', () => {
    expect(minBarWidthPx).toBeGreaterThanOrEqual(12)
    const short = placement(1_000, 1, 1_000_000)
    expect(short.minWidth).toBe(`${minBarWidthPx}px`)
  })

  it('keeps a step that starts at the end inside the track', () => {
    expect(placement(1_000_000, 5, 1_000_000).left).toBe(
      `min(100%, calc(100% - ${minBarWidthPx}px))`,
    )
  })

  it('scales a long step by its share of the span', () => {
    expect(placement(250, 500, 1_000)).toMatchObject({ width: '50%' })
  })

  it('places a bar inside its lane of a broken axis', () => {
    expect(placement(250, 500, 1_000, { start: 0.2, size: 0.8 })).toMatchObject({
      left: `min(${0.2 * 100 + 0.25 * 0.8 * 100}%, calc(100% - ${minBarWidthPx}px))`,
      width: `${0.5 * 0.8 * 100}%`,
    })
  })
})
