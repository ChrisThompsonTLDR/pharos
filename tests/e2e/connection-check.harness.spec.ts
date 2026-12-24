import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { loadResearchGrants, readTablesFor } from './research/grants.ts'
import {
  api,
  fingerprint,
  loadStack,
  type Signed,
  signInApi,
  urlWithDatabase,
  withClient,
} from './support.ts'

const stack = loadStack()
const schemaWindow = stack.supportedSchemaVersions
const authFixture = stack.fixtures.find((f) => f.id === stack.authFixtureId)
if (authFixture === undefined) throw new Error('the stack has no auth fixture')

const uiBase = authFixture.uiUrl.replace(/\.localhost(?=:)/, '')
const tag = randomBytes(4).toString('hex')

const research = loadResearchGrants()
const writeGrants = research.write
const readTablesAt = (version: number) => readTablesFor(research, version)

type Role = { name: string; url: string }
const createdRoles: { name: string; database: string }[] = []
const createdDatabases: string[] = []
const savedConnections: string[] = []
let admin: Signed
let counter = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

async function makeRole(
  fixture: FixtureHandle,
  database: string,
  kind: 'read' | 'write' | 'both',
): Promise<Role> {
  counter += 1
  const name = `chk_${tag}_${counter}`
  const password = randomBytes(9).toString('hex')
  await withClient(adminFor(database), async (c) => {
    await c.query(`create role ${name} login password '${password}'`)
    await c.query(`grant usage on schema dbos to ${name}`)
    if (kind !== 'write') {
      const tables = readTablesAt(fixture.schemaVersion).map((t) => `dbos.${t}`)
      await c.query(`grant select on ${tables.join(', ')} to ${name}`)
    }
    if (kind !== 'read') {
      for (const [table, privileges] of writeGrants) {
        await c.query(`grant ${privileges.join(', ')} on dbos.${table} to ${name}`)
      }
    }
  })
  createdRoles.push({ name, database })
  const url = new URL(urlWithDatabase(fixture.writeUrl, database))
  url.username = name
  url.password = password
  return { name, url: url.toString() }
}

async function save(body: Record<string, unknown>) {
  const result = await api(admin, 'POST', '/api/connections', body)
  if (result.status === 201) savedConnections.push(String(result.json.id))
  return result
}

function summary(result: { json: Record<string, unknown> }): string[] {
  const failures = result.json.failures as
    | { name: string; credential: string; object?: string; privilege?: string }[]
    | undefined
  return (failures ?? []).map((f) =>
    `${f.name} ${f.credential} ${f.object ?? ''} ${f.privilege ?? ''}`.trim(),
  )
}

test.beforeAll(async () => {
  admin = await signInApi(uiBase, stack.uiAdmin)
})

test.afterAll(async () => {
  for (const id of savedConnections) await api(admin, 'DELETE', `/api/connections/${id}`)
  await withClient(stack.adminUrl, async (c) => {
    for (const database of createdDatabases)
      await c.query(`drop database if exists "${database}" with (force)`)
  })
  for (const { name, database } of createdRoles) {
    if (createdDatabases.includes(database)) continue
    await withClient(adminFor(database), (c) => c.query(`drop owned by ${name}`))
  }
  await withClient(stack.adminUrl, async (c) => {
    for (const { name } of createdRoles) await c.query(`drop role if exists ${name}`)
  })
})

for (const f of stack.fixtures) {
  const supported = f.schemaVersion >= schemaWindow.min && f.schemaVersion <= schemaWindow.max
  test.describe(`${f.id} (schema ${f.schemaVersion})`, () => {
    test.describe.configure({ mode: 'serial' })

    if (!supported) {
      test('is refused with the one message, and the older database is left unchanged', async () => {
        const before = await fingerprint(adminFor(f.frozenDatabase))
        const refused = await save({
          name: `old-${f.id}-${tag}`,
          readUrl: f.frozenReadOnlyUrl,
          writeUrl: f.frozenWriteUrl,
        })
        expect(refused.status).toBe(422)
        expect(refused.json.failures).toEqual([
          {
            name: 'unsupported-schema-version',
            credential: 'read',
            message: `unsupported schema version ${f.schemaVersion} (supported ${schemaWindow.min} to ${schemaWindow.max})`,
          },
        ])
        const single = await save({
          name: `old-single-${f.id}-${tag}`,
          writeUrl: f.frozenReadOnlyUrl,
        })
        expect(single.status).toBe(422)
        expect(summary(single)).toEqual(['unsupported-schema-version single'])
        expect(await fingerprint(adminFor(f.frozenDatabase))).toBe(before)
      })
      return
    }

    test('accepts the measured read-only and write roles, and records the schema version', async () => {
      const saved = await save({
        name: `real-${f.id}-${tag}`,
        readUrl: f.frozenReadOnlyUrl,
        writeUrl: f.frozenWriteUrl,
      })
      expect(saved.status).toBe(201)
      expect(saved.json).toMatchObject({ status: 'passed', schemaVersion: f.schemaVersion })
      expect(saved.text).not.toContain(new URL(f.frozenReadOnlyUrl).password)
      expect(saved.text).not.toContain(new URL(f.frozenWriteUrl).password)
    })

    test('does not write: the database is identical before and after a passing and a failing check', async () => {
      const before = await fingerprint(adminFor(f.frozenDatabase))
      const passing = await save({
        name: `nowrite-${f.id}-${tag}`,
        readUrl: f.frozenReadOnlyUrl,
        writeUrl: f.frozenWriteUrl,
      })
      expect(passing.status).toBe(201)
      const failing = await save({
        name: `nowrite-fail-${f.id}-${tag}`,
        readUrl: f.frozenReadOnlyUrl,
        writeUrl: f.frozenReadOnlyUrl,
      })
      expect(failing.status).toBe(422)
      expect(await fingerprint(adminFor(f.frozenDatabase))).toBe(before)
    })

    test('a url holding only the write grants cannot be the only url: it cannot read the version', async () => {
      const refused = await save({ name: `single-${f.id}-${tag}`, writeUrl: f.frozenWriteUrl })
      expect(refused.status).toBe(422)
      expect(summary(refused)).toEqual(['missing-privilege single dbos.dbos_migrations SELECT'])
    })

    test('a single url with both grant sets passes and the screen can say so', async () => {
      const both = await makeRole(f, f.frozenDatabase, 'both')
      const saved = await save({ name: `both-${f.id}-${tag}`, writeUrl: both.url })
      expect(saved.status).toBe(201)
      expect(saved.json).toMatchObject({ usesOneUrl: true, status: 'passed' })
    })

    test('removing one read grant at a time names exactly that table and privilege', async () => {
      const tables = readTablesAt(f.schemaVersion)
      for (const table of tables) {
        const role = await makeRole(f, f.frozenDatabase, 'read')
        await withClient(adminFor(f.frozenDatabase), (c) =>
          c.query(`revoke select on dbos.${table} from ${role.name}`),
        )
        const refused = await save({
          name: `ro-${f.id}-${table}-${tag}`,
          readUrl: role.url,
          writeUrl: f.frozenWriteUrl,
        })
        expect(refused.status, `without SELECT on ${table}`).toBe(422)
        expect(summary(refused)).toEqual([`missing-privilege read dbos.${table} SELECT`])
      }
    })

    test('removing one write grant at a time names exactly that table and privilege', async () => {
      for (const [table, privileges] of writeGrants) {
        for (const privilege of privileges) {
          const role = await makeRole(f, f.frozenDatabase, 'write')
          await withClient(adminFor(f.frozenDatabase), (c) =>
            c.query(`revoke ${privilege} on dbos.${table} from ${role.name}`),
          )
          const refused = await save({
            name: `rw-${f.id}-${table}-${privilege}-${tag}`,
            readUrl: f.frozenReadOnlyUrl,
            writeUrl: role.url,
          })
          expect(refused.status, `without ${privilege} on ${table}`).toBe(422)
          expect(summary(refused)).toEqual([`missing-privilege write dbos.${table} ${privilege}`])
        }
      }
    })

    test('a write url on another database is refused, whatever schema version is behind it', async () => {
      for (const other of stack.fixtures) {
        if (other.id === f.id) continue
        const refused = await save({
          name: `mix-${f.id}-${other.id}-${tag}`,
          readUrl: f.frozenReadOnlyUrl,
          writeUrl: other.frozenWriteUrl,
        })
        expect(refused.status, `${f.id} read with ${other.id} write`).toBe(422)
        expect(summary(refused)).toContain('different-database write')
      }
    })

    test('a read-only role that can write, and a write role that can truncate, are named', async () => {
      const reader = await makeRole(f, f.frozenDatabase, 'read')
      await withClient(adminFor(f.frozenDatabase), (c) =>
        c.query(`grant insert on dbos.workflow_status to ${reader.name}`),
      )
      const readerRefused = await save({
        name: `excess-ro-${f.id}-${tag}`,
        readUrl: reader.url,
        writeUrl: f.frozenWriteUrl,
      })
      expect(summary(readerRefused)).toEqual(['excess-privilege read dbos.workflow_status INSERT'])

      const writer = await makeRole(f, f.frozenDatabase, 'write')
      await withClient(adminFor(f.frozenDatabase), (c) =>
        c.query(`grant truncate on dbos.workflow_status to ${writer.name}`),
      )
      const writerRefused = await save({
        name: `excess-rw-${f.id}-${tag}`,
        readUrl: f.frozenReadOnlyUrl,
        writeUrl: writer.url,
      })
      expect(summary(writerRefused)).toEqual([
        'excess-privilege write dbos.workflow_status TRUNCATE',
      ])
    })

    test('removing the schema usage is named too', async () => {
      const role = await makeRole(f, f.frozenDatabase, 'write')
      await withClient(adminFor(f.frozenDatabase), (c) =>
        c.query(`revoke usage on schema dbos from ${role.name}`),
      )
      const refused = await save({
        name: `usage-${f.id}-${tag}`,
        readUrl: f.frozenReadOnlyUrl,
        writeUrl: role.url,
      })
      expect(summary(refused)).toEqual(['missing-privilege write schema dbos USAGE'])
    })

    test('a wrong password and an unreachable server leave the connection unsaved with clear errors', async () => {
      const wrong = f.frozenReadOnlyUrl.replace(
        new URL(f.frozenReadOnlyUrl).password,
        'wrong-password',
      )
      const refused = await save({
        name: `wrong-${f.id}-${tag}`,
        readUrl: wrong,
        writeUrl: 'postgres://nobody:secret-x@pg:1/nothing',
      })
      expect(refused.status).toBe(422)
      expect(summary(refused)).toEqual(['unreachable read', 'unreachable write'])
      expect(refused.text).not.toContain('wrong-password')
      expect(refused.text).not.toContain('secret-x')
      const listed = await api(admin, 'GET', '/api/connections')
      expect(listed.text).not.toContain(`wrong-${f.id}-${tag}`)
    })
  })
}

test.describe('a saved connection whose database later moves outside the window', () => {
  test('reports the unsupported version on every screen request and leaves the database alone', async () => {
    const source = authFixture
    const clone = `chk_clone_${tag}`
    await withClient(stack.adminUrl, (c) =>
      c.query(`create database "${clone}" template "${source.frozenDatabase}"`),
    )
    createdDatabases.push(clone)
    const saved = await save({
      name: `upgraded-${tag}`,
      readUrl: urlWithDatabase(source.frozenReadOnlyUrl, clone),
      writeUrl: urlWithDatabase(source.frozenWriteUrl, clone),
    })
    expect(saved.status).toBe(201)
    await api(admin, 'PUT', '/api/active-connection', { id: saved.json.id })
    expect((await api(admin, 'GET', '/api/active-connection/gate')).json).toMatchObject({
      state: 'ok',
      schemaVersion: source.schemaVersion,
    })

    await withClient(adminFor(clone), (c) =>
      c.query('update dbos.dbos_migrations set version = $1', [schemaWindow.max + 1]),
    )
    const before = await fingerprint(adminFor(clone))
    const gate = await api(admin, 'GET', '/api/active-connection/gate')
    expect(gate.json).toEqual({
      state: 'unsupported',
      connection: `upgraded-${tag}`,
      schemaVersion: schemaWindow.max + 1,
      message: `unsupported schema version ${schemaWindow.max + 1} (supported ${schemaWindow.min} to ${schemaWindow.max})`,
    })
    expect(await fingerprint(adminFor(clone))).toBe(before)
  })
})
