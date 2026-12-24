import { expect, test } from '@playwright/test'
import { loadStack } from './support.ts'

const stack = loadStack()

const expectedTitle = process.env.E2E_DELIBERATE_FAILURE
  ? 'A title the page does not have'
  : 'Overview'

test('the production build serves the app shell with its Overview heading after sign-in', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toContainText(expectedTitle)
})

test('every page carries a Report-Only Content-Security-Policy with a fresh nonce', async ({
  page,
}) => {
  const nonces = new Set<string>()
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await page.goto('/login')
    if (response === null) {
      throw new Error('the sign-in page gave no response')
    }
    const policy = response.headers()['content-security-policy-report-only']
    expect(policy).toContain("object-src 'none'")
    const nonce = /'nonce-([0-9a-f]{32})'/.exec(policy ?? '')?.[1]
    expect(nonce).toBeDefined()
    expect(await response.text()).toContain(`nonce="${nonce}"`)
    nonces.add(nonce ?? '')
  }
  expect(nonces.size).toBe(2)
})

test('the sign-in page and the Overview hydrate with no Content-Security-Policy violation', async ({
  page,
}) => {
  const violations: string[] = []
  page.on('console', (message) => {
    if (/content security policy|report only/i.test(message.text())) {
      violations.push(message.text())
    }
  })
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Overview')
  expect(violations).toEqual([])
})

test('the health route of the production build answers ok in the browser', async ({ page }) => {
  await page.goto('/health')
  await expect(page.locator('body')).toContainText('"status":"ok"')
})
