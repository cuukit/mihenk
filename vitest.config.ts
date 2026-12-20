import { configDefaults, defineConfig } from 'vitest/config';

// Live tests need real services (a Docker daemon). They run only when every
// test file named on the command line is one, as `pnpm test:docker` does.
const named = process.argv.filter(arg => arg.endsWith('.test.ts'));
const live = named.length > 0 && named.every(arg => arg.endsWith('.live.test.ts'));

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: live ? [...configDefaults.exclude] : [...configDefaults.exclude, 'test/**/*.live.test.ts'],
    setupFiles: ['test/helpers/setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
