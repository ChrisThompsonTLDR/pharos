export type PostItem = {
  table: string
  kind: 'constraint' | 'index' | 'trigger' | 'fk' | 'other'
  sql: string
  label: string
}

const tableWeights: Record<string, number> = {
  operation_outputs: 5,
  workflow_input: 4,
  workflow_output: 4,
  workflow_status: 3,
  notifications: 2,
}

export function weightOf(table: string): number {
  return tableWeights[table] ?? 1
}

export type BuildSettings = { memory: string; workers: number }

export function buildSettingsFor(table: string): BuildSettings {
  if (table === 'operation_outputs') {
    return { memory: '1024MB', workers: 3 }
  }
  if (table === 'workflow_input' || table === 'workflow_output' || table === 'workflow_status') {
    return { memory: '768MB', workers: 2 }
  }
  return { memory: '512MB', workers: 1 }
}

export function classifyPostData(post: string): PostItem[] {
  const items: PostItem[] = []
  for (const raw of post.replace(/^--.*$/gm, '').split(/;\s*\n/)) {
    const statement = raw.trim()
    if (
      statement === '' ||
      statement.startsWith('SET ') ||
      statement.startsWith('SELECT pg_catalog.set_config')
    ) {
      continue
    }
    const table = /dbos\.(\w+)/.exec(statement)?.[1] ?? 'schema'
    const label = statement.replace(/\s+/g, ' ').slice(0, 90)
    if (statement.includes('FOREIGN KEY')) {
      items.push({ table, kind: 'fk', sql: `${statement} NOT VALID`, label })
    } else if (
      /^ALTER TABLE/.test(statement) &&
      /ADD CONSTRAINT \w+ (PRIMARY KEY|UNIQUE)/.test(statement)
    ) {
      items.push({ table, kind: 'constraint', sql: statement, label })
    } else if (/^CREATE (UNIQUE )?INDEX/.test(statement)) {
      items.push({ table, kind: 'index', sql: statement, label })
    } else if (/^CREATE (CONSTRAINT )?TRIGGER/.test(statement)) {
      items.push({ table, kind: 'trigger', sql: statement, label })
    } else {
      items.push({ table, kind: 'other', sql: statement, label })
    }
  }
  if (items.length === 0) {
    throw new Error('the post-data section of the SDK schema held no statement')
  }
  return items
}

export function firstWave(items: readonly PostItem[]): {
  ready: PostItem[]
  after: Map<string, PostItem[]>
  last: PostItem[]
} {
  const ready: PostItem[] = []
  const after = new Map<string, PostItem[]>()
  const constraintTables = new Set(
    items.filter((item) => item.kind === 'constraint').map((item) => item.table),
  )
  for (const item of items) {
    if (item.kind === 'fk' || item.kind === 'other') {
      continue
    }
    if (item.kind === 'constraint' || !constraintTables.has(item.table)) {
      if (item.kind === 'constraint') {
        const waiting = after.get(item.table) ?? []
        after.set(item.table, waiting)
      }
      ready.push(item)
    } else {
      const waiting = after.get(item.table) ?? []
      waiting.push(item)
      after.set(item.table, waiting)
    }
  }
  return {
    ready,
    after,
    last: [
      ...items.filter((item) => item.kind === 'fk'),
      ...items.filter((item) => item.kind === 'other'),
    ],
  }
}

export async function runPool<T>(
  initial: readonly T[],
  concurrency: number,
  priority: (item: T) => number,
  work: (item: T) => Promise<readonly T[]>,
): Promise<void> {
  const ready = [...initial]
  await new Promise<void>((resolve, reject) => {
    let active = 0
    let failed = false
    const pump = () => {
      while (!failed && active < concurrency && ready.length > 0) {
        ready.sort((a, b) => priority(b) - priority(a))
        const item = ready.shift() as T
        active += 1
        work(item).then(
          (unlocked) => {
            active -= 1
            ready.push(...unlocked)
            pump()
          },
          (error: unknown) => {
            failed = true
            reject(error)
          },
        )
      }
      if (!failed && active === 0 && ready.length === 0) {
        resolve()
      }
    }
    pump()
  })
}
