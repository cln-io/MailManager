// After the WHOLE integration run: no seeded subject, address, folder name, host name, user name or password in
// any captured log line (tests/integration/log-capture.ts). A leak fails the run; the line itself is not printed
// (it would put the leaked value in the CI log), only the term index and the log channel.
import fs from 'node:fs';
import path from 'node:path';

export default function globalTeardown() {
  const { env, stdout } = globalThis.process;
  const file = env.MM_IT_LOG_FILE;
  if (!file) return;
  try {
    const terms = JSON.parse(fs.readFileSync(new globalThis.URL('./privacy-terms.json', import.meta.url), 'utf8')).terms;
    const users = Object.entries(JSON.parse(env.MM_IT_USERS ?? '{}'));
    for (const [user, password] of users) terms.push(user, password, user.split('@')[0]);
    if (env.MM_IT_IMAP_HOST) terms.push(env.MM_IT_IMAP_HOST);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const leaks = [];
    for (const line of lines) {
      const lower = line.toLowerCase();
      terms.forEach((t, i) => { if (lower.includes(String(t).toLowerCase())) leaks.push({ term: i, channel: JSON.parse(line).ch ?? null }); });
    }
    stdout.write(`\nintegration privacy: ${lines.length} log lines of the whole run scanned for ${terms.length} terms, ${leaks.length} leaks\n`);
    if (leaks.length > 0) throw new Error(`integration privacy: seeded data in log lines: ${JSON.stringify(leaks.slice(0, 20))}`);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}
