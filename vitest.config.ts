import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    maxWorkers: process.env.CI ? 2 : undefined,
    testTimeout: 30000,
    setupFiles: ['./packages/backend/tests/setup/hermetic-test-setup.ts']
  }
});
