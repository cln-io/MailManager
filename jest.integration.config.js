/**
 * The integration suite (docs/TESTING.md): the real stack against a real Dovecot. Run with
 * `f=$(scripts/it-up.sh) && env $(cat "$f") npm run test:integration`. Without the MM_IT_* variables every suite is
 * skipped (one line from the global setup). After the run, global-teardown.mjs scans every captured log line
 * for seeded data (privacy). `npm test` never picks these files up (they end in .itest.ts).
 */
import base from './jest.config.js';

export default {
  ...base,
  testMatch: ['<rootDir>/tests/integration/**/*.itest.ts'],
  globalSetup: '<rootDir>/tests/integration/global-setup.mjs',
  globalTeardown: '<rootDir>/tests/integration/global-teardown.mjs',
  setupFilesAfterEnv: ['<rootDir>/tests/integration/log-capture.ts'],
  maxWorkers: 1,
  testTimeout: 120_000,
  // A suite that fails while building its stack can leave a socket open; CI must not hang on it.
  forceExit: true,
  collectCoverageFrom: undefined,
};
