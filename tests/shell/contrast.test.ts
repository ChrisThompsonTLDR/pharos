import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { checkContrast, contrastRatio } from '../../scripts/check-contrast.ts'

const tokens = readFileSync('src/styles/tokens.css', 'utf8')

describe('theme contrast', () => {
  it('computes the WCAG ratio', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2)
  })

  it('passes 4.5 to 1 for every text and icon color and 3 to 1 for input outlines in both themes', () => {
    const { failures, pairs } = checkContrast(tokens)
    expect(failures).toEqual([])
    expect(pairs).toBe(76)
  })

  it('fails when a pair drops below 4.5 to 1', () => {
    const weakened = tokens.replace('--muted: #5a6475;', '--muted: #9aa4b8;')
    const { failures } = checkContrast(weakened)
    expect(failures.some((f) => f.theme === 'light' && f.foreground === 'muted')).toBe(true)
  })

  it('fails when an input outline drops below 3 to 1 against the page', () => {
    const weakened = tokens.replace('--control: #7a8394;', '--control: #d5d9e0;')
    const { failures } = checkContrast(weakened)
    expect(failures.some((f) => f.theme === 'light' && f.foreground === 'control')).toBe(true)
  })

  it('fails when the focus ring drops below 3 to 1 against the page', () => {
    const weakened = tokens.replace('--focus: #8aa2ff;', '--focus: #2d3342;')
    const { failures } = checkContrast(weakened)
    expect(failures.some((f) => f.theme === 'dark' && f.foreground === 'focus')).toBe(true)
  })

  it('draws one designed focus ring and renders disabled controls without opacity', () => {
    expect(tokens).toMatch(/:focus-visible\s*\{\s*outline:\s*2px solid var\(--focus\);/)
    expect(tokens).toMatch(/button:disabled\s*\{[^}]*opacity:\s*1;[^}]*border-style:\s*dashed;/)
    expect(tokens).toMatch(/border-color:\s*var\(--control\)/)
  })

  it('keeps mono identifiers in tables and marked number-unit pairs on one line', () => {
    expect(tokens).toMatch(/table \.font-mono,[^{]*\.nowrap-token\s*\{\s*white-space:\s*nowrap;/)
  })

  it('fails when the dark theme weakens a status color', () => {
    const weakened = tokens.replace('--danger: #ff8a80;', '--danger: #5a2a28;')
    const { failures } = checkContrast(weakened)
    expect(failures.some((f) => f.theme === 'dark' && f.foreground === 'danger')).toBe(true)
  })

  it('refuses a stylesheet without a dark theme', () => {
    expect(() => checkContrast(':root { --bg: #ffffff; }')).toThrow(/dark theme/)
  })
})
