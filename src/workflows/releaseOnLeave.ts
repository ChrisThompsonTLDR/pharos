import { useEffect, useId, useSyncExternalStore } from 'react'
import { rowChunk, useProgressiveCount } from './useProgressiveCount'

const mountedById = new Map<string, number>()
const listeners = new Set<() => void>()
const waiters = new Set<() => void>()
let releasing: ReadonlySet<string> = new Set()

function emit() {
  for (const listener of listeners) listener()
}

function settle() {
  for (const id of releasing) {
    if ((mountedById.get(id) ?? 0) > 0) return
  }
  const done = [...waiters]
  waiters.clear()
  for (const resolve of done) resolve()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function hasMountedTables(): boolean {
  for (const count of mountedById.values()) {
    if (count > 0) return true
  }
  return false
}

// Counts every mounted table down a chunk per task before the section tabs navigate.
export function releaseMountedTables(): Promise<void> {
  const ids = new Set<string>()
  for (const [id, count] of mountedById) {
    if (count > 0) ids.add(id)
  }
  if (ids.size === 0) return Promise.resolve()
  releasing = ids
  emit()
  return new Promise((resolve) => waiters.add(resolve))
}

export function endRelease() {
  releasing = new Set()
  emit()
}

export function useReleaseOnLeave(total: number, hidden = false): number {
  const id = useId()
  const released = useSyncExternalStore(
    subscribe,
    () => releasing.has(id),
    () => false,
  )
  const mounted = useProgressiveCount(total, rowChunk, released || hidden)
  useEffect(() => {
    mountedById.set(id, mounted)
    settle()
  }, [id, mounted])
  useEffect(
    () => () => {
      mountedById.delete(id)
      settle()
    },
    [id],
  )
  return mounted
}
