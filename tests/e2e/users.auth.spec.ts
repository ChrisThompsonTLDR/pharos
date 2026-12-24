import { type Browser, expect, type Page, test } from '@playwright/test'
import { loadStack, query, withClient } from './support.ts'

const stack = loadStack()
const admin = stack.uiAdmin

const viewerHash =
  '$argon2id$v=19$m=19456,t=2,p=1$xyV5D6LLE/5kIH9TAd3EuA$WXoBuu3WtB6XhwWlsm0dW/fvAHcwXEngEBjivV+LV5o'
const operatorHash =
  '$argon2id$v=19$m=19456,t=2,p=1$APQiA79a05WNd6cehG6ZHw$2NB0kQwEw9kCqhXtsodk5qsVVuN+vq+xZM6AmTzBywA'
const viewer = { username: 'vera', password: 'viewer-password-123' }
const operator = { username: 'otto', password: 'operator-password-123' }
const newPassword = 'um-password-12345'

const authFixture = stack.fixtures.find((f) => f.id === stack.authFixtureId)
if (authFixture === undefined) throw new Error('the stack has no auth fixture')
const storeUrl = authFixture.storeUrl

test.beforeEach(async () => {
  await withClient(storeUrl, async (c) => {
    await c.query(`DELETE FROM users WHERE username LIKE 'um-%'`)
    await c.query(`UPDATE users SET role = 'admin', disabled_at = NULL WHERE username = $1`, [
      admin.username,
    ])
    for (const [username, hash, role] of [
      [viewer.username, viewerHash, 'viewer'],
      [operator.username, operatorHash, 'operator'],
    ]) {
      await c.query(
        `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)
         ON CONFLICT (username) DO UPDATE SET role = $3, disabled_at = NULL`,
        [username, hash, role],
      )
    }
  })
})

test.afterEach(async () => {
  await withClient(storeUrl, async (c) => {
    await c.query(`DELETE FROM users WHERE username LIKE 'um-%'`)
    await c.query(`UPDATE users SET role = 'admin', disabled_at = NULL WHERE username = $1`, [
      admin.username,
    ])
  })
})

async function signIn(page: Page, who: { username: string; password: string }, path = '/') {
  await page.goto(path)
  await expect(page.getByRole('heading', { name: 'Sign in to Pharos' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

async function signedInPage(
  browser: Browser,
  baseURL: string | undefined,
  who: { username: string; password: string },
  path = '/',
) {
  const context = await browser.newContext({ baseURL })
  const page = await context.newPage()
  await signIn(page, who, path)
  return page
}

async function openUsers(page: Page) {
  await signIn(page, admin, '/users')
  await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible()
  await expect(page.getByTestId(`user-${admin.username}`)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create user' })).toBeEnabled()
}

async function createUser(page: Page, username: string, password: string, role: string) {
  await page.getByLabel('New username').fill(username)
  await page.getByLabel('Initial password').fill(password)
  await page.getByLabel('New user role').selectOption(role)
  await page.getByRole('button', { name: 'Create user' }).click()
}

const row = (page: Page, username: string) => page.getByTestId(`user-${username}`)

async function call(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async (c: { method: string; path: string; body: unknown }) => {
      const session = (await (await fetch('/api/auth/session')).json()) as { csrfToken: string }
      const response = await fetch(c.path, {
        method: c.method,
        headers: {
          'x-csrf-token': session.csrfToken,
          ...(c.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: c.body === undefined ? undefined : JSON.stringify(c.body),
      })
      return response.status
    },
    { method, path, body },
  )
}

test.describe('who may manage users', () => {
  for (const [label, who] of [
    ['a viewer', viewer],
    ['an operator', operator],
  ] as const) {
    test(`${label} has no Users tab and every direct request is refused`, async ({ page }) => {
      await signIn(page, who)
      await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Users' })).toHaveCount(0)
      const before = await query(storeUrl, 'SELECT username, role FROM users ORDER BY username')
      const target = (
        await query<{ id: string }>(storeUrl, `SELECT id::text FROM users WHERE username = 'vera'`)
      )[0]?.id
      expect(await call(page, 'GET', '/api/users')).toBe(403)
      expect(
        await call(page, 'POST', '/api/users', {
          username: 'um-mallory',
          password: newPassword,
          role: 'admin',
        }),
      ).toBe(403)
      expect(await call(page, 'PATCH', `/api/users/${target}`, { role: 'admin' })).toBe(403)
      expect(await call(page, 'PATCH', `/api/users/${target}`, { disabled: true })).toBe(403)
      expect(await call(page, 'DELETE', `/api/users/${target}`)).toBe(403)
      await page.goto('/users')
      await expect(page.getByRole('heading', { name: 'Users' })).toHaveCount(0)
      expect(await query(storeUrl, 'SELECT username, role FROM users ORDER BY username')).toEqual(
        before,
      )
    })
  }
})

test.describe('managing users as an admin', () => {
  test('the Users tab lists local users with role and status', async ({ page }) => {
    await signIn(page, admin)
    await page.getByRole('link', { name: 'Users' }).click()
    await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible()
    await expect(row(page, admin.username)).toContainText('Local')
    await expect(row(page, admin.username)).toContainText('Active')
    await expect(page.getByLabel(`Role for ${admin.username}`)).toHaveValue('admin')
    await expect(page.getByLabel('Role for vera')).toHaveValue('viewer')
    await expect(page.getByLabel('Role for otto')).toHaveValue('operator')
  })

  test('creates a local user with a role who can then sign in with the set password', async ({
    page,
    browser,
    baseURL,
  }) => {
    await openUsers(page)
    await createUser(page, 'um-Carol', newPassword, 'operator')
    await expect(page.getByRole('status')).toHaveText('Created um-carol')
    await expect(page.getByLabel('Role for um-carol')).toHaveValue('operator')
    await expect(row(page, 'um-carol')).toContainText('Active')
    const carol = await signedInPage(browser, baseURL, {
      username: 'um-carol',
      password: newPassword,
    })
    await expect(carol.getByRole('banner').getByText('um-carol · operator')).toBeVisible()
    await carol.context().close()
  })

  test('refuses a duplicate username and a short password with the reason', async ({ page }) => {
    await openUsers(page)
    await createUser(page, 'um-dup', newPassword, 'viewer')
    await expect(page.getByRole('status')).toHaveText('Created um-dup')
    await createUser(page, 'UM-DUP', newPassword, 'admin')
    await expect(page.getByRole('alert')).toHaveText('The username "um-dup" is already taken')
    await expect(page.locator('[data-testid="user-um-dup"]')).toHaveCount(1)
    await expect(page.getByLabel('Role for um-dup')).toHaveValue('viewer')
    await createUser(page, 'um-short', 'short', 'viewer')
    await expect(page.getByRole('alert')).toHaveText('The password must be at least 12 characters')
    await expect(row(page, 'um-short')).toHaveCount(0)
  })

  test('changes a role, and the person gets the new role without signing in again', async ({
    page,
    browser,
    baseURL,
  }) => {
    await openUsers(page)
    const vera = await signedInPage(browser, baseURL, viewer)
    await expect(vera.getByRole('banner').getByText('vera · viewer')).toBeVisible()
    await page.getByLabel('Role for vera').selectOption('operator')
    await expect(page.getByRole('status')).toHaveText('Changed vera to operator')
    await vera.reload()
    await expect(vera.getByRole('banner').getByText('vera · operator')).toBeVisible()
    await vera.context().close()
  })

  test('at 390 px keeps the page from scrolling sideways, with every row button on screen and one line of visible text', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await openUsers(page)
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    await expect(page.getByRole('button', { name: 'Disable otto' })).toHaveText('Disable otto')
    const box = await page.getByRole('button', { name: 'Delete otto' }).boundingBox()
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
  })

  test('disabling ends the sessions at once, refuses sign-in, and enabling restores it', async ({
    page,
    browser,
    baseURL,
  }) => {
    await openUsers(page)
    const otto = await signedInPage(browser, baseURL, operator)
    await expect(otto.getByRole('banner').getByText('otto · operator')).toBeVisible()
    await page.getByRole('button', { name: 'Disable otto' }).click()
    await expect(row(page, 'otto')).toContainText('Disabled')
    await otto.goto('/queues')
    await expect(otto).toHaveURL(/\/login\?next=%2Fqueues$/)
    await otto.getByLabel('Username').fill(operator.username)
    await otto.getByLabel('Password').fill(operator.password)
    await expect(otto.getByRole('button', { name: 'Sign in' })).toBeEnabled()
    await otto.getByRole('button', { name: 'Sign in' }).click()
    await expect(otto.getByRole('alert')).toHaveText(
      'This account is disabled; ask an admin to enable it',
    )
    await page.getByRole('button', { name: 'Enable otto' }).click()
    await expect(row(page, 'otto')).toContainText('Active')
    await otto.getByRole('button', { name: 'Sign in' }).click()
    await expect(otto).toHaveURL(/\/queues$/)
    await otto.context().close()
  })

  test('deleting asks to confirm, ends the sessions at once and frees the username', async ({
    page,
    browser,
    baseURL,
  }) => {
    await openUsers(page)
    await createUser(page, 'um-doomed', newPassword, 'viewer')
    await expect(row(page, 'um-doomed')).toBeVisible()
    const doomed = await signedInPage(browser, baseURL, {
      username: 'um-doomed',
      password: newPassword,
    })
    await expect(doomed.getByRole('banner').getByText('um-doomed · viewer')).toBeVisible()
    await page.getByRole('button', { name: 'Delete um-doomed' }).click()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(row(page, 'um-doomed')).toBeVisible()
    await page.getByRole('button', { name: 'Delete um-doomed' }).click()
    await page.getByRole('button', { name: 'Confirm delete um-doomed' }).click()
    await expect(page.getByRole('status')).toHaveText('Deleted um-doomed')
    await expect(row(page, 'um-doomed')).toHaveCount(0)
    await doomed.reload()
    await expect(doomed).toHaveURL(/\/login/)
    await doomed.context().close()
    await createUser(page, 'um-doomed', newPassword, 'viewer')
    await expect(page.getByRole('status')).toHaveText('Created um-doomed')
  })
})

test.describe('the last admin', () => {
  test('cannot be disabled, deleted or demoted, not even by themself, and the reason is shown', async ({
    page,
  }) => {
    await openUsers(page)
    const reason = new RegExp(`"${admin.username}" is the last admin and cannot be`)
    await page.getByRole('button', { name: `Disable ${admin.username}` }).click()
    await expect(page.getByRole('alert')).toHaveText(new RegExp(`${reason.source} disabled`))
    await page.getByRole('button', { name: `Delete ${admin.username}` }).click()
    await page.getByRole('button', { name: `Confirm delete ${admin.username}` }).click()
    await expect(page.getByRole('alert')).toHaveText(new RegExp(`${reason.source} deleted`))
    await page.getByLabel(`Role for ${admin.username}`).selectOption('viewer')
    await expect(page.getByRole('alert')).toHaveText(new RegExp(`${reason.source} demoted`))
    await expect(page.getByLabel(`Role for ${admin.username}`)).toHaveValue('admin')
    await expect(row(page, admin.username)).toContainText('Active')
    await expect(page.getByRole('banner').getByText(`${admin.username} · admin`)).toBeVisible()
  })

  test('is not the last admin once a second enabled admin exists, so the first may demote themself', async ({
    page,
  }) => {
    await openUsers(page)
    await createUser(page, 'um-second', newPassword, 'admin')
    await expect(row(page, 'um-second')).toContainText('Active')
    await page.getByLabel(`Role for ${admin.username}`).selectOption('viewer')
    await expect(page.getByRole('status')).toHaveText(`Changed ${admin.username} to viewer`)
    await page.goto('/')
    await expect(page.getByRole('banner').getByText(`${admin.username} · viewer`)).toBeVisible()
    await expect(page.getByRole('link', { name: 'Users' })).toHaveCount(0)
  })
})

test.describe('no-auth mode', () => {
  test('the Users screen says user management is unavailable and the API refuses', async ({
    page,
  }) => {
    await page.goto(`${stack.noAuthUiUrl}/users`)
    await expect(page.getByTestId('users-unavailable')).toHaveText(
      'User management is not available while authentication is off.',
    )
    expect(await page.evaluate(async () => (await fetch('/api/users')).status)).toBe(404)
  })
})
