import { useSyncExternalStore } from 'react'

export type DeletionNotice = { id: string; tone: 'done' | 'warning'; message: string }

let current: DeletionNotice | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) {
    listener()
  }
}

export function announceDeletion(notice: DeletionNotice): void {
  current = notice
  emit()
}

export function clearDeletionNotice(): void {
  current = null
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function snapshot(): DeletionNotice | null {
  return current
}

export function useDeletionNotice(id: string): DeletionNotice | null {
  const notice = useSyncExternalStore(subscribe, snapshot, snapshot)
  return notice !== null && notice.id === id ? notice : null
}
