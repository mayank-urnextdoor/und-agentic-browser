/**
 * Per-host politeness.
 *
 * - `HostRateLimiter`: at most one request start per `intervalMs` per host (raised to the
 *   robots.txt Crawl-delay when that is larger), plus `backoff()` for Retry-After.
 * - `HostScheduler`: the limiter plus a per-host concurrency cap (default 1 in-flight
 *   request per host), so a crawl with high global concurrency never hammers one site.
 *   The interval also runs from the moment a request is released (done), so the gap between
 *   two requests actually sent to a host is never shorter than the interval, however long
 *   the first one took to get going after its slot was reserved (engine start, DNS, TLS).
 * - `parseRetryAfter`: RFC 9110 §10.2.3 (delay-seconds or HTTP-date).
 */
export class HostRateLimiter {
  readonly intervalMs: number;
  private readonly next = new Map<string, number>();
  private readonly overrides = new Map<string, number>();
  private readonly now: () => number;

  constructor(intervalMs = 1000, opts: { now?: () => number } = {}) {
    this.intervalMs = intervalMs;
    this.now = opts.now ?? Date.now;
  }

  /** Raise the interval for one host (e.g. robots.txt Crawl-delay). Never lowers it. */
  setHostInterval(host: string, ms: number): void {
    if (ms > (this.overrides.get(host) ?? this.intervalMs)) this.overrides.set(host, ms);
  }

  hostInterval(host: string): number {
    return this.overrides.get(host) ?? this.intervalMs;
  }

  /** Push the host's next slot to at least `ms` from now (e.g. a 429/503 Retry-After). */
  backoff(host: string, ms: number): void {
    const until = this.now() + Math.max(0, ms);
    if (until > (this.next.get(host) ?? 0)) this.next.set(host, until);
  }

  /**
   * Start the interval again from now: no request to `host` may start before `now + interval`.
   * Called when a request finishes; since it was sent before it finished, the next request
   * is then at least one interval after it was sent, by construction.
   */
  cooldown(host: string): void {
    this.backoff(host, this.hostInterval(host));
  }

  /** Resolves when a request to `host` may start. Reserves the slot atomically. Returns the wait in ms. */
  async acquire(host: string): Promise<number> {
    const now = this.now();
    const at = Math.max(now, this.next.get(host) ?? 0);
    this.next.set(host, at + this.hostInterval(host));
    const wait = at - now;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return wait;
  }
}

export interface HostSchedulerOptions {
  /** Minimum interval between request starts to one host (default 1000 ms). */
  intervalMs?: number;
  /** Maximum in-flight requests per host (default 1). */
  perHostConcurrency?: number;
  now?: () => number;
}

/** Per-host concurrency + rate limit. `acquire` returns a release function. */
export class HostScheduler {
  readonly limiter: HostRateLimiter;
  readonly perHostConcurrency: number;
  private readonly active = new Map<string, number>();
  private readonly waiting = new Map<string, (() => void)[]>();

  constructor(opts: HostSchedulerOptions = {}) {
    this.limiter = new HostRateLimiter(opts.intervalMs ?? 1000, { now: opts.now });
    this.perHostConcurrency = Math.max(1, Math.floor(opts.perHostConcurrency ?? 1));
  }

  inFlight(host: string): number {
    return this.active.get(host) ?? 0;
  }

  private async slot(host: string): Promise<void> {
    if (this.inFlight(host) < this.perHostConcurrency) {
      this.active.set(host, this.inFlight(host) + 1);
      return;
    }
    await new Promise<void>((resolve) => {
      const q = this.waiting.get(host) ?? [];
      q.push(resolve);
      this.waiting.set(host, q);
    });
    // The releaser handed its slot to us without decrementing.
  }

  private release(host: string): void {
    this.limiter.cooldown(host);
    const q = this.waiting.get(host);
    const nextWaiter = q?.shift();
    if (q && !q.length) this.waiting.delete(host);
    if (nextWaiter) nextWaiter();
    else {
      const n = this.inFlight(host) - 1;
      if (n > 0) this.active.set(host, n);
      else this.active.delete(host);
    }
  }

  /** Wait for a concurrency slot, then for the rate limit. Call the returned function when done. */
  async acquire(host: string): Promise<() => void> {
    await this.slot(host);
    try {
      await this.limiter.acquire(host);
    } catch (err) {
      this.release(host);
      throw err;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(host);
    };
  }
}

/**
 * Parse a Retry-After value into milliseconds from `now`. Returns undefined when absent
 * or unparseable. Negative results (dates in the past) become 0.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return undefined;
  return Math.max(0, t - now);
}
