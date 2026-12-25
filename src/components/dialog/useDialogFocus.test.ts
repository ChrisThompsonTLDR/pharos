import { describe, expect, it } from 'vitest'
import { trappedTarget } from './useDialogFocus'

const items = ['a', 'b', 'c']

describe('the dialog focus trap', () => {
  it('leaves a move inside the dialog to the browser', () => {
    expect(trappedTarget(items, 'a', 'dialog', false)).toBeNull()
    expect(trappedTarget(items, 'c', 'dialog', true)).toBeNull()
  })

  it('wraps Tab from the last control to the first', () => {
    expect(trappedTarget(items, 'c', 'dialog', false)).toBe('a')
  })

  it('wraps Shift+Tab from the first control to the last', () => {
    expect(trappedTarget(items, 'a', 'dialog', true)).toBe('c')
  })

  it('moves from the dialog itself into its first or last control', () => {
    expect(trappedTarget(items, 'dialog', 'dialog', false)).toBe('a')
    expect(trappedTarget(items, 'dialog', 'dialog', true)).toBe('c')
  })

  it('keeps focus on the dialog when it has no control', () => {
    expect(trappedTarget([], 'dialog', 'dialog', false)).toBe('dialog')
  })
})
