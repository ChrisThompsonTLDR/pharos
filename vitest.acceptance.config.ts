import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/acceptance/run.sweep.ts'],
    testTimeout: 8 * 3_600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
})
