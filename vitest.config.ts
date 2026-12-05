import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['tests/**/*.test.ts'],
    exclude: process.env.RUN_INTEGRATION_TESTS ? [] : ['tests/integration/**'],
  },
});
