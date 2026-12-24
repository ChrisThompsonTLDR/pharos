export type ContextFormat = 'pickle' | 'superjson' | 'json' | 'unrecognized' | 'empty'

export type ContextSummary = { format: ContextFormat; bytes: number }

export type ContextProbe = { head: string; marker: boolean; bytes: number }

const jsonStart = /^(?:[{["]|-?[0-9]|tr|fa|nu)/

export function classifyContext({ head, marker, bytes }: ContextProbe): ContextSummary {
  if (bytes === 0) {
    return { format: 'empty', bytes }
  }
  if (head.startsWith('gA')) {
    return { format: 'pickle', bytes }
  }
  if (head.startsWith('{"json":') && marker) {
    return { format: 'superjson', bytes }
  }
  return { format: jsonStart.test(head) ? 'json' : 'unrecognized', bytes }
}
