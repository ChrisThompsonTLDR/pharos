import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/store/**/*.test.ts'],
    exclude: ['tests/store/read-contract.test.ts', 'tests/store/write-contract.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
})
