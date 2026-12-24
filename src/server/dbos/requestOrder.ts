// The statement has no ORDER BY, so the database returns rows in whatever order its plan visits them; a bulk run must write its audit entries in the order the workflows were requested.
export function inRequestOrder<T extends { id: string }>(
  targets: readonly T[],
  workflowIds: readonly string[],
): T[] {
  const position = new Map<string, number>()
  for (const [index, id] of workflowIds.entries()) {
    if (!position.has(id)) {
      position.set(id, index)
    }
  }
  return [...targets].sort(
    (a, b) =>
      (position.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (position.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  )
}
