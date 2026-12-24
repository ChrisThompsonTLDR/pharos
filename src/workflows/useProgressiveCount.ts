import { useEffect, useState } from 'react'

export const rowChunk = 50

export function nextCount(shown: number, total: number, chunk: number = rowChunk): number {
  return Math.min(shown + chunk, total)
}

export function releasedCount(shown: number, total: number, chunk: number = rowChunk): number {
  return Math.max(Math.min(shown, total) - chunk, 0)
}

export function visibleCount(shown: number, total: number): number {
  return Math.min(shown, total)
}

// A chunk released from a timeout runs back to back with the next one, so a whole list comes down before the browser renders a frame: 1,000 workflow cards took one 400 ms frame. One chunk per animation frame lets the browser lay out and paint between them.
export function oneChunkPerFrame(release: () => void): () => void {
  const frame = requestAnimationFrame(release)
  return () => cancelAnimationFrame(frame)
}

// Mounting hundreds of rows in one commit is one long task, so a list is mounted a chunk per task and the browser can paint and take input between chunks. The count only ever moves by one chunk, whether the list is first mounted, a loaded page adds rows to it, or `release` is set and the list is taken down: unmounting hundreds of rows in the commit that mounts something else is a long task too.
export function useProgressiveCount(total: number, chunk: number, release: boolean): number {
  const [shown, setShown] = useState(() => (release ? 0 : Math.min(chunk, total)))
  const target = visibleCount(shown, total)
  useEffect(() => {
    if (release) {
      if (shown === 0) {
        return
      }
      return oneChunkPerFrame(() => setShown(releasedCount(shown, total, chunk)))
    }
    if (shown > total) {
      setShown(total)
      return
    }
    if (target >= total) {
      return
    }
    const timer = setTimeout(() => setShown(nextCount(target, total, chunk)), 0)
    return () => clearTimeout(timer)
  }, [shown, target, total, chunk, release])
  return target
}
