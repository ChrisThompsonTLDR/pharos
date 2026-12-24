import { configDefaults, defineConfig } from 'vitest/config'

// The tests of scripts/test start many processes. They run after the others, so that they do not slow the app's tests.
const command = 'scripts/test-{choice,run,containers,suites}.test.ts'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: [
            'src/**/*.test.ts',
            'scripts/**/*.test.ts',
            'tests/contract/**/*.test.ts',
            'tests/acceptance/**/*.test.ts',
          ],
          exclude: [...configDefaults.exclude, command],
        },
      },
      { test: { name: 'command', include: [command], sequence: { groupOrder: 1 } } },
    ],
  },
})
