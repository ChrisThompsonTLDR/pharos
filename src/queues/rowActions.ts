import {
  maxQueueNameLength,
  maxStoredQueueNameLength,
  reservedQueuePrefix,
} from '../server/actions/queueParameters'
import { hasControlCharacter } from '../server/controlCharacters'

export function enqueueBlock(name: string): string | null {
  if (name.startsWith(reservedQueuePrefix)) {
    return 'Enqueue is not offered onto the internal queues of DBOS.'
  }
  if (name.trim() === '' || name.length > maxQueueNameLength || hasControlCharacter(name)) {
    return `Enqueue is not available: the name is longer than ${maxQueueNameLength} characters, only spaces, or has control characters.`
  }
  return null
}

export function deleteBlock(queue: {
  name: string
  registered: boolean
  unverified: boolean
}): string | null {
  if (queue.name.length > maxStoredQueueNameLength || hasControlCharacter(queue.name)) {
    return `Delete is not available: the name is longer than ${maxStoredQueueNameLength} characters or has control characters.`
  }
  if (!queue.registered && !queue.unverified) {
    return 'Nothing to delete: no queue row exists.'
  }
  return null
}
