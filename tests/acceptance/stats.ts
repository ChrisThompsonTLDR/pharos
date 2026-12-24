export function percentile(samples: readonly number[], fraction: number): number {
  if (samples.length === 0) {
    throw new RangeError('a percentile needs at least one sample')
  }
  if (!(fraction > 0 && fraction <= 1)) {
    throw new RangeError('the fraction must be above 0 and at most 1')
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.ceil(fraction * sorted.length)
  return sorted[rank - 1] as number
}

export type Summary = { count: number; p50: number; p95: number; max: number }

export function summarize(samples: readonly number[]): Summary {
  return {
    count: samples.length,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: Math.max(...samples),
  }
}

export function hasTwoOver(samples: readonly number[], limitMs: number): boolean {
  return samples.filter((sample) => sample >= limitMs).length >= 2
}
