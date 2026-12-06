import { defineConfig } from 'vitest/config';
import base from '../../vitest.services.config.mts';

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['scripts/measurements/**/*.scale.spec.ts'],
    exclude: [],
    maxWorkers: 1,
    pool: 'forks',
    poolOptions: { forks: { execArgv: ['--max-old-space-size=2048', '--expose-gc'] } },
    fileParallelism: false,
  },
});
