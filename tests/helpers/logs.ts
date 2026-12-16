import type { LogRecord } from '../../src/log.js';

export function capturedLogs(): LogRecord[] {
  return (globalThis as { __mmLogs?: LogRecord[] }).__mmLogs ?? [];
}

export function clearLogs(): void {
  capturedLogs().length = 0;
}

/** Every captured line as one string (for "never logged" assertions). */
export function allLogText(): string {
  return capturedLogs().map(l => JSON.stringify(l)).join('\n');
}
