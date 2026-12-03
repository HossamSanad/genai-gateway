import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // .claude/ may hold git worktrees, i.e. other checkouts of this repository.
    exclude: [...configDefaults.exclude, '**/.claude/**'],
    environment: 'node',
    // Starts (or finds) the real Redis used by the limit-store tests.
    globalSetup: ['test/helpers/redis-global-setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // index.ts is the process entry (signals, listen); it is exercised by the manual smoke run.
      exclude: ['src/index.ts'],
      reporter: ['text', 'html', 'lcov'],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85,
      },
    },
  },
});
