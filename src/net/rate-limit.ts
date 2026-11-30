/**
 * Per-host politeness: at most one request start per `intervalMs` per host
 * (raised to the robots.txt Crawl-delay when that is larger).
 */
export class HostRateLimiter {
  readonly intervalMs: number;
  private readonly next = new Map<string, number>();
  private readonly overrides = new Map<string, number>();

  constructor(intervalMs = 1000) {
    this.intervalMs = intervalMs;
  }

  /** Raise the interval for one host (e.g. robots.txt Crawl-delay). */
  setHostInterval(host: string, ms: number): void {
    if (ms > (this.overrides.get(host) ?? this.intervalMs)) this.overrides.set(host, ms);
  }

  /** Resolves when a request to `host` may start. Reserves the slot atomically. */
  async acquire(host: string): Promise<number> {
    const now = Date.now();
    const interval = this.overrides.get(host) ?? this.intervalMs;
    const at = Math.max(now, this.next.get(host) ?? 0);
    this.next.set(host, at + interval);
    const wait = at - now;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return wait;
  }
}
