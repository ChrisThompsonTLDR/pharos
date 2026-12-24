import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/store/read-contract.test.ts', 'tests/store/write-contract.test.ts'],
    testTimeout: 240_000,
    hookTimeout: 240_000,
    fileParallelism: false,
  },
})
