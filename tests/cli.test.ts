import fs from 'node:fs';
import path from 'node:path';
import { effectiveTimeout, NO_TIMEOUT_MS } from '../src/config.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import { RobotsTxt, VERSION } from '../src/index.js';
import { hasChromium, memoryIO, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

let srv: FixtureServer;
let prevCache: string | undefined;
beforeAll(async () => {
  srv = await startServer();
  prevCache = process.env.UND_CACHE_DIR;
  process.env.UND_CACHE_DIR = tmpDir('und-cli-cache-');
});
afterAll(async () => {
  await srv.close();
  if (prevCache === undefined) delete process.env.UND_CACHE_DIR;
  else process.env.UND_CACHE_DIR = prevCache;
});

const run = async (...args: string[]) => {
  const m = memoryIO();
  const code = await runCli(args, m.io);
  return { code, out: m.out, err: m.err };
};

describe('und CLI', () => {
  it('--version and --help', async () => {
    expect((await run('--version')).out.trim()).toBe(VERSION);
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe(VERSION);
    const h = await run('--help');
    expect(h.code).toBe(0);
    expect(h.out).toContain('und fetch <url>');
    expect((await run('bogus')).code).toBe(2);
    expect((await run('fetch', 'http://x.test', '--dump', 'nope')).err).toContain('--dump must be one of');
  });

  it('fetch --dump markdown (default) with --engine lite', async () => {
    const r = await run('fetch', `${srv.url}/static`, '--engine', 'lite', '--allow-private-network');
    expect(r.code).toBe(0);
    expect(r.out).toContain('# Hello fixture');
  });

  it('fetch --timeout 0 means no limit', async () => {
    const r = await run('fetch', `${srv.url}/static`, '--engine', 'lite', '--allow-private-network', '--timeout', '0', '--dump', 'text');
    expect(r.code).toBe(0);
    expect(r.out).toContain('Hello fixture');
    expect(effectiveTimeout(0)).toBe(NO_TIMEOUT_MS);
    expect(effectiveTimeout(undefined)).toBe(30_000);
    expect(effectiveTimeout(5000)).toBe(5000);
  });

  it('fetch --dump links / text / html / snapshot / json', async () => {
    const base = ['--engine', 'lite', '--allow-private-network'];
    expect((await run('fetch', `${srv.url}/static`, '--dump', 'links', ...base)).out).toContain(`${srv.url}/docs?x=1\tDocs`);
    expect((await run('fetch', `${srv.url}/static`, '--dump', 'text', ...base)).out).toContain('Hello fixture');
    expect((await run('fetch', `${srv.url}/login`, '--dump', 'html', ...base)).out).not.toContain('hunter2-secret');
    const snap = await run('fetch', `${srv.url}/static`, '--dump', 'snapshot', '--mode', 'interactive', ...base);
    expect(snap.out).toContain('mode: interactive');
    expect(snap.out).toMatch(/link "Docs" \[ref=e\d+\]/);
    const json = JSON.parse((await run('fetch', `${srv.url}/static`, '--dump', 'json', ...base)).out) as Record<string, unknown>;
    expect(json).toMatchObject({ status: 200, engine: 'lite', title: 'Static fixture' });
    expect((json.decision as { engine: string }).engine).toBe('lite');
  });

  it('--explain prints the router decision on stderr', async () => {
    const r = await run('fetch', `${srv.url}/static`, '--engine', 'lite', '--allow-private-network', '--explain', '--dump', 'text');
    expect(r.err).toContain('router: served by "lite"');
    expect(r.err).toMatch(/1\. lite\s+ok/);
    expect(r.out).not.toContain('router:');
  });

  it('--output writes to a file', async () => {
    const file = path.join(tmpDir(), 'out.md');
    const r = await run('fetch', `${srv.url}/static`, '--engine', 'lite', '--allow-private-network', '--output', file);
    expect(r.out).toBe('');
    expect(fs.readFileSync(file, 'utf8')).toContain('# Hello fixture');
  });

  it('blocks loopback without --allow-private-network and file:// always', async () => {
    const r = await run('fetch', `${srv.url}/static`, '--engine', 'lite');
    expect(r.code).toBe(3); // exit code 3: blocked by policy
    expect(r.err).toContain('POLICY_VIOLATION');
    expect(r.err).toContain('--allow-private-network');
    const f = await run('fetch', 'file:///etc/passwd', '--engine', 'lite');
    expect(f.code).toBe(3);
    expect(f.err).toMatch(/scheme-denied|not allowed/);
  });

  it('engines lists lite as available', async () => {
    const r = await run('engines', '--json');
    const list = JSON.parse(r.out) as { name: string; available: boolean }[];
    expect(list.find((e) => e.name === 'lite')?.available).toBe(true);
    expect(list.map((e) => e.name)).toEqual(['lite', 'obscura', 'lightpanda', 'cdp', 'chromium']);
  });

  it('scrape respects robots.txt by default and can be told not to', async () => {
    const urls = [`${srv.url}/static`, `${srv.url}/private`, `${srv.url}/private/ok`];
    const r = await run('scrape', ...urls, '--engine', 'lite', '--allow-private-network', '--rate-limit-ms', '0', '--dump', 'text');
    expect(r.code).toBe(0);
    const recs = r.out.trim().split('\n').map((l) => JSON.parse(l) as { url: string; ok: boolean; skipped?: string; data?: string });
    const by = (u: string) => recs.find((x) => x.url === u)!;
    expect(by(urls[0]!)).toMatchObject({ ok: true });
    expect(by(urls[1]!)).toMatchObject({ ok: false, skipped: 'robots' });
    expect(by(urls[2]!)).toMatchObject({ ok: true });
    expect(srv.hits).not.toContain('/private');

    const ign = await run('scrape', urls[1]!, '--engine', 'lite', '--allow-private-network', '--ignore-robots', '--format', 'json', '--dump', 'text');
    expect(ign.err).toContain('--ignore-robots');
    expect((JSON.parse(ign.out) as { ok: boolean; data: string }[])[0]).toMatchObject({ ok: true, data: 'Should not be scraped.' });
  });

  it('scrape applies a per-host rate limit', async () => {
    const t0 = Date.now();
    await run('scrape', `${srv.url}/static`, `${srv.url}/login`, `${srv.url}/inject`, '--engine', 'lite', '--allow-private-network', '--rate-limit-ms', '300', '--concurrency', '3');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
  });

  it.skipIf(!hasChromium)('fetch --eval escalates to a JS engine and --explain shows why', async () => {
    const r = await run('fetch', `${srv.url}/static`, '--allow-private-network', '--eval', 'document.querySelectorAll("a").length', '--explain');
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('4');
    expect(r.err).toContain('evaluate requires capability "js"');
  });

  it.skipIf(!hasChromium)('fetch --screenshot writes a PNG', async () => {
    const file = path.join(tmpDir(), 'shot.png');
    const r = await run('fetch', `${srv.url}/static`, '--allow-private-network', '--screenshot', file, '--dump', 'text');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(file).subarray(1, 4).toString()).toBe('PNG');
  });
});

describe('robots.txt parser', () => {
  it('applies longest match, Allow on ties, wildcards and $', () => {
    const r = RobotsTxt.parse(['User-agent: *', 'Disallow: /private', 'Allow: /private/ok', 'Disallow: /*.pdf$', 'Crawl-delay: 2'].join('\n'));
    expect(r.isAllowed('https://x.test/')).toBe(true);
    expect(r.isAllowed('https://x.test/private/x')).toBe(false);
    expect(r.isAllowed('https://x.test/private/ok/1')).toBe(true);
    expect(r.isAllowed('https://x.test/a/b.pdf')).toBe(false);
    expect(r.isAllowed('https://x.test/a/b.pdf?x')).toBe(true);
    expect(r.crawlDelaySec).toBe(2);
  });
  it('prefers our own user-agent group over *', () => {
    const r = RobotsTxt.parse(['User-agent: *', 'Disallow: /', '', 'User-agent: und-agentic-browser', 'Disallow: /admin'].join('\n'));
    expect(r.isAllowed('https://x.test/page')).toBe(true);
    expect(r.isAllowed('https://x.test/admin')).toBe(false);
  });
  it('empty Disallow allows everything', () => {
    expect(RobotsTxt.parse('User-agent: *\nDisallow:').isAllowed('https://x.test/a')).toBe(true);
  });
});
