import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const MIN_RATIO = 4.5
export const FOREGROUNDS = [
  'text',
  'muted',
  'accent',
  'ok',
  'danger',
  'warn',
  'info',
  'idle',
] as const
export const BACKGROUNDS = ['bg', 'surface', 'surface-2', 'accent-soft'] as const
export const CONTROL_RATIO = 3
export const CONTROL_OUTLINES = ['control', 'focus'] as const
export const CONTROL_BACKGROUNDS = ['bg', 'surface', 'surface-2'] as const

export type Theme = 'light' | 'dark'
export type Failure = {
  theme: Theme
  foreground: string
  background: string
  ratio: number
  needed: number
}

function declarations(block: string): Record<string, string> {
  const tokens: Record<string, string> = {}
  for (const match of block.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens[match[1] as string] = match[2] as string
  }
  return tokens
}

export function readThemes(css: string): Record<Theme, Record<string, string>> {
  const dark = css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)
  if (!dark)
    throw new Error('tokens.css has no dark theme block (@media (prefers-color-scheme: dark))')
  const light = css.match(/:root\s*\{([^}]*)\}/)
  if (!light) throw new Error('tokens.css has no :root block')
  return {
    light: declarations(light[1] as string),
    dark: { ...declarations(light[1] as string), ...declarations(dark[1] as string) },
  }
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return (
    0.2126 * (channels[0] as number) +
    0.7152 * (channels[1] as number) +
    0.0722 * (channels[2] as number)
  )
}

export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

export function checkContrast(css: string): { failures: Failure[]; pairs: number } {
  const themes = readThemes(css)
  const failures: Failure[] = []
  let pairs = 0
  for (const theme of ['light', 'dark'] as const) {
    const tokens = themes[theme]
    for (const foreground of FOREGROUNDS) {
      for (const background of BACKGROUNDS) {
        const fg = tokens[foreground]
        const bg = tokens[background]
        if (!fg) throw new Error(`${theme} theme is missing --${foreground}`)
        if (!bg) throw new Error(`${theme} theme is missing --${background}`)
        pairs += 1
        const ratio = contrastRatio(fg, bg)
        if (ratio < MIN_RATIO) {
          failures.push({ theme, foreground, background, ratio, needed: MIN_RATIO })
        }
      }
    }
    for (const outline of CONTROL_OUTLINES) {
      for (const background of CONTROL_BACKGROUNDS) {
        const fg = tokens[outline]
        const bg = tokens[background]
        if (!fg) throw new Error(`${theme} theme is missing --${outline}`)
        if (!bg) throw new Error(`${theme} theme is missing --${background}`)
        pairs += 1
        const ratio = contrastRatio(fg, bg)
        if (ratio < CONTROL_RATIO) {
          failures.push({ theme, foreground: outline, background, ratio, needed: CONTROL_RATIO })
        }
      }
    }
  }
  return { failures, pairs }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? 'src/styles/tokens.css'
  const { failures, pairs } = checkContrast(readFileSync(file, 'utf8'))
  for (const f of failures) {
    console.error(
      `FAIL ${f.theme}: --${f.foreground} on --${f.background} is ${f.ratio.toFixed(2)}:1 (needs ${f.needed}:1)`,
    )
  }
  if (failures.length > 0) process.exit(1)
  console.log(
    `contrast ok: ${pairs} pairs, text at ${MIN_RATIO}:1 and control outlines at ${CONTROL_RATIO}:1 or better in both themes`,
  )
}
