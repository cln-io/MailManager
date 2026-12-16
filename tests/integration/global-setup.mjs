// The integration run's set-up (jest.integration.config.js): one line when the environment is absent (every suite
// then skips itself: tests/integration/env.ts), else a private file that collects every suite's log lines for the
// privacy scan of global-teardown.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export default function globalSetup() {
  const { env, stdout } = globalThis.process;
  if (!env.MM_IT_IMAP_HOST) {
    stdout.write('\nintegration: MM_IT_IMAP_HOST is not set, every integration suite is SKIPPED (start the server: f=$(scripts/it-up.sh) && env $(cat "$f") npm run test:integration, docs/TESTING.md)\n');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailmanager-it-logs-'));
  env.MM_IT_LOG_FILE = path.join(dir, 'lines.jsonl');
  fs.writeFileSync(env.MM_IT_LOG_FILE, '', { mode: 0o600 });
}
