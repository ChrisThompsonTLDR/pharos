export const minBarWidthPx = 12

export type Lane = { start: number; size: number }

const wholeTrack: Lane = { start: 0, size: 1 }

export function placement(
  offsetMs: number,
  durationMs: number,
  spanMs: number,
  lane: Lane = wholeTrack,
) {
  const fraction = Math.min(Math.max(offsetMs, 0) / spanMs, 1)
  const left = (lane.start + fraction * lane.size) * 100
  const width = Math.min(durationMs / spanMs, 1 - fraction) * lane.size * 100
  return {
    left: `min(${left}%, calc(100% - ${minBarWidthPx}px))`,
    width: `${width}%`,
    minWidth: `${minBarWidthPx}px`,
  }
}
