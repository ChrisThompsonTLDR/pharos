import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { loadResearchGrants, readTablesFor } from './research/grants.ts'
import { fingerprint, loadStack, query, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()

const viewerHash =
  '$argon2id$v=19$m=19456,t=2,p=1$xyV5D6LLE/5kIH9TAd3EuA$WXoBuu3WtB6XhwWlsm0dW/fvAHcwXEngEBjivV+LV5o'
const operatorHash =
  '$argon2id$v=19$m=19456,t=2,p=1$APQiA79a05WNd6cehG6ZHw$2NB0kQwEw9kCqhXtsodk5qsVVuN+vq+xZM6AmTzBywA'

const people = {
  viewer: { username: 'vera', password: 'viewer-password-123' },
  operator: { username: 'otto', password: 'operator-password-123' },
  admin: stack.uiAdmin,
}

const schemaWindow = stack.supportedSchemaVersions
const outside = `unsupported schema version ${schemaWindow.max + 1} (supported ${schemaWindow.min} to ${schemaWindow.max})`
const authFixture = stack.fixtures.find((f) => f.id === stack.authFixtureId)
if (authFixture === undefined) throw new Error('the stack has no auth fixture')

const tag = Date.now().toString(36)
const readUrl = authFixture.readOnlyUrl
const writeUrl = authFixture.writeUrl
const bothName = `ui_both_${tag}`
const bothPassword = randomBytes(9).toString('hex')
const bothUrl = (() => {
  const url = new URL(authFixture.writeUrl)
  url.username = bothName
  url.password = bothPassword
  return url.toString()
})()
const secrets = [new URL(readUrl).password, new URL(writeUrl).password, bothPassword]

const masked = (url: string) =>
  url.replace(new URL(url).password, '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022')

const research = loadResearchGrants()
const readTables = readTablesFor(research, authFixture.schemaVersion)
const writeTables: [string, string][] = research.write.map(([table, privileges]) => [
  table,
  privileges.join(', '),
])

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

test.beforeAll(async () => {
  await withClient(adminFor(authFixture.database), async (c) => {
    await c.query(`create role ${bothName} login password '${bothPassword}'`)
    await c.query(`grant usage on schema dbos to ${bothName}`)
    await c.query(`grant select on ${readTables.map((t) => `dbos.${t}`).join(', ')} to ${bothName}`)
    for (const [table, privileges] of writeTables) {
      await c.query(`grant ${privileges} on dbos.${table} to ${bothName}`)
    }
  })
})

test.afterAll(async () => {
  await withClient(adminFor(authFixture.database), (c) => c.query(`drop owned by ${bothName}`))
  await withClient(stack.adminUrl, (c) => c.query(`drop role if exists ${bothName}`))
})

test.beforeEach(async () => {
  await withClient(authFixture.storeUrl, async (c) => {
    for (const [username, hash, role] of [
      [people.viewer.username, viewerHash, 'viewer'],
      [people.operator.username, operatorHash, 'operator'],
    ]) {
      await c.query(
        'INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3) ON CONFLICT (username) DO NOTHING',
        [username, hash, role],
      )
    }
  })
})

async function recordApiBodies(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch
    window.fetch = async (...args) => {
      const response = await original(...args)
      void response
        .clone()
        .text()
        .then((text) => {
          const bodies: string[] = JSON.parse(sessionStorage.getItem('__bodies') ?? '[]')
          bodies.push(text)
          sessionStorage.setItem('__bodies', JSON.stringify(bodies))
        })
      return response
    }
  })
}

async function expectNoSecrets(page: Page) {
  const recorded: string[] = JSON.parse(
    (await page.evaluate(() => sessionStorage.getItem('__bodies'))) ?? '[]',
  )
  expect(recorded.length).toBeGreaterThan(0)
  const everything = [
    ...recorded,
    await page.content(),
    (await page.locator('body').textContent()) ?? '',
  ]
  const inputs = await page
    .locator('input')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value))
  for (const secret of secrets) {
    for (const text of [...everything, ...inputs]) {
      expect(text).not.toContain(secret)
    }
  }
}

async function signIn(page: Page, who: { username: string; password: string }) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function openConnections(page: Page) {
  await page.goto('/connections')
  await expect(page.getByRole('heading', { name: 'Connections' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add connection' })).toBeEnabled()
}

async function addConnection(page: Page, name: string, urls: { read?: string; write: string }) {
  await page.getByRole('button', { name: 'Add connection' }).click()
  const form = page.getByRole('form', { name: 'Add connection' })
  await form.getByLabel('Name').fill(name)
  if (urls.read !== undefined) await form.getByLabel('Read-only URL').fill(urls.read)
  await form.getByLabel('Write URL').fill(urls.write)
  await form.getByRole('button', { name: 'Save connection' }).click()
}

const row = (page: Page, name: string) =>
  page.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) })

test.describe('connections', () => {
  test.describe.configure({ mode: 'serial' })

  test('an admin adds connections, the screen says openly when one URL serves both, and nothing is readable', async ({
    page,
  }) => {
    await recordApiBodies(page)
    await signIn(page, people.admin)
    await expect(page.getByRole('link', { name: 'Manage connections' })).toBeVisible()
    await openConnections(page)

    await addConnection(page, `orders-${tag}`, { read: readUrl, write: writeUrl })
    await expect(row(page, `orders-${tag}`)).toContainText('Separate read-only and write URLs')
    await expect(row(page, `orders-${tag}`)).toContainText(
      `Passed: schema version ${authFixture.schemaVersion}`,
    )
    await expect(page.getByRole('status')).toContainText('the check passed')

    await addConnection(page, `single-${tag}`, { write: bothUrl })
    await expect(row(page, `single-${tag}`)).toContainText('Reads and writes use the same URL')
    await expect(page.getByRole('status')).toContainText(
      'One URL is used for both reads and writes',
    )

    await page.getByRole('button', { name: 'Add connection' }).click()
    await expect(page.getByRole('form', { name: 'Add connection' })).toContainText(
      'If you give only one URL it is used for both reads and writes',
    )
    await page.getByRole('button', { name: 'Cancel' }).click()

    await expectNoSecrets(page)
  })

  test('a duplicate name is refused and the stored strings are ciphertext', async ({ page }) => {
    await recordApiBodies(page)
    await signIn(page, people.admin)
    await openConnections(page)
    await addConnection(page, `ORDERS-${tag}`, { write: bothUrl })
    await expect(page.getByRole('alert')).toContainText('already exists')
    await expect(page.getByRole('rowheader', { name: `ORDERS-${tag}`, exact: true })).toHaveCount(0)

    const rows = await query<{ read_url_encrypted: string | null; write_url_encrypted: string }>(
      authFixture.storeUrl,
      'SELECT read_url_encrypted, write_url_encrypted FROM connections WHERE name = $1',
      [`orders-${tag}`],
    )
    expect(rows).toHaveLength(1)
    const stored = `${rows[0]?.read_url_encrypted}${rows[0]?.write_url_encrypted}`
    expect(stored).toMatch(/v1\./)
    for (const secret of secrets) expect(stored).not.toContain(secret)
    expect(stored).not.toContain(new URL(readUrl).host)
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expectNoSecrets(page)
  })

  test('editing shows the strings masked and replaces them without echoing the new one', async ({
    page,
  }) => {
    await recordApiBodies(page)
    await signIn(page, people.admin)
    await openConnections(page)
    await page.getByRole('button', { name: `Edit orders-${tag}` }).click()
    const form = page.getByRole('form', { name: `Edit orders-${tag}` })
    await expect(form).toContainText(masked(readUrl))
    await expect(form).toContainText(masked(writeUrl))
    await expect(form.getByLabel('Write URL')).toHaveValue('')

    await form.getByLabel('Write URL').fill(`${bothUrl}?application_name=edited`)
    await form.getByRole('button', { name: 'Save connection' }).click()
    await expect(page.getByRole('status')).toContainText('the check passed')

    await page.getByRole('button', { name: `Edit orders-${tag}` }).click()
    const again = page.getByRole('form', { name: `Edit orders-${tag}` })
    await expect(again).toContainText(
      `${masked(bothUrl)}?application_name=\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022`,
    )
    await expect(again).toContainText(masked(readUrl))
    await again.getByLabel('Remove the read-only URL').check()
    await again.getByRole('button', { name: 'Save connection' }).click()
    await expect(row(page, `orders-${tag}`)).toContainText('Reads and writes use the same URL')
    await expectNoSecrets(page)
  })

  test('deleting asks for confirmation and names the audit promise', async ({ page }) => {
    await signIn(page, people.admin)
    await openConnections(page)
    await page.getByRole('button', { name: `Delete single-${tag}` }).click()
    const confirm = page.getByRole('alertdialog', { name: 'Confirm delete' })
    await expect(confirm).toContainText(`Delete connection "single-${tag}"?`)
    await expect(confirm).toContainText(
      'Once the audit log exists, its entries will keep the name this connection had',
    )
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(row(page, `single-${tag}`)).toBeVisible()

    await page.getByRole('button', { name: `Delete single-${tag}` }).click()
    await page.getByRole('button', { name: 'Delete connection' }).click()
    await expect(page.getByRole('status')).toContainText(`"single-${tag}" deleted`)
    await expect(page.getByRole('rowheader', { name: `single-${tag}`, exact: true })).toHaveCount(0)
  })

  test('a database outside the schema window is refused with the one message and left unchanged', async ({
    page,
  }) => {
    const old = stack.fixtures.find((f) => f.schemaVersion === 108)
    if (old === undefined) throw new Error('the stack has no schema 108 fixture')
    const before = await fingerprint(adminFor(old.frozenDatabase))
    await recordApiBodies(page)
    await signIn(page, people.admin)
    await openConnections(page)
    await addConnection(page, `old-${tag}`, {
      read: old.frozenReadOnlyUrl,
      write: old.frozenWriteUrl,
    })
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('the check found 1 problem')
    await expect(alert).toContainText(
      `unsupported schema version 108 (supported ${schemaWindow.min} to ${schemaWindow.max})`,
    )
    await expect(row(page, `old-${tag}`)).toHaveCount(0)
    expect(await fingerprint(adminFor(old.frozenDatabase))).toBe(before)
    await page.getByRole('button', { name: 'Cancel' }).click()
    secrets.push(new URL(old.frozenReadOnlyUrl).password, new URL(old.frozenWriteUrl).password)
    await expectNoSecrets(page)
  })

  test('a missing privilege is listed by table and privilege and the connection stays unsaved', async ({
    page,
  }) => {
    const partName = `ui_part_${tag}`
    const partPassword = randomBytes(9).toString('hex')
    const partUrl = new URL(authFixture.writeUrl)
    partUrl.username = partName
    partUrl.password = partPassword
    await withClient(adminFor(authFixture.database), async (c) => {
      await c.query(`create role ${partName} login password '${partPassword}'`)
      await c.query(`grant usage on schema dbos to ${partName}`)
      await c.query(
        `grant select on ${readTables.map((t) => `dbos.${t}`).join(', ')} to ${partName}`,
      )
      for (const [table, privileges] of writeTables) {
        await c.query(`grant ${privileges} on dbos.${table} to ${partName}`)
      }
      await c.query(`revoke insert on dbos.workflow_input from ${partName}`)
    })
    try {
      await signIn(page, people.admin)
      await openConnections(page)
      await addConnection(page, `part-${tag}`, { write: partUrl.toString() })
      await expect(page.getByRole('alert')).toContainText('lacks INSERT on dbos.workflow_input')
      await expect(row(page, `part-${tag}`)).toHaveCount(0)
    } finally {
      await withClient(adminFor(authFixture.database), (c) => c.query(`drop owned by ${partName}`))
      await withClient(stack.adminUrl, (c) => c.query(`drop role if exists ${partName}`))
    }
  })

  test('a saved connection that later reports a schema outside the window shows the message on its screens', async ({
    page,
  }) => {
    const source = authFixture
    const clone = `chk_ui_clone_${tag}`
    const name = `upgraded-${tag}`
    await withClient(stack.adminUrl, (c) =>
      c.query(`create database "${clone}" template "${source.frozenDatabase}"`),
    )
    try {
      await signIn(page, people.admin)
      await openConnections(page)
      await addConnection(page, name, {
        read: urlWithDatabase(source.frozenReadOnlyUrl, clone),
        write: urlWithDatabase(source.frozenWriteUrl, clone),
      })
      await expect(row(page, name)).toContainText(
        `Passed: schema version ${authFixture.schemaVersion}`,
      )

      await page.goto('/queues')
      const select = page.getByLabel('Connection')
      await expect(select).toBeEnabled()
      await expect(async () => {
        const switched = page.waitForResponse(
          (r) => r.url().endsWith('/api/active-connection') && r.request().method() === 'PUT',
          { timeout: 2_000 },
        )
        await select.selectOption({ label: name })
        expect((await switched).status()).toBe(200)
      }).toPass({ timeout: 20_000 })
      await expect(page.getByRole('heading', { name: 'Queues' })).toBeVisible()

      await withClient(adminFor(clone), (c) =>
        c.query('update dbos.dbos_migrations set version = $1', [schemaWindow.max + 1]),
      )
      const before = await fingerprint(adminFor(clone))
      await page.goto('/workflows')
      const notice = page.getByRole('alert')
      await expect(notice).toContainText('Unsupported schema version')
      await expect(notice).toContainText(outside)
      await expect(page.getByRole('heading', { name: 'Workflows' })).toHaveCount(0)
      expect(await fingerprint(adminFor(clone))).toBe(before)

      await openConnections(page)
      await page.getByRole('button', { name: `Check ${name}` }).click()
      await expect(row(page, name)).toContainText('Failed')
      await expect(row(page, name)).toContainText(outside)
    } finally {
      await withClient(authFixture.storeUrl, (c) =>
        c.query('DELETE FROM connections WHERE name = $1', [name]),
      )
      await withClient(stack.adminUrl, (c) =>
        c.query(`drop database if exists "${clone}" with (force)`),
      )
    }
  })

  test('any signed-in user switches the active connection and it is remembered across loads', async ({
    page,
  }) => {
    await withClient(authFixture.storeUrl, (c) =>
      c.query(
        'INSERT INTO connections (name, write_url_encrypted, created_by) VALUES ($1, $2, $3)',
        [`zzz-${tag}`, 'v1.placeholder', 'seed'],
      ),
    )
    await signIn(page, people.viewer)
    await page.goto('/queues')
    const select = page.getByLabel('Connection')
    await expect(select).toBeEnabled()
    await expect(select).toHaveValue('')
    await expect(select).toContainText('Choose a connection')
    await expect(page.getByRole('link', { name: 'Manage connections' })).toHaveCount(0)
    await page.getByRole('heading', { name: 'Queues' }).waitFor()

    await expect(async () => {
      const switched = page.waitForResponse(
        (r) => r.url().endsWith('/api/active-connection') && r.request().method() === 'PUT',
        { timeout: 2_000 },
      )
      await select.selectOption({ label: `zzz-${tag}` })
      expect((await switched).status()).toBe(200)
    }).toPass({ timeout: 20_000 })
    await expect(select).toHaveValue(`zzz-${tag}`)

    await page.reload()
    await expect(page.getByLabel('Connection')).toHaveValue(`zzz-${tag}`)
    await page.goto('/schedules')
    await expect(page.getByLabel('Connection')).toHaveValue(`zzz-${tag}`)

    await withClient(authFixture.storeUrl, (c) =>
      c.query('DELETE FROM connections WHERE name = $1', [`zzz-${tag}`]),
    )
  })

  test('a failed switch is shown in the header', async ({ page }) => {
    await withClient(authFixture.storeUrl, (c) =>
      c.query(
        'INSERT INTO connections (name, write_url_encrypted, created_by) VALUES ($1, $2, $3)',
        [`vanish-${tag}`, 'v1.placeholder', 'seed'],
      ),
    )
    await signIn(page, people.operator)
    await page.goto('/queues')
    const select = page.getByLabel('Connection')
    await expect(select).toBeEnabled()
    await page.getByRole('heading', { name: 'Queues' }).waitFor()
    await withClient(authFixture.storeUrl, (c) =>
      c.query('DELETE FROM connections WHERE name = $1', [`vanish-${tag}`]),
    )

    await expect(async () => {
      await select.selectOption({ label: `vanish-${tag}` })
      await expect(page.getByRole('banner').getByRole('alert')).toContainText(
        'that connection does not exist',
        { timeout: 2_000 },
      )
    }).toPass({ timeout: 20_000 })
  })

  test('a viewer and an operator are refused every change and the stored strings', async ({
    page,
  }) => {
    for (const who of [people.viewer, people.operator]) {
      await signIn(page, who)
      const statuses = await page.evaluate(async () => {
        const session = (await (await fetch('/api/auth/session')).json()) as { csrfToken: string }
        const headers = { 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' }
        const body = JSON.stringify({ name: 'sneaky', writeUrl: 'postgres://u:p@h/db' })
        return [
          (await fetch('/api/connections', { method: 'POST', headers, body })).status,
          (await fetch('/api/connections/1', { method: 'PUT', headers, body })).status,
          (await fetch('/api/connections/1', { method: 'DELETE', headers })).status,
          (await fetch('/api/connections/1', { headers })).status,
          (await fetch('/connections', { headers: { accept: 'text/html' } })).status,
        ]
      })
      expect(statuses).toEqual([403, 403, 403, 403, 403])
      await page.context().clearCookies()
    }
    const sneaky = await query(
      authFixture.storeUrl,
      "SELECT 1 FROM connections WHERE name = 'sneaky'",
    )
    expect(sneaky).toHaveLength(0)
  })

  test('without a connection the header says so and an admin gets the way to add one', async ({
    page,
  }) => {
    const connections = await query(authFixture.storeUrl, 'SELECT * FROM connections ORDER BY id')
    const choices = await query(authFixture.storeUrl, 'SELECT * FROM active_connections')
    try {
      await withClient(authFixture.storeUrl, (c) => c.query('DELETE FROM connections'))
      await signIn(page, people.admin)
      await expect(page.getByLabel('Connection')).toBeDisabled()
      await expect(page.getByLabel('Connection')).toContainText('No connections')
      await expect(page.getByRole('link', { name: 'Manage connections' })).toBeVisible()
    } finally {
      await withClient(authFixture.storeUrl, async (c) => {
        await c.query('DELETE FROM connections')
        for (const row of connections) {
          await c.query(
            `INSERT INTO connections (id, name, read_url_encrypted, write_url_encrypted, created_by, created_at, updated_at)
             OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              row.id,
              row.name,
              row.read_url_encrypted,
              row.write_url_encrypted,
              row.created_by,
              row.created_at,
              row.updated_at,
            ],
          )
        }
        for (const row of choices) {
          await c.query(
            `INSERT INTO active_connections (user_id, anonymous, connection_id) VALUES ($1, $2, $3)`,
            [row.user_id, row.anonymous, row.connection_id],
          )
        }
      })
    }
  })
})
