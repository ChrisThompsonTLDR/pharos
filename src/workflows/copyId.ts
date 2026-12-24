import { hasInvisible } from '../untrusted/escapeInvisible'

export type CopyResult = { kind: 'copied' } | { kind: 'warn' } | { kind: 'failed'; message: string }

export async function attemptCopy(
  id: string,
  confirmed: boolean,
  write: (text: string) => Promise<void>,
): Promise<CopyResult> {
  if (!confirmed && hasInvisible(id)) {
    return { kind: 'warn' }
  }
  try {
    await write(id)
    return { kind: 'copied' }
  } catch (error) {
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) }
  }
}
