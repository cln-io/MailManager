/**
 * Jest setup: test env and log lines captured in memory (tests read them with capturedLogs()).
 * The harness listens on 127.0.0.1 itself (tests/helpers/app.ts) and hands supertest the URL, so no wildcard
 * ephemeral port can collide with another process's 127.0.0.1 port (a macOS pitfall).
 */
import { setLogSink, type LogRecord } from '../src/log.js';

process.env.NODE_ENV = 'test';

const lines: LogRecord[] = [];
(globalThis as { __mmLogs?: LogRecord[] }).__mmLogs = lines;
setLogSink(rec => { lines.push(rec); if (lines.length > 5000) lines.splice(0, lines.length - 5000); });

