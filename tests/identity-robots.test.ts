import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import { HostScheduler, HostRateLimiter, parseRetryAfter } from '../src/net/rate-limit.js';
import { RobotsCache, RobotsTxt, normaliseRobotsPath } from '../src/net/robots.js';
import { Policy } from '../src/policy/policy.js';
import { memoryIO } from './helpers.js';

const U = (p: string) => `https://example.com${p}`;

describe('RFC 9309 robots.txt parsing', () => {
  it('longest match wins, allow wins ties, empty disallow matches nothing', () => {
    const r = RobotsTxt.parse(`User-agent: *\nDisallow: /a\nAllow: /a/b\nDisallow: /a/b/c\nAllow: /x\nDisallow: /x\nDisallow:\n`);
    expect(r.isAllowed(U('/a'))).toBe(false);
    expect(r.isAllowed(U('/a/b'))).toBe(true);
    expect(r.isAllowed(U('/a/b/c/d'))).toBe(false);
    expect(r.isAllowed(U('/x'))).toBe(true); // tie: allow
    expect(r.isAllowed(U('/zzz'))).toBe(true);
    expect(r.isAllowed(U('/robots.txt'))).toBe(true);
  });

  it('wildcards and $ anchors', () => {
    const r = RobotsTxt.parse(`User-agent: *\nDisallow: /*.pdf$\nDisallow: /private*/secret\nAllow: /private-ok/secret$\nDisallow: /q?*session=\nDisallow: /lit$eral\n`);
    expect(r.isAllowed(U('/docs/a.pdf'))).toBe(false);
    expect(r.isAllowed(U('/docs/a.pdf?x=1'))).toBe(true);
    expect(r.isAllowed(U('/docs/a.pdfx'))).toBe(true);
    expect(r.isAllowed(U('/private-zone/secret/1'))).toBe(false);
    expect(r.isAllowed(U('/private-ok/secret'))).toBe(true);
    expect(r.isAllowed(U('/private-ok/secret/2'))).toBe(false);
    expect(r.isAllowed(U('/q?a=1&session=2'))).toBe(false);
    expect(r.isAllowed(U('/lit$eral'))).toBe(false); // $ not at end is literal
  });

  it('groups: exact product-token match, merged groups, consecutive user-agent lines, fallback to *', () => {
    const txt = `# comment\nUser-agent: und\nDisallow: /und-prefix-should-not-match\n\nUser-agent: Googlebot\nUser-agent: UND-Agentic-Browser/2.0 (+x)\nDisallow: /g\n\nUser-agent: *\nDisallow: /\n\nUser-agent: und-agentic-browser\nDisallow: /merged\nSitemap: https://example.com/sitemap.xml\nCrawl-delay: 3\n`;
    const r = RobotsTxt.parse(txt);
    expect(r.matchedAgent).toBe('und-agentic-browser');
    expect(r.isAllowed(U('/'))).toBe(true);
    expect(r.isAllowed(U('/g/1'))).toBe(false);
    expect(r.isAllowed(U('/merged'))).toBe(false);
    expect(r.isAllowed(U('/und-prefix-should-not-match'))).toBe(true);
    expect(r.crawlDelaySec).toBe(3);
    expect(r.sitemaps).toEqual(['https://example.com/sitemap.xml']);
    const other = RobotsTxt.parse(txt, 'someotherbot');
    expect(other.matchedAgent).toBe('*');
    expect(other.isAllowed(U('/anything'))).toBe(false);
    expect(RobotsTxt.parse('Disallow: /\n').isAllowed(U('/'))).toBe(true); // rule outside any group
  });

  it('BOM, CRLF, odd case, comments and percent-encoding', () => {
    const r = RobotsTxt.parse('﻿USER-AGENT: *\r\ndisALLOW: /caf%c3%a9 # trailing comment\r\nDisallow: /%7Euser\r\nDisallow: /a%2fb\r\n');
    expect(r.isAllowed(U('/café/menu'))).toBe(false);
    expect(r.isAllowed(U('/~user/home'))).toBe(false);
    expect(r.isAllowed(U('/a%2Fb'))).toBe(false);
    expect(r.isAllowed(U('/a/b'))).toBe(true); // encoded slash is not a path separator
    expect(normaliseRobotsPath('/%7e%41%2f')).toBe('/~A%2F');
  });

  it('AI preference signals are parsed and exposed, longest path wins', () => {
    const r = RobotsTxt.parse(`User-Agent: *\nAllow: /\nDisallow: /never/\nContent-Usage: train-ai=n\nContent-Usage: /ai-ok/ train-ai=y\nContent-Signal: search=yes, ai-train=no\n\nUser-Agent: ExampleBot\nContent-Usage: train-ai=y\n`);
    expect(r.aiPreferences(U('/test'))).toEqual({ contentUsage: { 'train-ai': 'n' }, contentSignal: { search: 'yes', 'ai-train': 'no' } });
    expect(r.aiPreferences(U('/ai-ok/test')).contentUsage).toEqual({ 'train-ai': 'y' });
    // Not enforced: crawling is decided by allow/disallow only.
    expect(r.isAllowed(U('/test'))).toBe(true);
    expect(r.isAllowed(U('/never/x'))).toBe(false);
    // Same path, conflicting preferences: most restrictive wins.
    const c = RobotsTxt.parse('User-Agent: *\nContent-Usage: /a train-ai=y, search=y\nContent-Usage: /a train-ai=n\n');
    expect(c.aiPreferences(U('/a/1')).contentUsage).toEqual({ 'train-ai': 'n', search: 'y' });
  });
});

describe('robots.txt fetching and politeness', () => {
  let server: http.Server;
  let base: string;
  let status = 200;
  let body = 'User-agent: *\nDisallow: /blocked\nCrawl-delay: 0.2\n';
  let robotsHits = 0;
  const pageHits: { path: string; at: number }[] = [];
  let tooMany = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const p = req.url ?? '/';
      if (p === '/robots.txt') {
        robotsHits++;
        res.writeHead(status, { 'content-type': 'text/plain' });
        return res.end(body);
      }
      pageHits.push({ path: p, at: Date.now() });
      if (p === '/busy' && tooMany > 0) {
        tooMany--;
        res.writeHead(429, { 'retry-after': '1', 'content-type': 'text/html' });
        return res.end('<html><body><p>slow down please, this is a rate limit page with text</p></body></html>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head><title>${p}</title></head><body><p>Page ${p} with enough words to count as content for the router.</p></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('fetch outcomes: 2xx parse, 4xx allow all, 429/5xx disallow all; cached with TTL', async () => {
    const policy = new Policy({ allowPrivateNetwork: true });
    let now = 0;
    const cache = new RobotsCache(policy, { now: () => now, ttlMs: 1000, errorTtlMs: 100 });
    status = 200;
    expect(await cache.isAllowed(`${base}/blocked`)).toBe(false);
    const hits = robotsHits;
    expect(await cache.isAllowed(`${base}/ok`)).toBe(true);
    expect(robotsHits).toBe(hits); // cached
    now = 2000;
    status = 404;
    expect(await cache.isAllowed(`${base}/blocked`)).toBe(true); // refetched after TTL; 404 = no restrictions
    now = 4000;
    status = 503;
    expect(await cache.isAllowed(`${base}/ok`)).toBe(false);
    now = 4200;
    status = 429;
    expect(await cache.isAllowed(`${base}/ok`)).toBe(false); // error TTL is short, refetched
    status = 200;
  });

  it('und scrape honours robots, crawl-delay, and Retry-After', async () => {
    status = 200;
    body = 'User-agent: *\nDisallow: /blocked\nCrawl-delay: 0.3\nContent-Usage: train-ai=n\n';
    pageHits.length = 0;
    tooMany = 1;
    const m = memoryIO();
    const code = await runCli(['scrape', `${base}/a`, `${base}/b`, `${base}/blocked`, `${base}/busy`, '--engine', 'lite', '--allow-private-network', '--rate-limit-ms', '10', '--concurrency', '4', '--dump', 'text'], m.io);
    expect(code).toBe(0);
    const recs = m.out.trim().split('\n').map((l) => JSON.parse(l) as { url: string; ok: boolean; skipped?: string; retries?: number; aiPreferences?: { contentUsage: Record<string, string> } });
    const by = (p: string) => recs.find((r) => r.url === `${base}${p}`)!;
    expect(by('/blocked').skipped).toBe('robots');
    expect(by('/a').ok).toBe(true);
    expect(by('/a').aiPreferences?.contentUsage).toEqual({ 'train-ai': 'n' });
    expect(by('/busy')).toMatchObject({ ok: true, retries: 1 });
    expect(pageHits.map((h) => h.path)).not.toContain('/blocked');
    // One host, per-host concurrency 1, crawl-delay 300 ms between request starts.
    const times = pageHits.map((h) => h.at).sort((x, y) => x - y);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(250);
    // The retry waited for Retry-After (1 s).
    const busy = pageHits.filter((h) => h.path === '/busy');
    expect(busy).toHaveLength(2);
    expect(busy[1]!.at - busy[0]!.at).toBeGreaterThanOrEqual(950);
  }, 30_000);
});

describe('rate limiting primitives', () => {
  it('parseRetryAfter: seconds and HTTP-date', () => {
    expect(parseRetryAfter('5')).toBe(5000);
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Wed, 31 Dec 2025 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  it('HostRateLimiter spaces starts per host and backs off', async () => {
    let now = 0;
    const l = new HostRateLimiter(100, { now: () => now });
    expect(await l.acquire('a')).toBe(0);
    l.setHostInterval('a', 50); // never lowers
    expect(l.hostInterval('a')).toBe(100);
    l.backoff('b', 0);
    expect(await l.acquire('b')).toBe(0);
    now = 1000;
    l.backoff('c', 30);
    const t0 = Date.now();
    await l.acquire('c');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
  });

  it('HostScheduler caps in-flight requests per host', async () => {
    const s = new HostScheduler({ intervalMs: 0, perHostConcurrency: 2 });
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const release = await s.acquire('h');
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        release();
      }),
    );
    expect(peak).toBe(2);
    expect(s.inFlight('h')).toBe(0);
  });
});
