import { afterEach, describe, expect, it } from '@jest/globals';
import { log, type LogRecord } from '../../src/log.js';
import { getLogRing, installLogRing, LogRing, uninstallLogRing } from '../../src/diagnose/ring.js';
import { hostToken, safeCapabilities, variableNames } from '../../src/diagnose/redact.js';

const rec = (level: LogRecord['level'], ch: LogRecord['ch'], t: string, msg = 'm', extra: Record<string, unknown> = {}): LogRecord => ({ t, level, ch, msg, ...extra });

describe('LogRing', () => {
  it('keeps at most maxLines, oldest dropped, sequence numbers increase', () => {
    const r = new LogRing(3);
    for (let i = 0; i < 5; i++) r.push(rec('info', 'app', `2026-12-16T10:00:0${i}.000Z`, `line ${i}`));
    const q = r.query();
    expect(q.lines.map(l => l.msg)).toEqual(['line 2', 'line 3', 'line 4']);
    expect(q.lines.map(l => l.seq)).toEqual([3, 4, 5]);
    expect(r.stats()).toMatchObject({ lines: 3, dropped: 2, last_seq: 5, max_lines: 3 });
  });

  it('filters by level, channel, since, after and limit', () => {
    const r = new LogRing(100);
    r.push(rec('debug', 'app', '2026-12-16T10:00:00.000Z'));
    r.push(rec('info', 'mail', '2026-12-16T10:00:01.000Z'));
    r.push(rec('warn', 'mail', '2026-12-16T10:00:02.000Z'));
    r.push(rec('error', 'api', '2026-12-16T10:00:03.000Z'));
    expect(r.query({ level: 'warn' }).lines.map(l => l.level)).toEqual(['warn', 'error']);
    expect(r.query({ ch: 'mail' }).lines.map(l => l.seq)).toEqual([2, 3]);
    expect(r.query({ since: '2026-12-16T10:00:02.000Z' }).lines.map(l => l.seq)).toEqual([3, 4]);
    expect(r.query({ after: 2 }).lines.map(l => l.seq)).toEqual([3, 4]);
    expect(r.query({ limit: 2 }).lines.map(l => l.seq)).toEqual([3, 4]);
    const page = r.query({ after: 0, limit: 2 });
    expect(page.lines.map(l => l.seq)).toEqual([1, 2]);
    expect(page.truncated).toBe(true);
    expect(page.last_seq).toBe(2); // a follower resumes after the last line it got
  });

  it('caps the limit at 1000 and cuts oversized lines to their fixed fields', () => {
    const r = new LogRing(5000);
    for (let i = 0; i < 1500; i++) r.push(rec('info', 'app', '2026-12-16T10:00:00.000Z'));
    expect(r.query({ limit: 5000 }).lines).toHaveLength(1000);
    r.push(rec('info', 'app', '2026-12-16T10:00:00.000Z', 'big', { blob: 'x'.repeat(20000) }));
    const last = r.query({ limit: 1 }).lines[0];
    expect(last.line_cut).toBe(true);
    expect(last.blob).toBeUndefined();
  });
});

describe('installLogRing', () => {
  afterEach(() => uninstallLogRing());

  it('collects emitted log lines and is idempotent', () => {
    const ring = installLogRing(50)!;
    expect(installLogRing(10)).toBe(ring);
    expect(getLogRing()).toBe(ring);
    log.mail.warn('mailbox unavailable', { account: 'soc', code: 'timeout' });
    const lines = ring.query({ ch: 'mail' }).lines;
    expect(lines.at(-1)).toMatchObject({ level: 'warn', ch: 'mail', msg: 'mailbox unavailable', account: 'soc' });
  });

  it('size 0 means off', () => {
    expect(installLogRing(0)).toBeNull();
    expect(getLogRing()).toBeNull();
  });

  it('clamps a size to 100..50000 (default 2000)', () => {
    expect(installLogRing()!.stats().max_lines).toBe(2000);
    uninstallLogRing();
    expect(installLogRing(5)!.stats().max_lines).toBe(100);
    uninstallLogRing();
    expect(installLogRing(99_999_999)!.stats().max_lines).toBe(50_000);
  });
});

describe('redact', () => {
  it('hostToken is host-<8 hex>, stable per host, case-insensitive, and not a plain hash', async () => {
    const t = hostToken('imap.one.example.test');
    expect(t).toMatch(/^host-[0-9a-f]{8}$/);
    expect(hostToken('IMAP.ONE.example.test')).toBe(t);
    expect(hostToken('imap.two.example.test')).not.toBe(t);
    const { createHash } = await import('node:crypto');
    expect(t.slice(5)).not.toBe(createHash('sha256').update('imap.one.example.test').digest('hex').slice(0, 8));
  });

  it('variableNames keeps only variable names of problem lines', () => {
    expect(variableNames(['MAILMANAGER_OIDC_ISSUER is not a URL: https://x.example.test', 'PORT out of range: 99999'])).toEqual(['MAILMANAGER_OIDC_ISSUER', 'PORT']);
  });

  it('safeCapabilities drops anything that is not a capability atom', () => {
    expect(safeCapabilities(['IMAP4rev1', 'AUTH=PLAIN', 'X-host.example.test', 'Passw0rd', 'AUTH=SECRETVALUE', 'APPENDLIMIT=35651584', 'has space', 'a'.repeat(60), 7, '\u001b[31m'])).toEqual(['IMAP4REV1', 'AUTH=PLAIN', 'APPENDLIMIT=35651584']);
    expect(safeCapabilities('IMAP4rev1')).toEqual([]);
  });
});
