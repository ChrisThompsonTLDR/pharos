import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { firstActionSchema } from '../src/server/actions/availability'
import { dialogs, firstActionSchema as specActionSchema } from '../tests/e2e/dialogs'

const root = join(import.meta.dirname, '..')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.tsx') ? [path] : []
  })
}

const scheduleFrame = 'src/components/schedules/ScheduleDialog.tsx'

function filesWith(pattern: RegExp): string[] {
  return sourceFiles(join(root, 'src'))
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(root.length + 1))
    .sort()
}

const withRole = filesWith(/role=\{?["'](alert)?dialog["']|<dialog\b/)

describe('the dialogs of the keyboard spec', () => {
  it('has an entry for every file that renders a dialog', () => {
    const opened = [
      ...withRole.filter((file) => file !== scheduleFrame),
      ...filesWith(/<ScheduleDialog\b/),
    ]
    expect(dialogs.map((dialog) => dialog.file).sort()).toEqual(opened.sort())
  })

  it('names every dialog once', () => {
    const names = dialogs.map((dialog) => dialog.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('has every dialog file use the shared keyboard behavior', () => {
    expect(withRole).toContain(scheduleFrame)
    for (const file of withRole) {
      expect(readFileSync(join(root, file), 'utf8'), file).toContain('useDialogFocus(')
    }
  })

  it('skips the action dialogs below the schema version the app needs', () => {
    expect(specActionSchema).toBe(firstActionSchema)
  })
})
