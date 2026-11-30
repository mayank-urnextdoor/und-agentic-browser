import http from 'node:http';
import { chromium as pwChromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import type { Browser as PptrBrowser } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRODUCT_TOKEN } from '../src/index.js';
import { Policy } from '../src/policy/policy.js';
import { filterCommand, isLoopbackHost, startServe } from '../src/serve/index.js';
import type { ServeHandle } from '../src/serve/index.js';
import { hasChromium } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

const TOKEN = 'test-token-0123456789abcdef';

describe('CDP filter (unit)', () => {
  const policy = new Policy({ trustedHosts: ['127.0.0.1:4000'] });
  const f = (method: string, params: Record<string, unknown> = {}) => filterCommand({ id: 1, method, params }, policy);

  it('rejects dangerous methods and denied URLs', async () => {
    for (const m of ['DOM.setFileInputFiles', 'Target.exposeDevToolsProtocol', 'Browser.getBrowserCommandLine', 'Tethering.bind', 'Extensions.loadUnpacked', 'Browser.crash', 'SystemInfo.getProcessInfo']) {
      expect((await f(m)).action, m).toBe('reject');
    }
    expect((await f('Page.navigate', { url: 'file:///etc/passwd' })).action).toBe('reject');
    expect((await f('Page.navigate', { url: 'http://169.254.169.254/' })).action).toBe('reject');
    expect((await f('Page.navigate', { url: 'http://127.0.0.1:4001/' })).action).toBe('reject');
    expect((await f('Page.navigate', { url: 'http://127.0.0.1:4000/' })).action).toBe('forward');
    expect((await f('Target.createTarget', { url: 'chrome://settings' })).action).toBe('reject');
    expect((await f('Target.createTarget', { url: 'about:blank' })).action).toBe('forward');
    expect((await f('Network.loadNetworkResource', { url: 'file:///C:/Windows/win.ini' })).action).toBe('reject');
    expect((await f('Fetch.continueRequest', { requestId: '1', url: 'http://10.0.0.1/' })).action).toBe('reject');
    expect((await f('Fetch.continueRequest', { requestId: '1' })).action).toBe('forward');
    expect((await f('Target.createBrowserContext', { proxyServer: 'direct://' })).action).toBe('reject');
    expect((await f('Target.createBrowserContext', {})).action).toBe('forward');
  });

  it('rewrites downloads to deny and keeps our UA token', async () => {
    const d = await f('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/etc', browserContextId: 'X', eventsEnabled: true });
    expect(d).toMatchObject({ action: 'forward', message: { params: { behavior: 'deny', browserContextId: 'X', eventsEnabled: true } } });
    expect(JSON.stringify(d)).not.toContain('/etc');
    const ua = await f('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 Chrome/150' });
    expect((ua as unknown as { message: { params: { userAgent: string } } }).message.params.userAgent).toContain(PRODUCT_TOKEN);
    expect(await f('Emulation.setUserAgentOverride', { userAgent: '' })).toMatchObject({ action: 'forward', message: { params: { userAgent: '' } } });
  });

  it('loopback detection', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('192.168.1.2')).toBe(false);
  });

  it('refuses a non-loopback bind without a token (before launching anything)', async () => {
    await expect(startServe({ host: '0.0.0.0', port: 0 })).rejects.toThrow(/without a token/);
    await expect(startServe({ host: '127.0.0.1', port: 0, token: 'short' })).rejects.toThrow(/at least 16/);
  });
});

describe.skipIf(!hasChromium)('und serve with real clients', () => {
  let allowed: FixtureServer;
  let denied: FixtureServer;
  let srv: ServeHandle;
  const logs: string[] = [];
  const open: PptrBrowser[] = [];

  beforeAll(async () => {
    allowed = await startServer();
    denied = await startServer();
    srv = await startServe({
      port: 0,
      token: TOKEN,
      maxSessions: 3,
      policy: { trustedHosts: [`127.0.0.1:${allowed.port}`] },
      onLog: (l) => logs.push(l),
    });
  });
  afterAll(async () => {
    for (const b of open) await b.disconnect().catch(() => undefined);
    await srv?.close();
    await allowed?.close();
    await denied?.close();
  });

  const connect = async (token: string | null = TOKEN) => {
    const b = await puppeteer.connect({ browserWSEndpoint: srv.wsEndpoint + (token ? `?token=${token}` : ''), protocolTimeout: 20_000 });
    open.push(b);
    return b;
  };

  it('requires the token (HTTP and WebSocket)', async () => {
    await expect(connect(null)).rejects.toThrow();
    await expect(connect('wrong-token-wrong-token')).rejects.toThrow();
    const noTok = await fetch(`${srv.url}/json/version`);
    expect(noTok.status).toBe(401);
    const ok = await fetch(`${srv.url}/json/version`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.status).toBe(200);
    const info = (await ok.json()) as { webSocketDebuggerUrl: string; 'User-Agent': string };
    expect(info.webSocketDebuggerUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser$/);
    expect(info['User-Agent']).toContain(PRODUCT_TOKEN);
    expect((await fetch(`${srv.url}/healthz`)).status).toBe(200);
  });

  it('refuses WebSocket upgrades from web pages (Origin) and foreign Host headers', async () => {
    const tryUpgrade = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const req = http.request(`${srv.url}/devtools/browser?token=${TOKEN}`, {
          headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
        });
        req.on('response', (res) => resolve(res.statusCode ?? 0));
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 101);
        });
        req.on('error', () => resolve(-1));
        req.end();
      });
    expect(await tryUpgrade({ origin: 'https://evil.example' })).toBe(403);
    expect(await tryUpgrade({ host: 'rebind.evil.example' })).toBe(403);
  });

  it('puppeteer: navigates allowed URLs, policy blocks denied ones at CDP and network level', async () => {
    const b = await connect();
    const page = await b.newPage();
    await page.goto(`${allowed.url}/static`);
    expect(await page.title()).toBe('Static fixture');
    await expect(page.goto(`${denied.url}/static`)).rejects.toThrow(/blocked by policy/);
    await expect(page.goto('file:///etc/passwd')).rejects.toThrow(/blocked by policy|scheme/);
    // Sub-resource from an allowed page to a denied host: stopped by the proxy.
    const r = await page.evaluate(async (u) => {
      try {
        await fetch(u, { mode: 'no-cors' });
        return 'sent';
      } catch {
        return 'failed';
      }
    }, `${denied.url}/static`);
    expect(['sent', 'failed']).toContain(r);
    expect(denied.hits).toHaveLength(0);
    // Honest UA on the wire.
    await page.goto(`${allowed.url}/ua`);
    expect(await page.evaluate(() => document.body.innerText)).toContain(PRODUCT_TOKEN);
    // Dangerous methods are refused.
    const cdp = await b.target().createCDPSession();
    await expect(cdp.send('Browser.getBrowserCommandLine')).rejects.toThrow(/not allowed by und serve/);
    await expect(cdp.send('Target.createTarget', { url: 'file:///C:/' })).rejects.toThrow(/blocked by policy/);
    const pageCdp = await page.createCDPSession();
    const { root } = await pageCdp.send('DOM.getDocument');
    await expect(pageCdp.send('DOM.setFileInputFiles', { files: ['/etc/passwd'], nodeId: root.nodeId })).rejects.toThrow(/not allowed/);
    await b.disconnect();
  });

  it('isolates connections (fresh browser per connection)', async () => {
    const a = await connect();
    const pa = await a.newPage();
    await pa.goto(`${allowed.url}/set-cookie`);
    expect((await pa.cookies()).map((c) => c.name)).toContain('sid');
    const b = await connect();
    const pb = await b.newPage();
    await pb.goto(`${allowed.url}/echo-cookie`);
    expect(await pb.$eval('#c', (e) => e.textContent)).toBe('cookie=');
    const urlsB = (await b.pages()).map((p) => p.url());
    expect(urlsB.some((u) => u.includes('/set-cookie'))).toBe(false);
    await a.disconnect();
    await b.disconnect();
  });

  it('playwright connectOverCDP with a bearer header', async () => {
    const browser = await pwChromium.connectOverCDP(srv.url, { headers: { authorization: `Bearer ${TOKEN}` }, timeout: 20_000 });
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const page = await ctx.newPage();
      await page.goto(`${allowed.url}/static`);
      expect(await page.title()).toBe('Static fixture');
      await expect(page.goto(`${denied.url}/static`)).rejects.toThrow(/blocked by policy/);
      // A fresh context works too (Target.createBrowserContext without proxy params).
      const ctx2 = await browser.newContext();
      const p2 = await ctx2.newPage();
      await p2.goto(`${allowed.url}/static`);
      expect(await p2.title()).toBe('Static fixture');
      await ctx2.close();
    } finally {
      await browser.close();
    }
    expect(denied.hits).toHaveLength(0);
  });

  it('enforces max sessions', async () => {
    const bs = [await connect(), await connect(), await connect()];
    await expect(connect()).rejects.toThrow();
    for (const b of bs) await b.disconnect();
    // Slots free up once the sessions close.
    await expect.poll(() => srv.sessionCount(), { timeout: 10_000 }).toBe(0);
  });
});

describe.skipIf(!hasChromium)('und serve lifecycle', () => {
  it('closes idle sessions and shuts down gracefully', async () => {
    const srv = await startServe({ port: 0, idleTimeoutMs: 1500 });
    try {
      const b = await puppeteer.connect({ browserWSEndpoint: srv.wsEndpoint });
      const gone = new Promise<void>((r) => b.once('disconnected', () => r()));
      await gone;
      expect(srv.sessionCount()).toBe(0);
      const b2 = await puppeteer.connect({ browserWSEndpoint: srv.wsEndpoint });
      const gone2 = new Promise<void>((r) => b2.once('disconnected', () => r()));
      await srv.close();
      await gone2;
      expect(srv.sessionCount()).toBe(0);
    } finally {
      await srv.close();
    }
  }, 120_000); // several browser launches; slow on loaded CI machines
});
