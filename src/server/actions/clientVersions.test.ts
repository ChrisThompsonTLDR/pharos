import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supportedSchemaVersions } from '../dbos/window'
import { actionsSupported, actionsUnsupportedMessage } from './availability'
import { cancelThroughClient } from './client'
import { clientSdkFor, clientWindows } from './clientVersions'

const created = vi.hoisted(() => [] as { sdk: string; options: Record<string, unknown> }[])

function fakeSdk(sdk: string) {
  return {
    DBOSClient: {
      create: async (options: Record<string, unknown>) => {
        created.push({ sdk, options })
        return { cancelWorkflow: async () => undefined, destroy: async () => undefined }
      },
    },
  }
}

vi.mock('@dbos-inc/dbos-sdk', () => fakeSdk('5.9.0'))
vi.mock('dbos-sdk-v5-6', () => fakeSdk('5.6.0'))
vi.mock('dbos-sdk-v5-7', () => fakeSdk('5.7.0'))

const cancelAt = (schemaVersion: number) =>
  cancelThroughClient(
    'postgres://u:p@db.example/app',
    { workflowId: 'wf', cancelChildren: false },
    { deadlineMs: 1_000, statementTimeoutMs: 1_000, schemaVersion },
  )

beforeEach(() => {
  created.length = 0
})

describe('the SDK client an action uses', () => {
  it.each([
    [126, '5.6.0'],
    [132, '5.6.0'],
    [133, '5.6.0'],
    [136, '5.7.0'],
    [139, '5.9.0'],
    [142, '5.9.0'],
  ])('at schema %i is %s, and no other client is created', async (version, sdk) => {
    await cancelAt(version)
    expect(created.map((client) => client.sdk)).toEqual([sdk])
  })

  it.each([124, 134, 135, 137, 138, 143, 0, Number.NaN, 136.5])(
    'is none at schema %s, so the call fails and says so',
    async (version) => {
      expect(clientSdkFor(version)).toBeNull()
      await expect(cancelAt(version)).rejects.toThrow(String(version))
      expect(created).toEqual([])
    },
  )

  it('sends no named prepared statement, which a transaction-mode pooler can lose', async () => {
    await cancelAt(142)
    expect(created[0]?.options).toMatchObject({ systemDatabasePreparedStatements: false })
  })

  it('has ordered windows that do not overlap and end at the newest supported schema', () => {
    for (const [i, window] of clientWindows.entries()) {
      expect(window.min).toBeLessThanOrEqual(window.max)
      expect(window.min).toBeGreaterThan(clientWindows[i - 1]?.max ?? 0)
    }
    expect(clientWindows.at(-1)?.max).toBe(supportedSchemaVersions.max)
  })

  it('names the exact releases package.json pins', () => {
    const { dependencies } = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', '..', 'package.json'), 'utf8'),
    )
    expect(clientWindows.map((window) => window.sdk)).toEqual([
      dependencies['dbos-sdk-v5-6'].replace('npm:@dbos-inc/dbos-sdk@', ''),
      dependencies['dbos-sdk-v5-7'].replace('npm:@dbos-inc/dbos-sdk@', ''),
      dependencies['@dbos-inc/dbos-sdk'],
    ])
  })
})

describe('a schema no released SDK writes correctly', () => {
  it.each([
    [134, 136],
    [135, 136],
    [137, 139],
    [138, 139],
  ])('refuses actions at %i and names the schema to finish the upgrade to', (version, next) => {
    expect(actionsSupported(version)).toBe(false)
    expect(actionsUnsupportedMessage(version)).toBe(
      `Actions are off at DBOS schema ${version}: it is a step inside a DBOS upgrade that did not finish, and no DBOS release writes it correctly. Start an application on a current DBOS release to bring the database to schema ${next} or newer, then try again. Reads still work.`,
    )
  })

  it('keeps the refusal of schema 125 as it was', () => {
    expect(actionsSupported(125)).toBe(false)
    expect(actionsUnsupportedMessage(125)).toBe(
      'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
    )
  })
})
