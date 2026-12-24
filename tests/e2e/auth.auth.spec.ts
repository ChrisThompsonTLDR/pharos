import { expect, type Page, test } from '@playwright/test'
import { loadStack, withClient } from './support.ts'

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

function fixtureFor(baseURL: string | undefined) {
  const found = stack.fixtures.find((f) => f.uiUrl === baseURL)
  if (found === undefined) throw new Error(`no fixture serves ${baseURL}`)
  return found
}

const noAuthUiUrl = stack.noAuthUiUrl

test.beforeEach(async ({ baseURL }) => {
  const f = fixtureFor(baseURL)
  await withClient(f.storeUrl, async (c) => {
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

async function signIn(page: Page, who: { username: string; password: string }, path = '/') {
  await page.goto(path)
  await expect(page.getByRole('heading', { name: 'Sign in to Pharos' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

async function csrfToken(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const response = await fetch('/api/auth/session')
    return ((await response.json()) as { csrfToken: string }).csrfToken
  })
}

async function act(page: Page, method: 'POST' | 'DELETE', path: string, token: string | null) {
  return page.evaluate(
    async (call: { method: string; path: string; token: string | null }) => {
      const headers: Record<string, string> = {}
      if (call.token !== null) headers['x-csrf-token'] = call.token
      const response = await fetch(call.path, { method: call.method, headers })
      return response.status
    },
    { method, path, token },
  )
}

async function get(page: Page, path: string) {
  return page.evaluate(async (target: string) => (await fetch(target)).status, path)
}

const operatorActions = [
  '/api/workflows/abc/cancel',
  '/api/workflows/abc/resume',
  '/api/queues/q1/enqueue',
]
const adminActions = [
  { method: 'DELETE', path: '/api/workflows/abc' },
  { method: 'POST', path: '/api/queue-actions/unplanned' },
  { method: 'POST', path: '/api/users' },
] as const

test.describe('sign in', () => {
  test('a wrong password and an unknown username show the same message and stay on the sign-in page', async ({
    page,
  }) => {
    await signIn(page, { username: 'admin', password: 'not-the-password-1' })
    await expect(page.getByRole('alert')).toHaveText('Invalid username or password')
    await signIn(page, { username: 'nobody', password: 'not-the-password-1' })
    await expect(page.getByRole('alert')).toHaveText('Invalid username or password')
    await expect(page).toHaveURL(/\/login/)
  })

  test('a sign-in that fails for a reason other than the credentials shows a visible error', async ({
    page,
  }) => {
    await page.route('**/api/auth/login', (route) => route.fulfill({ status: 500, body: 'boom' }))
    await signIn(page, people.admin)
    await expect(page.getByRole('alert')).toContainText('Sign-in failed')
    await expect(page.getByRole('alert')).toContainText('500')
    await page.unroute('**/api/auth/login')
    await page.route('**/api/auth/login', (route) =>
      route.fulfill({ status: 403, body: '{"error":"csrf"}' }),
    )
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('alert')).toContainText('403')
    await page.unroute('**/api/auth/login')
    await page.route('**/api/auth/login', (route) => route.abort())
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page).toHaveURL(/\/login/)
  })

  test('the session cookie is httpOnly, secure and SameSite, and scripts cannot read it', async ({
    page,
  }) => {
    await signIn(page, people.admin)
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
    const cookies = await page.context().cookies()
    const session = cookies.find((c) => c.name === '__Host-dbos-ui-session')
    expect(session).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax' })
    expect(await page.evaluate(() => document.cookie)).toBe('')
  })

  test('signing out ends the session', async ({ page }) => {
    await signIn(page, people.admin)
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/\/login/)
    await page.goto('/')
    await expect(page).toHaveURL(/\/login\?next=%2F$/)
  })

  test('an idle session expires, sends the person to sign in and returns to the wanted page', async ({
    page,
    baseURL,
  }) => {
    const f = fixtureFor(baseURL)
    await signIn(page, people.admin, '/queues')
    await expect(page).toHaveURL(/\/queues$/)
    await withClient(f.storeUrl, (c) =>
      c.query(`UPDATE sessions SET last_seen_at = now() - interval '9 hours'`),
    )
    await page.goto('/queues')
    await expect(page).toHaveURL(/\/login\?next=%2Fqueues$/)
    await page.getByLabel('Username').fill(people.admin.username)
    await page.getByLabel('Password').fill(people.admin.password)
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page).toHaveURL(/\/queues$/)
    await expect(page.getByRole('heading', { name: 'Queues' })).toBeVisible()
  })
})

test.describe('roles', () => {
  test('a viewer sees the header role, no Audit log tab, and every action is refused', async ({
    page,
  }) => {
    await signIn(page, people.viewer)
    await expect(page.getByRole('banner').getByText('vera · viewer')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Audit log' })).toHaveCount(0)
    const token = await csrfToken(page)
    for (const path of operatorActions) expect(await act(page, 'POST', path, token)).toBe(403)
    for (const { method, path } of adminActions) {
      expect(await act(page, method, path, token)).toBe(403)
    }
    expect(await act(page, 'POST', operatorActions[0] as string, null)).toBe(403)
    await page.goto('/audit-log')
    await expect(page.getByRole('heading', { name: 'Audit log' })).toHaveCount(0)
    expect(await get(page, '/audit-log')).toBe(403)
  })

  test('an operator acts but cannot do admin actions, and sees no Audit log tab', async ({
    page,
  }) => {
    await signIn(page, people.operator)
    await expect(page.getByRole('banner').getByText('otto · operator')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Audit log' })).toHaveCount(0)
    const token = await csrfToken(page)
    for (const path of operatorActions) expect(await act(page, 'POST', path, token)).toBe(404)
    for (const { method, path } of adminActions) {
      expect(await act(page, method, path, token)).toBe(403)
    }
  })

  test('an admin sees the Audit log tab and passes every role check', async ({ page }) => {
    await signIn(page, people.admin)
    await expect(page.getByRole('banner').getByText('admin · admin')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Audit log' })).toBeVisible()
    const token = await csrfToken(page)
    for (const path of operatorActions) expect(await act(page, 'POST', path, token)).toBe(404)
    for (const { method, path } of adminActions.filter((a) => a.path !== '/api/users')) {
      expect(await act(page, method, path, token)).toBe(404)
    }
    expect(await act(page, 'POST', '/api/users', token)).toBe(400)
    await expect(page.getByTestId('no-auth-banner')).toHaveCount(0)
  })

  test('a forged request without the token is refused even for an admin', async ({ page }) => {
    await signIn(page, people.admin)
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
    expect(await act(page, 'POST', '/api/workflows/abc/cancel', null)).toBe(403)
  })
})

test.describe('no-auth mode', () => {
  test('every screen shows the banner and the anonymous admin acts without signing in', async ({
    page,
  }) => {
    await page.goto(`${noAuthUiUrl}/`)
    const banner = page.getByTestId('no-auth-banner')
    await expect(banner).toContainText('No authentication is active')
    await expect(banner).toContainText('anonymous user acts as an admin')
    await expect(page.getByRole('banner').getByText('anonymous · admin')).toBeVisible()
    await page.getByRole('link', { name: 'Queues' }).click()
    await expect(page.getByRole('heading', { name: 'Queues' })).toBeVisible()
    await expect(banner).toBeVisible()
    await page.getByRole('link', { name: 'Audit log' }).click()
    await expect(banner).toBeVisible()
    expect(await act(page, 'POST', '/api/workflows/abc/cancel', null)).toBe(404)
  })
})
