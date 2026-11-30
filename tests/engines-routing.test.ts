/**
 * Router improvements for the fast-engine tier: per-route memory (host + first path
 * segment), decay/retry of cheaper engines with back-off, per-engine stats, declared
 * engine gaps, and routing decisions over fixture pages. Plus live tests against a real
 * Obscura binary (skipped when it is not installed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrowser } from '../src/browser.js';
import { CDP_CAPABILITIES } from '../src/engines/cdp.js';
import { CHROMIUM_CAPABILITIES } from '../src/engines/chromium.js';
import { LITE_CAPABILITIES } from '../src/engines/lite.js';
import { ManagedCdpEngine } from '../src/engines/managed.js';
import { explainObscuraError, OBSCURA_CAPABILITIES, OBSCURA_GAPS, obscuraBinary, obscuraSpec } from '../src/engines/obscura.js';
import { EngineCapabilityError } from '../src/errors.js';
import { LIGHTPANDA_CAPABILITIES, lightpandaFactory } from '../src/engines/lightpanda.js';
import { hasChromium } from './helpers.js';
import { Policy } from '../src/policy/policy.js';
import { Router, RouterMemory, gapReasons } from '../src/router.js';
import type { RouterEngine } from '../src/router.js';
import type { PageSignals } from '../src/snapshot/types.js';
import { BROWSER_UA_SUFFIX } from '../src/version.js';
import { memoryIO, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';
import { runCli } from '../src/cli/run.js';

const ENGINES: RouterEngine[] = [
  { name: 'chromium', cost: 20, capabilities: CHROMIUM_CAPABILITIES },
  { name: 'lite', cost: 0, capabilities: LITE_CAPABILITIES },
  { name: 'obscura', cost: 5, capabilities: OBSCURA_CAPABILITIES, gaps: OBSCURA_GAPS },
  { name: 'cdp', cost: 10, capabilities: CDP_CAPABILITIES },
];

const sig = (o: Partial<PageSignals & { jsErrors: number }> = {}): PageSignals & { jsErrors: number } => ({
  title: '',
  htmlBytes: 5000,
  bodyTextLength: 1500,
  scriptCount: 2,
  noscriptTextLength: 0,
  spaRootEmpty: false,
  jsRequiredMessage: false,
  interactiveCount: 10,
  emptyCustomElements: 0,
  emptyDynamicContainers: 0,
  iframeCount: 0,
  jsErrors: 0,
  ...o,
});
const nav = (url: string) => ({ url, finalUrl: url, status: 200, contentType: 'text/html', redirects: [] });

describe('per-route memory', () => {
  it('keys by host + first path segment, so one SPA route does not pin the whole site', () => {
    expect(RouterMemory.key('https://Shop.Test/app/#/cart?x=1')).toBe('shop.test/app');
    expect(RouterMemory.key('https://shop.test/')).toBe('shop.test/');
    expect(RouterMemory.key('https://shop.test:8443/blog/post-1')).toBe('shop.test:8443/blog');
    expect(RouterMemory.key('file:///x')).toBeUndefined();
    const m = new RouterMemory();
    m.set('https://shop.test/app/home', 'chromium', 'spa', 1000);
    expect(m.get('https://shop.test/app/settings', 2000)?.engine).toBe('chromium');
    expect(m.get('https://shop.test/blog/post', 2000)).toBeUndefined();
    expect(m.get('https://shop.test/', 2000)).toBeUndefined();
  });

  it('retries the cheapest engine after the trust window, backing off exponentially per strike', () => {
    const h = 3600_000;
    const m = new RouterMemory(undefined, 100 * h, 1 * h);
    m.set('https://a.test/app', 'chromium', 'spa', 0);
    expect(m.lookup('https://a.test/app', 0.5 * h)?.state).toBe('fresh');
    expect(m.lookup('https://a.test/app', 1.5 * h)?.state).toBe('retry');
    // Re-learned after the retry failed again: 2 strikes → trusted for 2 h.
    m.set('https://a.test/app', 'chromium', 'spa again', 2 * h);
    expect(m.entries()['a.test/app']?.strikes).toBe(2);
    expect(m.lookup('https://a.test/app', 3.5 * h)?.state).toBe('fresh');
    expect(m.lookup('https://a.test/app', 4.5 * h)?.state).toBe('retry');
    expect(m.trustMs(3)).toBe(4 * h);
    expect(m.trustMs(50)).toBe(100 * h); // capped at TTL
    expect(m.lookup('https://a.test/app', 200 * h)).toBeUndefined(); // expired
  });

  it('ignores v1 (whole-host) memory files and writes v2', () => {
    const file = path.join(tmpDir(), 'mem.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, domains: { 'a.test': { engine: 'chromium', reason: 'x', updatedAt: Date.now() } } }));
    const m = new RouterMemory(file);
    expect(m.get('https://a.test/x')).toBeUndefined();
    m.set('https://a.test/x', 'obscura', 'r');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 2, routes: { 'a.test/x': { engine: 'obscura', strikes: 1 } } });
  });
});

describe('router decisions', () => {
  it('orders lite → obscura → cdp → chromium and escalates by capability', () => {
    const r = new Router(ENGINES);
    expect(r.initial('https://a.test/').engine).toBe('lite');
    expect(r.next('lite')).toBe('obscura');
    expect(r.next('obscura')).toBe('cdp');
    expect(r.next('lite', 'pdf')).toBe('obscura');
  });

  it('read-tier engines: acting and uploads skip engines that declare the gap; frameset pages escalate off lite', () => {
    const r = new Router(ENGINES.map((e) => (e.name === 'lite' ? { ...e, gaps: ['frameset' as const] } : e)));
    expect(r.next('lite', 'actions')).toBe('cdp');
    expect(r.next('obscura', 'file-upload')).toBe('cdp');
    expect(r.next('lite', 'js')).toBe('obscura');
    expect(r.gapsOf('obscura')).toContain('actions');
    expect(gapReasons('lite', ['frameset'], sig({ framesets: 1 }))).toEqual(['lite cannot read <frameset> pages']);
    expect(new Router(ENGINES, { engine: 'obscura' }).next('obscura', 'actions')).toBeUndefined();
    // Lightpanda (untested live, fake-binary covered) is a read tier like Obscura.
    expect(lightpandaFactory.gaps).toEqual(expect.arrayContaining(['actions', 'file-upload', 'iframes']));
    const lp = new Router([...ENGINES, { name: 'lightpanda', cost: 6, capabilities: LIGHTPANDA_CAPABILITIES, gaps: lightpandaFactory.gaps }]);
    expect(lp.next('lightpanda', 'actions')).toBe('cdp');
    expect(lp.next('lite', 'js')).toBe('obscura');
  });

  it('turns raw Obscura failures into clear errors that point to chromium', () => {
    const up = explainObscuraError(new Error('page.setInputFiles: ReferenceError: DataTransfer is not defined'), 'upload');
    expect(up).toBeInstanceOf(EngineCapabilityError);
    expect(up).toMatchObject({ capability: 'file-upload' });
    expect(up!.message).toContain('--engine chromium');
    expect(explainObscuraError(new Error('Runtime.evaluate: execution terminated'), 'evaluate')!.message).toMatch(/stopped the page script.*--engine chromium/);
    expect(explainObscuraError(new Error('locator.click: Timeout 15000ms exceeded.'), 'click')!.message).toMatch(/did not complete the click/);
    expect(explainObscuraError(new Error('something else'), 'click')).toBeUndefined();
  });

  it('a retry that succeeds on a cheaper engine drops the remembered heavy engine', () => {
    const m = new RouterMemory(undefined, 1e12, 1);
    m.set('https://a.test/app/1', 'chromium', 'spa', Date.now() - 10);
    const r = new Router(ENGINES, { memory: m });
    const init = r.initial('https://a.test/app/2');
    expect(init).toMatchObject({ engine: 'lite', fromMemory: false });
    expect(init.reason).toMatch(/due for a retry/);
    r.assess(sig(), nav('https://a.test/app/2'), 'lite');
    r.initial('https://a.test/other'); // next navigation finalises the assessment
    expect(m.entries()['a.test/app']).toBeUndefined();
  });

  it('a fresh memory entry is used, and kept when the remembered engine serves it', () => {
    const m = new RouterMemory();
    m.set('https://a.test/app', 'obscura', 'spa');
    const r = new Router(ENGINES, { memory: m });
    expect(r.initial('https://a.test/app/x')).toMatchObject({ engine: 'obscura', fromMemory: true });
    r.assess(sig(), nav('https://a.test/app/x'), 'obscura');
    expect(r.stats().obscura).toMatchObject({ attempts: 1, ok: 1 });
    expect(m.entries()['a.test/app']?.engine).toBe('obscura');
  });

  it('declared gaps make a page broken on that engine only', () => {
    expect(gapReasons('obscura', ['iframes'], sig({ iframeCount: 2 }))).toEqual(['obscura cannot read iframe content (2 iframe(s))']);
    expect(gapReasons('obscura', ['iframes'], sig())).toEqual([]);
    const r = new Router(ENGINES);
    expect(r.assess(sig({ iframeCount: 1 }), nav('https://a.test/f'), 'obscura')).toMatchObject({ broken: true });
    expect(r.assess(sig({ iframeCount: 1 }), nav('https://a.test/f'), 'chromium')).toMatchObject({ broken: false });
    // Non-HTML responses are never judged on gaps.
    expect(r.assess(sig({ iframeCount: 1 }), { ...nav('https://a.test/j'), contentType: 'application/json' }, 'obscura').broken).toBe(false);
  });

  it('records per-engine success stats once per navigation (settle polling counts once)', () => {
    const r = new Router(ENGINES);
    r.initial('https://a.test/spa');
    r.assess(sig({ bodyTextLength: 0, spaRootEmpty: true }), nav('https://a.test/spa'), 'lite');
    r.assess(sig({ bodyTextLength: 0, spaRootEmpty: true }), nav('https://a.test/spa'), 'obscura');
    r.assess(sig({ bodyTextLength: 0, spaRootEmpty: true }), nav('https://a.test/spa'), 'obscura');
    r.assess(sig(), nav('https://a.test/spa'), 'obscura'); // settled
    r.remember('https://a.test/spa', 'obscura', 'lite looked broken');
    r.initial('https://a.test/static');
    r.assess(sig(), nav('https://a.test/static'), 'lite');
    const st = r.stats();
    expect(st.lite).toMatchObject({ attempts: 2, ok: 1, broken: 1, successRate: 0.5 });
    expect(st.obscura).toMatchObject({ attempts: 1, ok: 1, broken: 0, escalatedTo: 1, successRate: 1 });
  });
});

// ------------------------------------------------------------------ live Obscura

const OBSCURA = obscuraBinary();

describe.skipIf(!OBSCURA)('real Obscura engine', { timeout: 120_000 }, () => {
  let srv: FixtureServer;
  beforeAll(async () => {
    srv = await startServer();
  });
  afterAll(async () => {
    await srv.close();
  });

  it('auto routes static pages to lite, JS pages to obscura, iframe pages away from obscura', async () => {
    const b = await createBrowser({ memory: false, policy: { allowPrivateNetwork: true } });
    try {
      expect(b.engineInfo().find((e) => e.name === 'obscura')?.available).toBe(true);
      const p = await b.newPage();
      expect((await p.goto(`${srv.url}/static`)).engine).toBe('lite');
      const spa = await p.goto(`${srv.url}/spa`);
      expect(spa.engine).toBe('obscura');
      expect(spa.decision.attempts.map((a) => a.engine)).toEqual(['lite', 'obscura']);
      expect((await p.snapshot()).text).toContain('Rendered by JS');
      // Obscura is a read tier: the click moves the page to chromium (refs carried over).
      const snap = await p.snapshot({ mode: 'interactive' });
      const btn = Object.values(snap.refs).find((r) => r.name === 'Click me')!;
      await p.click(btn.ref);
      expect(await p.text()).toContain('Clicked!');
      if (hasChromium) expect(p.engine).toBe('chromium');
      // Web components render on obscura.
      expect((await p.goto(`${srv.url}/widget`)).engine).toBe('obscura');
      expect((await p.snapshot()).text).toContain('WIDGET-RENDERED-42');
      // Frames page: lite reads frames itself and is served first.
      expect((await p.goto(`${srv.url}/frames`)).engine).toBe('lite');
      const st = b.router.stats();
      expect(st.obscura?.ok).toBeGreaterThanOrEqual(2);
      await p.close();
    } finally {
      await b.close();
    }
  });

  it('auto mode never acts on Obscura: actions move to chromium with refs preserved; forced Obscura explains its gaps', async () => {
    const auto = await createBrowser({ memory: false, policy: { allowPrivateNetwork: true } });
    try {
      const p = await auto.newPage();
      expect((await p.goto(`${srv.url}/spa`)).engine).toBe('obscura');
      const snap = await p.snapshot({ mode: 'interactive' });
      const name = Object.values(snap.refs).find((r) => r.name === 'Your name')!.ref;
      const btn = Object.values(snap.refs).find((r) => r.name === 'Click me')!.ref;
      // Reading stays on Obscura.
      expect((await p.markdown()).length).toBeGreaterThan(0);
      expect(p.engine).toBe('obscura');
      if (hasChromium) {
        await p.fill(name, 'Asha'); // first action: the page moves, the Obscura refs keep working
        expect(p.engine).toBe('chromium');
        await p.click(btn);
        expect(await p.text()).toContain('Clicked!');
        const moved = p.lastDecision!.attempts.at(-1)!;
        expect(moved).toMatchObject({ engine: 'chromium', outcome: 'ok' });
        expect(moved.reason).toMatch(/read-only engine in auto mode/);
      }
    } finally {
      await auto.close();
    }
    const forced = await createBrowser({ engine: 'obscura', memory: false, policy: { allowPrivateNetwork: true, confirm: async () => true } });
    try {
      const p = await forced.newPage();
      await p.goto(`${srv.url}/hover-frame`);
      const snap = await p.snapshot({ mode: 'interactive' });
      const input = Object.values(snap.refs).find((r) => r.name === 'Frame file')!.ref;
      const err = await p.upload(input, [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineCapabilityError);
      expect((err as Error).message).toMatch(/cannot attach files.*--engine chromium/);
      expect(p.engine).toBe('obscura');
    } finally {
      await forced.close();
    }
  });

  it('a headed browser in auto mode leaves the windowless read tier out', async () => {
    const b = await createBrowser({ headless: false, memory: false });
    try {
      expect(b.engineInfo().find((e) => e.name === 'obscura')).toMatchObject({ available: false, detail: expect.stringMatching(/headless only/) });
      expect(b.router.engines.map((e) => e.name)).not.toContain('obscura');
    } finally {
      await b.close();
    }
    const forced = await createBrowser({ headless: false, engine: 'obscura', memory: false });
    expect(forced.router.engines.map((e) => e.name)).toContain('obscura'); // explicit choice is kept
    await forced.close();
  });

  it('requires the bearer token and sends an honest User-Agent', async () => {
    const e = new ManagedCdpEngine(obscuraSpec);
    try {
      const s = await e.newSession({ policy: new Policy({ allowPrivateNetwork: true }) });
      const port = e.stats().instances[0]!.port;
      // Obscura refuses unauthenticated requests with 401, or by resetting the connection.
      const anon = await fetch(`http://127.0.0.1:${port}/json/version`).then(
        (r) => r.status,
        (err: Error & { cause?: { code?: string } }) => err.cause?.code ?? err.message,
      );
      expect([401, 'ECONNRESET']).toContain(anon);
      await s.goto(`${srv.url}/ua`);
      const ua = await s.text();
      expect(ua).toContain(BROWSER_UA_SUFFIX);
      expect(ua).toContain('Obscura/');
      expect(ua).not.toMatch(/Chrome\//);
      await s.close();
    } finally {
      await e.close();
    }
  });

  it('enforces policy on redirect hops it cannot intercept (landed-URL check + own SSRF block)', async () => {
    const b = await createBrowser({ engine: 'obscura', memory: false, policy: { allowPrivateNetwork: true, blockedHosts: ['localhost'] } });
    try {
      const p = await b.newPage();
      const ok = await p.goto(`${srv.url}/redirect-ok`);
      expect(ok.finalUrl).toBe(`${srv.url}/static`);
      await expect(p.goto(`${srv.url}/redirect-local`)).rejects.toMatchObject({ code: 'POLICY_VIOLATION', rule: 'blocked-host' });
      expect(p.url()).not.toContain('localhost');
    } finally {
      await b.close();
    }
    // Strict policy: the public-mode Obscura process blocks private targets on its own too.
    const strict = await createBrowser({ engine: 'obscura', memory: false, policy: { trustedHosts: [`127.0.0.1:${srv.port}`] } });
    try {
      const p = await strict.newPage();
      await expect(p.goto(`${srv.url}/redirect-private`)).rejects.toThrow();
    } finally {
      await strict.close();
    }
  });

  it('isolates sessions on one warm process and survives a crash', async () => {
    const e = new ManagedCdpEngine(obscuraSpec);
    const policy = new Policy({ allowPrivateNetwork: true });
    try {
      const a = await e.newSession({ policy });
      const b = await e.newSession({ policy });
      await a.goto(`${srv.url}/set-cookie`);
      await b.goto(`${srv.url}/echo-cookie`);
      expect(await b.text()).not.toContain('sid=abc123');
      expect(e.stats().spawned).toBe(1);
      await a.close();
      await b.close();
      const pid = e.stats().instances[0]!.pid!;
      const { spawnSync } = await import('node:child_process');
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
      const t0 = Date.now();
      while (e.stats().instances.length && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50));
      const c = await e.newSession({ policy });
      expect((await c.goto(`${srv.url}/static`)).status).toBe(200);
      expect(e.stats()).toMatchObject({ spawned: 2, crashed: 1 });
      await c.close();
    } finally {
      await e.close();
    }
  });

  it('und scrape shares one warm process across concurrent pages with per-host rate limits', async () => {
    const urls = ['/spa', '/widget', '/dynamic', '/static'].map((p) => `${srv.url}${p}`);
    const io = memoryIO();
    const t0 = Date.now();
    const code = await runCli(['scrape', ...urls, '--engine', 'obscura', '--allow-private-network', '--concurrency', '4', '--rate-limit-ms', '200', '--ignore-robots', '--dump', 'text'], io.io);
    const ms = Date.now() - t0;
    expect(code).toBe(0);
    const recs = io.out.trim().split('\n').map((l) => JSON.parse(l) as { ok: boolean; engine: string });
    expect(recs).toHaveLength(4);
    expect(recs.every((r) => r.ok && r.engine === 'obscura')).toBe(true);
    // Same host, 200 ms minimum interval: at least 3 intervals.
    expect(ms).toBeGreaterThanOrEqual(600);
  });
});
