import { defineConfig } from '@playwright/test'
import { specSetFilter, specSetFromEnv } from './e2e/spec-set.ts'
import type { StackHandle } from './harness/config.ts'

const raw = process.env.E2E_STACK
if (raw === undefined || raw === '') {
  throw new Error('E2E_STACK is not set; run the tests through node tests/harness/cli.ts test')
}
const stack: StackHandle = JSON.parse(raw)

function browserArgs(urls: string[]): string[] {
  const rules = urls.map((url) => {
    const { hostname } = new URL(url)
    return `MAP ${hostname} ${hostname.replace(/\.localhost$/, '')}`
  })
  return [`--host-resolver-rules=${rules.join(', ')}`]
}

const supported = stack.supportedSchemaVersions
const authFixture = stack.fixtures.find((f) => f.id === stack.authFixtureId)
if (authFixture === undefined) throw new Error(`no fixture ${stack.authFixtureId} in the stack`)

export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  ...specSetFilter(specSetFromEnv(process.env)),
  maxFailures: 5,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'harness', testMatch: /.*\.harness\.spec\.ts/ },
    ...stack.fixtures.map((f) => ({
      name: `ui-${f.id}`,
      testMatch: /.*\.ui\.spec\.ts/,
      use: {
        baseURL: f.uiUrl,
        browserName: 'chromium' as const,
        launchOptions: {
          args: browserArgs([f.uiUrl]),
        },
      },
    })),
    ...stack.fixtures
      .filter((f) => f.schemaVersion >= supported.min && f.schemaVersion <= supported.max)
      .map((f) => ({
        name: `ui-supported-${f.id}`,
        testMatch: /.*\.supported\.spec\.ts/,
        use: {
          baseURL: f.uiUrl,
          browserName: 'chromium' as const,
          launchOptions: {
            args: browserArgs([f.uiUrl]),
          },
        },
      })),
    {
      name: 'auth',
      testMatch: /.*\.auth\.spec\.ts/,
      use: {
        baseURL: authFixture.uiUrl,
        browserName: 'chromium' as const,
        launchOptions: {
          args: browserArgs([authFixture.uiUrl, stack.noAuthUiUrl]),
        },
      },
    },
  ],
})
