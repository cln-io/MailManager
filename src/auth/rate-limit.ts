/** Fixed one-minute windows per token subject (in memory; one process). */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private lastSweep = 0;

  constructor(private readonly perMinute: number, private readonly now: () => number = Date.now) {}

  /** Seconds until the window resets when over the limit, else 0. */
  hit(key: string): number {
    if (this.perMinute <= 0) return 0;
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= 60_000) {
      if (t - this.lastSweep >= 60_000) {
        this.lastSweep = t;
        for (const [k, v] of this.windows) if (t - v.start >= 60_000) this.windows.delete(k);
      }
      w = { start: t, count: 0 };
      this.windows.set(key, w);
    }
    w.count++;
    return w.count > this.perMinute ? Math.max(1, Math.ceil((w.start + 60_000 - t) / 1000)) : 0;
  }
}
