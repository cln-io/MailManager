/**
 * The stdout logging controls (src/log.ts, docs/LOGGING.md): LOG_LEVEL_<CHANNEL> over LOG_LEVEL with the audit
 * channel never dropped, LOG_FORMAT=pretty only on a terminal, the slow-operation threshold, and their config parsing.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { readConfig } from '../src/config.js';
import { isSlow, log, prettyLine, setChannelLevels, setLogFormat, setLogLevel, setLogSink, setSlowOpMs, type LogRecord } from '../src/log.js';
import { startHarness } from './helpers/app.js';

afterEach(() => { setChannelLevels({}); setLogLevel('info'); setSlowOpMs(0); setLogFormat('json', false); setLogSink(null); });

const capture = (): LogRecord[] => { const lines: LogRecord[] = []; setLogSink(r => { lines.push(r); }); return lines; };

describe('levels', () => {
  it('a channel level overrides LOG_LEVEL in both directions; audit is never dropped', () => {
    const lines = capture();
    setLogLevel('warn');
    setChannelLevels({ mail: 'debug', api: 'error' });
    log.mail.debug('m1'); log.api.warn('a1'); log.db.info('d1'); log.db.warn('d2'); log.audit.info('au');
    expect(lines.map(l => l.msg)).toEqual(['m1', 'd2', 'au']);
  });

  it('config: LOG_LEVEL_<CHANNEL>, LOG_FORMAT and MAILMANAGER_SLOW_OP_MS; a bad value is an error', () => {
    const c = readConfig({ LOG_LEVEL_MAIL: 'debug', LOG_FORMAT: 'pretty', MAILMANAGER_SLOW_OP_MS: '250' });
    expect(c.logChannelLevels).toEqual({ mail: 'debug' });
    expect(c.logFormat).toBe('pretty');
    expect(c.slowOpMs).toBe(250);
    expect(readConfig({}).slowOpMs).toBe(5000);
    const bad = readConfig({ LOG_LEVEL_API: 'loud', LOG_FORMAT: 'xml', MAILMANAGER_SLOW_OP_MS: '-1' });
    expect(bad.errors.join('\n')).toMatch(/LOG_LEVEL_API/);
    expect(bad.errors.join('\n')).toMatch(/LOG_FORMAT/);
    expect(bad.errors.join('\n')).toMatch(/MAILMANAGER_SLOW_OP_MS/);
  });
});

describe('format', () => {
  it('pretty only on a terminal; the line keeps every field', () => {
    expect(setLogFormat('pretty', false)).toBe('json');
    expect(setLogFormat('pretty', true)).toBe('pretty');
    const l = prettyLine({ t: '2026-12-17T10:11:12.345Z', level: 'warn', ch: 'mail', msg: 'mailbox call failed', account: 'soc', ms: 12, note: 'a b' });
    expect(l).toBe('10:11:12.345 WARN  mail     mailbox call failed  account=soc ms=12 note="a b"');
  });
});

describe('slow operations', () => {
  it('the threshold: 0 is off', () => {
    expect(isSlow(10_000)).toBe(false);
    setSlowOpMs(100);
    expect([isSlow(99), isSlow(100)]).toEqual([false, true]);
  });

  it('a request at or over the threshold is a warn access line with slow: true; mailbox calls too', async () => {
    const h = await startHarness({});
    try {
      const lines = capture();
      setSlowOpMs(1);
      const realNow = Date.now;
      let n = realNow();
      Date.now = () => (n += 5); // every reading 5 ms later: each request and mailbox call "takes" at least 5 ms
      try {
        await request(h.url).get('/api/v1/accounts/soc/folders').set('Authorization', `Bearer ${h.apiKey('read')}`);
      } finally { Date.now = realNow; }
      expect(lines.find(l => l.ch === 'api' && l.msg === 'request')).toMatchObject({ level: 'warn', slow: true });
      expect(lines.find(l => l.ch === 'mail' && l.msg === 'slow mailbox call')).toMatchObject({ level: 'warn', account: 'soc', slow: true });
    } finally { await h.close(); }
  });
});
