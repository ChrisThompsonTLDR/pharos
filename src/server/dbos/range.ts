export const rangePresets = ['1h', '24h', '7d'] as const
export type RangePreset = (typeof rangePresets)[number]

export const defaultRangePreset: RangePreset = '24h'

const presetMs: Record<RangePreset, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
}

export type TimeRange = { fromMs: number; toMs: number }

export type RangeRequest =
  | { kind: 'preset'; preset: RangePreset }
  | { kind: 'custom'; fromMs: number; toMs: number }

export const allTime = { allTime: true } as const

export type ListRange = TimeRange | typeof allTime

export class InvalidRangeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidRangeError'
  }
}

export function resolveRange(request: RangeRequest, nowMs: number): TimeRange {
  if (request.kind === 'custom') {
    return { fromMs: request.fromMs, toMs: request.toMs }
  }
  return { fromMs: nowMs + 1 - presetMs[request.preset], toMs: nowMs + 1 }
}

function wholeMilliseconds(value: string, name: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidRangeError(`${name} must be a whole number of milliseconds since 1970`)
  }
  return Number(value)
}

export function parseRange(input: {
  range?: string | undefined
  from?: string | undefined
  to?: string | undefined
}): RangeRequest {
  const range = input.range ?? defaultRangePreset
  if (range === 'custom') {
    if (input.from === undefined || input.to === undefined) {
      throw new InvalidRangeError('a custom range needs both from and to')
    }
    const fromMs = wholeMilliseconds(input.from, 'the start')
    const toMs = wholeMilliseconds(input.to, 'the end')
    if (fromMs >= toMs) {
      throw new InvalidRangeError('the start of a custom range must be before its end')
    }
    return { kind: 'custom', fromMs, toMs }
  }
  const preset = rangePresets.find((candidate) => candidate === range)
  if (preset === undefined) {
    throw new InvalidRangeError(`range must be one of ${[...rangePresets, 'custom'].join(', ')}`)
  }
  if (input.from !== undefined || input.to !== undefined) {
    throw new InvalidRangeError('from and to are only with a custom range')
  }
  return { kind: 'preset', preset }
}
