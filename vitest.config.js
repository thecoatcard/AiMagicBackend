import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.js'],
    testTimeout: 10000,
    hookTimeout: 10000,
    // Tests reuse one token and change the account state between calls.
    env: { AUTH_CACHE_TTL_MS: '0' },
  },
});
