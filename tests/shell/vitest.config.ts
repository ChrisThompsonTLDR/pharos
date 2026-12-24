import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/shell/**/*.test.{ts,tsx}'],
  },
})
