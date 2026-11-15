import { defineConfig } from 'vitest/config'
import path from 'path'

// Only the Cassis end-to-end test, in node, against live services: see run.sh.
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '../../src'),
    },
  },
  test: {
    root: path.resolve(__dirname, '../..'),
    include: ['scripts/cassis-e2e/*.e2e.ts'],
    environment: 'node',
    testTimeout: 600_000,
    hookTimeout: 180_000,
  },
})
