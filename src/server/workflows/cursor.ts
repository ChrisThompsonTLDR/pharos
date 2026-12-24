export type Cursor = { createdAt: number; workflowId: string }

export class InvalidCursorError extends Error {
  constructor() {
    super('after must be a creation time in milliseconds, a colon and a workflow id')
    this.name = 'InvalidCursorError'
  }
}

export function formatCursor(cursor: Cursor): string {
  return `${cursor.createdAt}:${cursor.workflowId}`
}

export function parseCursor(value: string): Cursor {
  const match = /^(0|[1-9][0-9]*):(.+)$/s.exec(value)
  if (
    match === null ||
    !Number.isSafeInteger(Number(match[1])) ||
    (match[2] as string).includes('\u0000')
  ) {
    throw new InvalidCursorError()
  }
  return { createdAt: Number(match[1]), workflowId: match[2] as string }
}
