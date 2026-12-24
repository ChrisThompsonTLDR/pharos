import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseAst } from 'vite'
import { describe, expect, it } from 'vitest'
import { endRelease, hasMountedTables, releaseMountedTables } from './releaseOnLeave'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

function calledNames(file: string): Set<string> {
  const program = parseAst(readFileSync(file, 'utf8'), {
    lang: file.endsWith('.tsx') ? 'tsx' : 'ts',
  })
  const names = new Set<string>()
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (typeof node !== 'object' || node === null) return
    const record = node as Record<string, unknown>
    const callee = record.callee as { type?: string; name?: string } | undefined
    if (record.type === 'CallExpression' && callee?.type === 'Identifier' && callee.name) {
      names.add(callee.name)
    }
    for (const value of Object.values(record)) visit(value)
  }
  visit(program)
  return names
}

const srcRoot = join(import.meta.dirname, '..')
const hookFiles = new Set([
  join(srcRoot, 'workflows', 'useProgressiveCount.ts'),
  join(srcRoot, 'workflows', 'releaseOnLeave.ts'),
])
const relative = (file: string) => file.slice(srcRoot.length + 1)

describe('tables that mount rows in chunks', () => {
  const files = sourceFiles(srcRoot)
  const calls = new Map(files.map((file) => [file, calledNames(file)]))
  const callers = (name: string) =>
    files
      .filter((file) => !hookFiles.has(file) && calls.get(file)?.has(name))
      .map(relative)
      .sort()

  it('reach the chunked mount only through the hook that releases rows before a route unmount', () => {
    expect(callers('useProgressiveCount')).toEqual([])
  })

  it('has the known tables on the releasing hook', () => {
    expect(callers('useReleaseOnLeave')).toEqual(
      expect.arrayContaining([
        'components/audit/AuditTable.tsx',
        'components/queues/QueueTable.tsx',
        'components/schedules/ScheduleTable.tsx',
        'components/workflows/CommunicationPanel.tsx',
        'components/workflows/RelatedPanel.tsx',
        'components/workflows/StepsPanel.tsx',
        'routes/workflows.tsx',
      ]),
    )
  })

  it('has the section tabs release mounted tables and end the release', () => {
    const tabs = calls.get(join(srcRoot, 'components', 'shell', 'TopTabs.tsx'))
    expect(tabs?.has('releaseMountedTables')).toBe(true)
    expect(tabs?.has('endRelease')).toBe(true)
  })
})

describe('releaseMountedTables', () => {
  it('resolves at once when no table is mounted', async () => {
    expect(hasMountedTables()).toBe(false)
    await releaseMountedTables()
    endRelease()
    expect(hasMountedTables()).toBe(false)
  })
})
