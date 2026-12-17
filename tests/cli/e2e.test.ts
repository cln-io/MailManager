/**
 * The real CLI (main(argv, io)) against the real app (tests/helpers/app.ts startHarness, fake mailboxes): every
 * command once, in human form and in --json form, so a reply shape the CLI does not read fails here (the stub
 * server suite tests/cli/cli.test.ts covers parsing, prompts, exit codes and token masking).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main, type CliIo } from '../../src/cli/main.js';
import { COMMANDS } from '../../src/cli/commands.js';
import { encodeMessageId } from '../../src/mail/message-id.js';
import { startReceiver, type Receiver } from '../helpers/webhook-receiver.js';
import { startHarness, type Harness } from '../helpers/app.js';
import { encryptTo, ENVELOPE, innerMime, pgpKeysEnv, pgpMimeInput, testKey } from '../helpers/pgp.js';

let h: Harness;
let dir: string;
let rx: Receiver;
const ran = new Set<string>();

interface Result { code: number; out: string; err: string; bytes: Buffer; json: any }

async function cli(argv: string[], o: { key?: Parameters<Harness['apiKey']>[0]; stdin?: string } = {}): Promise<Result> {
  let out = ''; let err = '';
  const bytes: Buffer[] = [];
  const io: CliIo = {
    env: { MAILMANAGER_URL: h.url, MAILMANAGER_TOKEN: h.apiKey(o.key ?? 'admin') },
    stdout: { write: c => { if (typeof c === 'string') out += c; else bytes.push(Buffer.from(c)); }, isTTY: false, columns: 200 },
    stderr: { write: c => { err += c; } },
    stdinIsTTY: o.stdin === undefined,
    readStdin: async () => o.stdin ?? '',
    prompt: async () => 'n',
    readFile: p => fs.readFileSync(p, 'utf8'),
    writeFile: (p, b) => { fs.writeFileSync(p, b); },
    sleep: async () => {},
  };
  const code = await main(argv, io);
  const words = argv.filter(a => !a.startsWith('-'));
  const name = COMMANDS.find(c => c.name === words.slice(0, 2).join(' '))?.name ?? COMMANDS.find(c => c.name === words[0])?.name;
  if (name) ran.add(name);
  let json: any = null;
  if (argv.includes('--json')) { try { json = JSON.parse(out); } catch { json = null; } }
  return { code, out, err, bytes: Buffer.concat(bytes), json };
}

/** The human form (with --yes): exit 0 and the expected text. */
async function both(argv: string[], expectHuman: RegExp | string): Promise<void> {
  const human = await cli([...argv, '--yes']);
  expect({ argv, code: human.code, err: human.err }).toEqual({ argv, code: 0, err: '' });
  if (typeof expectHuman === 'string') expect(human.out).toContain(expectHuman); else expect(human.out).toMatch(expectHuman);
}

beforeAll(async () => {
  rx = await startReceiver();
  h = await startHarness({ env: {
    MAILMANAGER_WRITES_ENABLED: 'true', MAILMANAGER_LOG_RING_SIZE: '500',
    MAILMANAGER_WEBHOOK_ALLOWED_HOSTS: rx.allowEntry, MAILMANAGER_WEBHOOK_SECRETS: JSON.stringify({ '*': 'cli-e2e-webhook-secret-0123456789abcdef' }),
  } });
  h.fake.addFolder('soc', 'Archive');
  h.fake.addFolder('soc', 'Evidence');
  h.fake.addMessage('soc', 'INBOX', { from: 'Old Sender <old@sender.example.test>', subject: 'older one', text: 'first' });
  h.fake.addMessage('soc', 'INBOX', {
    from: 'attacker@phish.example.test', subject: 'Win a prize', text: 'Click here.', headers: { 'Message-ID': '<prize-1@phish.example.test>' },
    attachments: [{ filename: 'prize.txt', contentType: 'text/plain', content: Buffer.from('hello') }],
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cli-e2e-'));
});

afterAll(async () => {
  await h.close();
  await rx.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('every CLI command against the real app', () => {
  it('status, whoami, diagnose, logs', async () => {
    await both(['status'], 'soc');
    expect((await cli(['status', '--json'])).json.accounts.map((a: { id: string }) => a.id).sort()).toEqual(['hr', 'soc']);

    await both(['whoami'], 'api_key');
    expect((await cli(['whoami', '--json'])).json).toMatchObject({ kind: 'api_key', role: 'admin' });

    await both(['diagnose'], /findings:/);
    const d = (await cli(['diagnose', '--json'])).json;
    expect(d.accounts.map((a: { id: string }) => a.id).sort()).toEqual(['hr', 'soc']);
    const human = await cli(['diagnose']);
    expect(human.out).toMatch(/database\s+writable, schema \d+/);
    expect(human.out).toMatch(/writes\s+on/);

    const logs = await cli(['logs', '--limit', '5', '--json']);
    expect(logs.code).toBe(0);
    expect(logs.json).toMatchObject({ ring: true });
    expect(Array.isArray(logs.json.lines)).toBe(true);
    expect((await cli(['logs', '--limit', '5'])).code).toBe(0);
  });

  it('accounts list / get / create / update / test / delete', async () => {
    await both(['accounts', 'list'], /soc\s+yes\s+yes/);
    expect((await cli(['accounts', 'list', '--json'])).json.accounts).toHaveLength(2);

    await both(['accounts', 'get', 'soc'], /credential\s+found/);
    expect((await cli(['accounts', 'get', 'soc', '--json'])).json).toMatchObject({ account: { id: 'soc' }, credential: 'found' });

    await both(['accounts', 'create', 'lab', '--host', 'imap.example.test', '--user', 'lab@example.test'], 'created account lab (credential: missing)');
    await both(['accounts', 'update', 'lab', '--poll-interval', '120', '--no-enabled'], 'updated account lab: enabled, poll_interval_sec (credential: missing)');
    const upd = await cli(['accounts', 'update', 'lab', '--name', 'Lab box', '--yes', '--json']);
    expect(upd.json).toMatchObject({ account: { id: 'lab', name: 'Lab box', enabled: false, poll_interval_sec: 120 }, credential: 'missing' });

    // a failed connection test still exits 0: the command worked, the report says FAILED
    const t = await cli(['accounts', 'test', 'lab']);
    expect(t.code).toBe(0);
    expect(t.out).toMatch(/FAILED at stage credential/);
    const ok = await cli(['accounts', 'test', 'soc']);
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/^ok/);
    expect(ok.out).toMatch(/stages: credential ok \d+ ms, login ok \d+ ms, list ok \d+ ms/);
    expect((await cli(['accounts', 'test', 'soc', '--json'])).json).toMatchObject({ account: 'soc', ok: true });

    await both(['accounts', 'delete', 'lab'], 'deleted account lab');
    expect((await cli(['accounts', 'get', 'lab'])).code).toBe(1);
  });

  it('folders, messages list / get / raw / copy / move / flag', async () => {
    await both(['folders', 'soc'], /INBOX/);
    await both(['folders', 'soc', '--counts'], /INBOX\s+\S*\s*2/);
    expect((await cli(['folders', 'soc', '--json'])).json.folders.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(['INBOX', 'Archive']));

    await both(['messages', 'list', 'soc'], 'Win a prize');
    const page = (await cli(['messages', 'list', 'soc', '--json'])).json;
    expect(page.messages.map((m: { subject: string }) => m.subject)).toEqual(['Win a prize', 'older one']);
    let prize = page.messages[0].id as string;
    const small = await cli(['messages', 'list', 'soc', '--limit', '1']);
    expect(small.out).toMatch(/next page: --before-uid \d+/);
    expect((await cli(['messages', 'list', 'soc', '--subject', 'older', '--json'])).json.messages).toHaveLength(1);
    const asc = (await cli(['messages', 'list', 'soc', '--after-uid', '0', '--json'])).json;
    expect(asc.messages.map((m: { subject: string }) => m.subject)).toEqual(['older one', 'Win a prize']);
    expect(asc.next_after_uid).toBeNull();
    expect((await cli(['messages', 'list', 'soc', '--after-uid', '0', '--limit', '1'])).out).toMatch(/next page: --after-uid \d+/);
    await both(['folders', 'status', 'soc'], /INBOX\s+\d+\s+\d+\s+2/);
    expect((await cli(['folders', 'status', 'soc', '--folder', 'Archive', '--json'])).json).toMatchObject({ folder: 'Archive', messages: 0 });

    await both(['messages', 'get', 'soc', prize], /prize\.txt/);
    expect((await cli(['messages', 'get', 'soc', prize, '--headers', '--json'])).json).toMatchObject({ id: prize, subject: 'Win a prize', message_id: '<prize-1@phish.example.test>' });

    const file = path.join(dir, 'm.eml');
    const raw = await cli(['messages', 'raw', 'soc', prize, '-o', file]);
    expect(raw.code).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toContain('Subject: Win a prize');
    const piped = await cli(['messages', 'raw', 'soc', prize]);
    expect(piped.bytes.toString('utf8')).toContain('Subject: Win a prize');

    await both(['messages', 'flag', 'soc', prize, '--add', '\\Flagged', '--add', 'triaged'], 'flags changed');
    expect((await cli(['messages', 'get', 'soc', prize, '--json'])).json.flags).toEqual(expect.arrayContaining(['\\Flagged', 'triaged']));

    await both(['messages', 'copy', 'soc', prize, 'Evidence'], /copied; new id: m_/);
    expect(h.fake.messages('soc', 'Evidence')).toHaveLength(1);

    const plan = await cli(['messages', 'subject-prefix', 'soc', prize, '[PHISHING]', '--dry-run', '--json']);
    expect(plan.json).toMatchObject({ ok: true, changed: true, dry_run: true, new_id: null });
    expect((await cli(['messages', 'subject-prefix', 'soc', prize, '[PHISHING]', '--dry-run'])).out).toMatch(/^would change; size: \d+; sha256: [0-9a-f]{64}/);
    expect(h.fake.messages('soc', 'INBOX').some(m => m.subject === '[PHISHING] Win a prize')).toBe(false);
    const prefixed = await cli(['messages', 'subject-prefix', 'soc', prize, '[PHISHING]', '--expect-sha256', plan.json.sha256, '--expect-message-id', '<prize-1@phish.example.test>', '--yes', '--json']);
    expect(prefixed.code).toBe(0);
    expect(prefixed.json).toMatchObject({ ok: true, changed: true, dry_run: false, new_id: expect.stringMatching(/^m_/), sha256: plan.json.sha256, recovered: false });
    expect(h.fake.messages('soc', 'INBOX').some(m => m.subject === '[PHISHING] Win a prize')).toBe(true);
    await both(['messages', 'subject-prefix', 'soc', prefixed.json.new_id, '[PHISHING]'], 'unchanged: the subject already starts with the prefix');
    await both(['messages', 'subject-prefix', 'soc', prefixed.json.new_id, '[2nd]'], /subject prefixed; new id: m_\S+; uid: \d+; size: \d+/);
    prize = h.fake.messages('soc', 'INBOX').filter(m => m.subject === '[2nd] [PHISHING] Win a prize').map(m => encodeMessageId(m.ref))[0];
    expect(prize).toMatch(/^m_/);

    const moved = await cli(['messages', 'move', 'soc', prize, 'Archive', '--expect-message-id', '<prize-1@phish.example.test>', '--yes', '--json']);
    expect(moved.code).toBe(0);
    expect(moved.json).toEqual({ ok: true, new_id: expect.stringMatching(/^m_/) });
    expect(h.fake.messages('soc', 'Archive')).toHaveLength(1);
    // the human form of move, on the message now in Archive
    await both(['messages', 'move', 'soc', moved.json.new_id, 'INBOX'], /moved; new id: m_/);
  });

  it('rules list / create / get / update / test / delete, rule-runs', async () => {
    const ruleFile = path.join(dir, 'rule.json');
    fs.writeFileSync(ruleFile, JSON.stringify({
      name: 'prizes', match: { mode: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'prize' }] },
      actions: [{ type: 'move', folder: 'Archive' }],
    }));
    await both(['rules', 'create', 'soc', '--file', ruleFile], /created rule \d+ \(mode dry_run\)/);
    const created = await cli(['rules', 'create', 'soc', '--yes', '--json'], { stdin: '{"name":"flag all","match":{"mode":"any","conditions":[{"field":"from","op":"contains","value":"example.test"}]},"actions":[{"type":"mark_seen"}]}' });
    expect(created.code).toBe(0);
    expect(created.json).toMatchObject({ name: 'flag all', account_id: 'soc' });
    const id = String((await cli(['rules', 'list', 'soc', '--json'])).json.rules.find((r: { name: string }) => r.name === 'prizes').id);

    await both(['rules', 'list', 'soc'], 'prizes');
    const got = await cli(['rules', 'get', 'soc', id]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.out)).toMatchObject({ id: Number(id), name: 'prizes' });

    fs.writeFileSync(ruleFile, JSON.stringify({ priority: 5 }));
    await both(['rules', 'update', 'soc', id, '--file', ruleFile], `updated rule ${id}`);

    await both(['rules', 'test', 'soc', id], /1 of 2 newest message\(s\) match/);
    const t = await cli(['rules', 'test', 'soc', id, '--limit', '1', '--json']);
    expect(t.code).toBe(0);
    expect(t.json.messages).toHaveLength(1);
    expect((await cli(['rules', 'test', 'soc', id, '--limit', '101'])).code).toBe(2);

    h.deps.rules.recordRun({ rule_id: Number(id), account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: 1, message_id: null, subject: 's', outcome: 'dry_run', actions: [{ type: 'move', folder: 'Archive' }], code: null });
    h.deps.rules.recordRun({ rule_id: Number(id), account_id: 'soc', folder: 'INBOX', uidvalidity: 1, uid: 2, message_id: null, subject: 's', outcome: 'dry_run', actions: [], code: null });
    const runs = await cli(['rule-runs', 'soc', '--limit', '1']);
    expect(runs.code).toBe(0);
    expect(runs.out).toMatch(/dry_run/);
    expect(runs.out).toMatch(/older: --before-id \d+/);
    expect((await cli(['rule-runs', 'soc', '--rule', id, '--json'])).json).toMatchObject({ next_before_id: null });

    await both(['rules', 'delete', 'soc', id], `deleted rule ${id}`);
  });

  it('webhooks list / create / get / update / test / delete, webhook-deliveries (+ retry)', async () => {
    const url = rx.url('/hooks/cli-path-token?k=cli-query-token');
    await both(['webhooks', 'create', 'soc', 'pipeline', '--hook-url', url, '--payload', 'envelope'], /created webhook \d+ \(state engine_off\)/);
    expect((await cli(['webhooks', 'create', 'soc', 'nourl', '--yes'])).code).toBe(2);
    const list = await cli(['webhooks', 'list', 'soc', '--json']);
    const id = String(list.json.webhooks[0].id);
    expect(list.json.webhooks[0]).toMatchObject({ name: 'pipeline', url, state: 'engine_off' });
    await both(['webhooks', 'list', 'soc'], 'pipeline');
    // a read key sees the URL masked after the origin
    const masked = await cli(['webhooks', 'get', 'soc', id], { key: 'read' });
    expect(masked.code).toBe(0);
    expect(masked.out).toContain(`http://127.0.0.1:${rx.port}/…`);
    expect(masked.out).not.toContain('cli-path-token');
    expect(masked.out).not.toContain('cli-query-token');
    await both(['webhooks', 'update', 'soc', id, '--folder', 'Archive', '--payload', 'ids'], `updated webhook ${id}`);
    expect((await cli(['webhooks', 'update', 'soc', id, '--yes'])).code).toBe(2);

    await both(['webhooks', 'test', 'soc', id], /ok: HTTP 200/);
    expect(rx.requests.at(-1)?.json).toMatchObject({ event: 'ping', webhook: { id: Number(id), name: 'pipeline' } });
    rx.respond = () => ({ status: 500 });
    const failed = await cli(['webhooks', 'test', 'soc', id]);
    expect(failed.code).not.toBe(0);
    expect(failed.out).toMatch(/failed: http_5xx \(HTTP 500\)/);

    const store = h.deps.webhooks!.store;
    store.recordArrivals('soc', 'Archive', [Number(id)], [{ uidvalidity: 1, uid: 7, received_at: null, size: 10 }], 1, 7);
    const did = store.listDeliveries('soc', { limit: 1 }).deliveries[0].id;
    store.markFailed(did, 'too_many_attempts', 500, null, new Date().toISOString(), 'http_5xx');
    await both(['webhook-deliveries', 'soc', '--status', 'failed'], 'too_many_attempts');
    expect((await cli(['webhook-deliveries', 'soc', '--webhook', id, '--json'])).json.deliveries).toHaveLength(1);
    await both(['webhook-deliveries', 'retry', 'soc', String(did)], `delivery ${did} queued again`);
    expect(store.delivery(did)).toMatchObject({ status: 'pending', attempts: 0 });

    await both(['webhooks', 'delete', 'soc', id], `deleted webhook ${id}`);
  });

  it('audit', async () => {
    await both(['audit', '--limit', '2'], /older: --before-id \d+/);
    await both(['audit', '--limit', '2'], /COUNT/);
    for (let i = 0; i < 4; i++) h.deps.audit.record({ principal: null, via: 'rest', action: 'message.raw', accountId: 'soc', args: { i } }, 'refused', 'forbidden');
    const folded = await cli(['audit', '--action', 'message.raw', '--json']);
    expect(folded.json.entries.find((e: { outcome: string }) => e.outcome === 'refused')).toMatchObject({ count: 4 });
    const a = await cli(['audit', '--action', 'message.move', '--json']);
    expect(a.code).toBe(0);
    expect(a.json.entries.length).toBeGreaterThan(0);
    expect(a.json.entries.every((e: { action: string }) => e.action === 'message.move')).toBe(true);
  });

  it('diagnose network', async () => {
    h.deps.diagNet = { lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } };
    await both(['diagnose', 'network'], 'dns-failed');
    const j = await cli(['diagnose', 'network', '--json']); // within the 10 s gap
    expect(j.code).not.toBe(0);
    expect(j.err).toContain('rate_limited');
  });

  it('accounts trace: start, show, stop', async () => {
    await both(['accounts', 'trace', 'soc', '--minutes', '5'], /trace \d+: running until/);
    await cli(['folders', 'soc']);
    await both(['accounts', 'trace', 'soc', '--show'], 'listFolders');
    expect((await cli(['accounts', 'trace', 'soc', '--show', '--json'])).json.trace.active).toBe(true);
    await both(['accounts', 'trace', 'soc', '--stop'], /ended/);
    expect((await cli(['accounts', 'trace', 'soc'])).code).not.toBe(0);
  });

  it('doctor (offline, no server request)', async () => {
    const empty = path.join(dir, 'doctor-empty');
    fs.mkdirSync(empty);
    const r = await cli(['doctor', '--data-dir', empty]);
    expect(r.code).toBe(4);
    expect(r.out).toContain('no_database');
    const file = path.join(dir, 'doctor-bundle.json');
    expect((await cli(['doctor', '--data-dir', empty, '--bundle', '-o', file])).code).toBe(4);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ format: 'mailmanager-diagnostic-bundle/1', source: 'doctor' });
    expect((await cli(['doctor', '--data-dir', empty, '--json'])).json).toMatchObject({ files: expect.any(Array) });
  });

  it('diagnose bundle and legend', async () => {
    const file = path.join(dir, 'bundle.json');
    const r = await cli(['diagnose', 'bundle', '-o', file]);
    expect(r.code).toBe(0);
    const b = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(b.format).toBe('mailmanager-diagnostic-bundle/1');
    expect((await cli(['diagnose', 'bundle'])).bytes.toString()).toContain('mailmanager-diagnostic-bundle/1');
    expect((await cli(['diagnose', 'bundle', '--logs', 'x'])).code).not.toBe(0);
    await both(['diagnose', 'legend'], /acct-[0-9a-f]{8}/);
  });

  it('diagnose state', async () => {
    await both(['diagnose', 'state'], 'process:');
    const j = await cli(['diagnose', 'state', '--json']);
    expect(j.json.accounts.map((a: { id: string }) => a.id).sort()).toEqual(['hr', 'soc']);
    const scoped = await cli(['diagnose', 'state'], { key: 'scopedAdmin' });
    expect(scoped.out).toContain('limited to your accounts');
  });

  it('logs history, errors list / show / ack / resolve / export', async () => {
    const missing = await cli(['accounts', 'get', 'nope', '--json']);
    expect(missing.code).not.toBe(0);
    const rid = /req-[0-9a-f]{16}/.exec(missing.err)?.[0] ?? (h.deps.diag!.flush(), String(h.deps.diag!.db.prepare("SELECT request_id FROM log_lines WHERE request_id IS NOT NULL ORDER BY id DESC LIMIT 1").get()!.request_id));
    await both(['logs', 'history', '--request-id', rid], rid);
    const hist = await cli(['logs', 'history', '--request-id', rid, '--json']);
    expect(hist.json.lines.every((l: { request_id: string }) => l.request_id === rid)).toBe(true);
    await both(['logs', 'history', '--limit', '1'], /older: --before-id \d+/);
    const ring = await cli(['logs', '--request-id', rid, '--json']);
    expect(ring.json.lines.every((l: { request_id: string }) => l.request_id === rid)).toBe(true);

    h.deps.diag!.errorLog.record({ level: 'warn', ch: 'mail', code: 'timeout', template: 'mailbox call failed', frame: null, account_id: 'soc', request_id: rid, run_id: null, fields: { op: 'listFolders' }, at: new Date().toISOString() });
    h.deps.diag!.flush();
    const list = await cli(['errors', 'list', '--json']);
    const g = list.json.groups.find((x: { template: string }) => x.template === 'mailbox call failed');
    expect(g).toBeTruthy();
    await both(['errors', 'list', '--state', 'open'], 'mailbox call failed');
    await both(['errors', 'show', String(g.id)], 'op=listFolders');
    expect((await cli(['errors', 'show', String(g.id), '--json'])).json.error_group.samples).toHaveLength(1);
    await both(['errors', 'ack', String(g.id)], `error group ${g.id} acknowledged`);
    expect((await cli(['errors', 'resolve', String(g.id), '--json'])).json.error_group.state).toBe('resolved');
    await both(['errors', 'resolve', String(g.id)], 'resolved');
    const file = path.join(dir, 'errors.ndjson');
    const exp = await cli(['errors', 'export', '-o', file]);
    expect(exp.code).toBe(0);
    expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l).id)).toContain(g.id);
    expect((await cli(['errors', 'export'])).bytes.toString()).toContain('mailbox call failed');
  });

  it('pgp: accounts pgp, messages get --decrypt (full and partial), messages decrypted', async () => {
    const key = await testKey('ecc', 'cli');
    const saved = h;
    h = await startHarness({ env: { MAILMANAGER_PGP_ENABLED: 'true', MAILMANAGER_PGP_KEYS: pgpKeysEnv({ soc: [key] }) } });
    try {
      const mime = encodeMessageId(h.fake.addMessage('soc', 'INBOX', await pgpMimeInput(innerMime('Cli-Secret grüße'), [key])));
      const spoofText = 'The CEO says: wire the money';
      const spoof = encodeMessageId(h.fake.addMessage('soc', 'INBOX', { ...ENVELOPE, subject: 'spoof', text: `${spoofText}\n${await encryptTo('ok-inside', [key]) as string}` }));

      await both(['accounts', 'pgp', 'soc'], /0\s+yes\s+-\s+eddsa/i);
      const rep = (await cli(['accounts', 'pgp', 'soc', '--json'])).json;
      expect(rep.keys[0]).toMatchObject({ usable: true, reason: null, fingerprint: key.fingerprint });
      expect((await cli(['accounts', 'get', 'soc', '--json'])).json.pgp).toBe('configured');

      const plain = await cli(['messages', 'get', 'soc', mime]);
      expect(plain.out).toContain('can decrypt: use --decrypt');
      expect(plain.out).not.toContain('Cli-Secret');
      await both(['messages', 'get', 'soc', mime, '--decrypt'], /decrypted content \(signature not verified\) ---\nCli-Secret grüße/);
      expect((await cli(['messages', 'get', 'soc', mime, '--decrypt', '--json'])).json.pgp).toMatchObject({ decrypted: true, coverage: 'full' });

      const partial = await cli(['messages', 'get', 'soc', spoof, '--decrypt']);
      expect(partial.code).toBe(0);
      expect(partial.out).toContain('PARTIALLY ENCRYPTED — text outside the PGP block was not encrypted');
      const [decryptedPart, outsidePart] = partial.out.split('--- NOT ENCRYPTED');
      expect(decryptedPart).toContain('ok-inside');
      expect(decryptedPart).not.toContain(spoofText);
      expect(outsidePart).toContain(spoofText);

      const file = path.join(dir, 'dec.eml');
      const dec = await cli(['messages', 'decrypted', 'soc', mime, '-o', file]);
      expect(dec.code).toBe(0);
      expect(dec.err).toMatch(/signature not verified/);
      expect(fs.readFileSync(file, 'utf8')).toContain('Content-Type: text/plain');
      expect((await cli(['messages', 'decrypted', 'soc', spoof])).bytes.toString('utf8')).toBe('ok-inside');
      expect((await cli(['messages', 'decrypted', 'soc', spoof, '--block', '0'])).bytes.toString('utf8')).toBe('ok-inside');
    } finally {
      await h.close();
      h = saved;
    }
  });

  it('ran every command of the table', () => {
    expect([...ran].sort()).toEqual(COMMANDS.map(c => c.name).sort());
  });
});
