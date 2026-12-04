import { defineConfig } from 'vitest/config';

/**
 * The live suite (test/live): a real OpenAI-compatible server and model, set through
 * LIVE_OPENAI_COMPAT_BASE_URL and LIVE_MODEL. Never part of `npm test` or CI; see
 * docs/live-testing.md.
 */
export default defineConfig({
  test: {
    include: ['test/live/**/*.live.ts'],
    environment: 'node',
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // One model, one request at a time: parallel files would compete for it.
    fileParallelism: false,
  },
});
