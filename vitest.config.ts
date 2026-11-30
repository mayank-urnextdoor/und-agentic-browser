import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Chromium tests launch real browsers; keep files from fighting over CPU.
    fileParallelism: false,
  },
});
