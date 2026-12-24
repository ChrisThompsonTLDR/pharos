import { defineConfig } from '@playwright/test'

const port = 3217

const storeUrl = process.env.PHAROS_STORE_URL
if (storeUrl === undefined || storeUrl === '') {
  throw new Error(
    'PHAROS_STORE_URL is required: run scripts/run-shell-browser-tests.sh, which starts a Postgres store',
  )
}

export default defineConfig({
  testDir: '.',
  testMatch: '*.browser.ts',
  outputDir: '../../test-results/shell',
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: 'node .output/server/index.mjs',
    cwd: '../..',
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      PORT: String(port),
      PHAROS_STORE_URL: storeUrl,
      PHAROS_AUTH_MODE: 'insecure-no-auth',
      PHAROS_ENCRYPTION_KEY: Buffer.alloc(32, 31).toString('base64'),
    },
  },
})
