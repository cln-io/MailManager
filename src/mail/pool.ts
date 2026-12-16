/**
 * Per-account connection slot and per-call deadline (used only by service.ts).
 *
 * A slot holds at most one open MailBackend for one account and a promise-chain mutex, so calls on one account
 * run one at a time. The backend is opened lazily, reused, replaced when it reports itself unusable or when the
 * account row changed, and closed after `idleCloseMs` without use (an unref'd timer).
 */
import { MailError, type Account } from '../types.js';
import type { MailBackend } from '../types.js';

/** The account fields a connection depends on: when any changes, the open connection is replaced. */
export function connectionStamp(a: Account): string {
  return JSON.stringify([a.host, a.port, a.tls, a.tls_verify, a.username, a.auth_type, a.updated_at]);
}

export class AccountSlot {
  backend: MailBackend | null = null;
  stamp: string | null = null;
  lastUsedAt: number | null = null;
  private chain: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(readonly accountId: string) {}

  /** Runs `fn` after every earlier call on this account has settled; the lock is held until `fn` settles. */
  lock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>(r => { release = r; });
    return prev.then(fn).finally(release);
  }

  connected(): boolean {
    return this.backend !== null && safeUsable(this.backend);
  }

  /** Closes the backend now (never throws). */
  async closeBackend(): Promise<void> {
    const b = this.backend;
    this.backend = null;
    this.stamp = null;
    this.clearIdle();
    if (b) await closeQuietly(b);
  }

  /** Detaches the backend without waiting for its close (used when a deadline fires mid-operation). */
  abandonBackend(b: MailBackend): void {
    if (this.backend === b) { this.backend = null; this.stamp = null; }
    void closeQuietly(b);
  }

  scheduleIdleClose(ms: number, onIdle: () => void): void {
    this.clearIdle();
    if (ms <= 0) return;
    this.idleTimer = setTimeout(onIdle, ms);
    this.idleTimer.unref();
  }

  clearIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }
}

export function safeUsable(b: MailBackend): boolean {
  try { return b.usable(); } catch { return false; }
}

export async function closeQuietly(b: MailBackend): Promise<void> {
  try { await b.close(); } catch { /* a failing close leaves nothing to do */ }
}

/**
 * One call's time budget: `ms`, extendable (a call that has to open a connection gets the connect timeout on
 * top), and the caller's AbortSignal. Both end in MailError('timeout'). `signal` aborts when the deadline fires,
 * so in-flight work can be cut (the service closes the connection).
 */
export class Deadline {
  readonly signal: AbortSignal;
  readonly promise: Promise<never>;
  fired = false;
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private endsAt: number;
  private reject!: (e: MailError) => void;
  private readonly onExternalAbort: () => void;

  constructor(ms: number, private readonly external?: AbortSignal) {
    this.signal = this.controller.signal;
    this.promise = new Promise<never>((_, rej) => { this.reject = rej; });
    this.promise.catch(() => { /* observed by whoever races it */ });
    this.endsAt = Date.now() + ms;
    this.onExternalAbort = () => this.fire(new MailError('timeout', 'The request was cancelled before the mailbox answered.'));
    if (external?.aborted) this.onExternalAbort();
    else {
      external?.addEventListener('abort', this.onExternalAbort, { once: true });
      this.arm();
    }
  }

  private arm(): void {
    if (this.fired) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(new MailError('timeout', 'The mailbox operation timed out.')), Math.max(0, this.endsAt - Date.now()));
    this.timer.unref();
  }

  extend(ms: number): void {
    if (this.fired) return;
    this.endsAt += ms;
    this.arm();
  }

  private fire(e: MailError): void {
    if (this.fired) return;
    this.fired = true;
    if (this.timer) clearTimeout(this.timer);
    this.reject(e);
    this.controller.abort(e);
  }

  throwIfFired(): void {
    if (this.fired) throw this.signal.reason instanceof MailError ? this.signal.reason : new MailError('timeout', 'The mailbox operation timed out.');
  }

  /** Resolves with `p`, or rejects with the timeout first. */
  race<T>(p: Promise<T>): Promise<T> {
    return Promise.race([p, this.promise]);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.external?.removeEventListener('abort', this.onExternalAbort);
  }
}
