/**
 * Integration runs log at debug, and every suite appends the log lines it captured (tests/setup.ts sink) to the
 * run's log file (MM_IT_LOG_FILE, made by global-setup.mjs). global-teardown.mjs scans the WHOLE run's lines for
 * seeded subjects, addresses, folder names, the host and the passwords (privacy-terms.json + the environment).
 */
import { afterAll } from '@jest/globals';
import fs from 'node:fs';
import { setLogLevel } from '../../src/log.js';
import { capturedLogs } from '../helpers/logs.js';

setLogLevel('debug');

afterAll(() => {
  const file = process.env.MM_IT_LOG_FILE;
  if (!file) return;
  const lines = capturedLogs().map(l => JSON.stringify(l));
  if (lines.length > 0) fs.appendFileSync(file, `${lines.join('\n')}\n`);
});
