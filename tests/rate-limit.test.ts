/**
 * Per-host politeness: the crawl delay / rate-limit interval is a guarantee between requests
 * actually sent, not between slot reservations.
 */
import { describe, expect, it } from 'vitest';
import { HostScheduler } from '../src/net/rate-limit.js';
import type { HostRateLimiter } from '../src/net/rate-limit.js';

describe('per-host rate limiting', () => {
  it('the interval runs from when a request finished, so slow starts cannot shrink the gap', async () => {
    let now = 0;
    const s = new HostScheduler({ intervalMs: 300, now: () => now });
    const r1 = await s.acquire('h');
    now = 250; // the first request was only sent (and finished) 250 ms after its slot
    r1();
    const lim: HostRateLimiter = s.limiter;
    // A start-based reservation would allow the next request at t=300 (50 ms after the first was sent).
    const p = s.acquire('h');
    const wait = await Promise.race([p.then(() => 'acquired'), new Promise((r) => setTimeout(() => r('waiting'), 50))]);
    expect(wait).toBe('waiting'); // must wait until 250 + 300
    expect(lim.hostInterval('h')).toBe(300);
    (await p)();
  });
});
