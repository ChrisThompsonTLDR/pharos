export const jsonSerializations: readonly string[] = ['js_superjson', 'portable_json']

export type PayloadPart =
  | { kind: 'absent' }
  | { kind: 'json'; serialization: string; bytes: number; text: string }
  | { kind: 'large'; serialization: string; bytes: number }
  | { kind: 'pickled'; bytes: number }
  | { kind: 'unknown'; format: string | null; bytes: number }

export type StoredPayload = {
  serialization: string | null
  bytes: number | null
  text: string | null
}

export function describePayload(stored: StoredPayload): PayloadPart {
  const { serialization, bytes, text } = stored
  if (bytes === null) {
    if (text !== null) {
      throw new Error('a stored payload came with text but without its size')
    }
    return { kind: 'absent' }
  }
  if (serialization === 'py_pickle') {
    return { kind: 'pickled', bytes }
  }
  if (serialization === null || !jsonSerializations.includes(serialization)) {
    return { kind: 'unknown', format: serialization, bytes }
  }
  return text === null
    ? { kind: 'large', serialization, bytes }
    : { kind: 'json', serialization, bytes, text }
}
