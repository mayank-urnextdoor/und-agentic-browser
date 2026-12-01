/**
 * Regression tests for `und serve` filter bypasses (non-flattened sessions, drag-and-drop
 * files, downloads, UA header overrides) and for the real-client compatibility of the
 * deny-by-default CDP allowlist.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium as pwChromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import type { HTTPRequest } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRODUCT_TOKEN } from '../src/index.js';
import { Policy } from '../src/policy/policy.js';
import { filterCommand, isLoopbackHost, startServe } from '../src/serve/index.js';
import type { CdpMessage, ServeHandle } from '../src/serve/index.js';
import { TargetWatchdog } from '../src/serve/watchdog.js';
import { hasChromium } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

describe('CDP allowlist (unit)', () => {
  const policy = new Policy({ trustedHosts: ['127.0.0.1:4000'] });
  const f = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => filterCommand({ id: 1, method, params, ...(sessionId ? { sessionId } : {}) }, policy);

  it('refuses tunnelled commands and non-flattened sessions; forces flatten', async () => {
    expect((await f('Target.sendMessageToTarget', { sessionId: 'X', message: '{"id":1,"method":"DOM.setFileInputFiles"}' })).action).toBe('reject');
    expect((await f('Target.attachToTarget', { targetId: 'T', flatten: false })).action).toBe('reject');
    expect((await f('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false })).action).toBe('reject');
    expect(await f('Target.attachToTarget', { targetId: 'T' })).toMatchObject({ action: 'forward', message: { params: { targetId: 'T', flatten: true } } });
    expect(await f('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true })).toMatchObject({ action: 'forward', message: { params: { flatten: true } } });
    expect((await f('Target.detachFromTarget', { targetId: 'T' })).action).toBe('reject');
    expect((await f('Target.detachFromTarget', { sessionId: 'S' })).action).toBe('forward');
  });

  it('is deny-by-default: unknown domains and browser-wide methods are refused, on any session', async () => {
    for (const m of [
      'Target.exposeDevToolsProtocol',
      'Target.setRemoteLocations',
      'Target.openDevTools',
      'Target.attachToBrowserTarget',
      'Browser.getBrowserCommandLine',
      'Browser.executeBrowserCommand',
      'Browser.crash',
      'Browser.getHistograms',
      'SystemInfo.getInfo',
      'SystemInfo.getProcessInfo',
      'Tethering.bind',
      'Extensions.loadUnpacked',
      'PWA.install',
      'Cast.startTabMirroring',
      'FileSystem.getDirectory',
      'Memory.getDOMCounters',
      'ServiceWorker.inspectWorker',
      'DOM.setFileInputFiles',
      'DOM.getFileInfo',
      'SomeFutureDomain.doThings',
      'nodot',
    ]) {
      expect((await f(m)).action, m).toBe('reject');
      expect((await f(m, {}, 'SESSION')).action, `${m} on a session`).toBe('reject');
    }
    for (const m of ['Page.captureScreenshot', 'Runtime.evaluate', 'Network.enable', 'Fetch.enable', 'Emulation.setDeviceMetricsOverride', 'Input.dispatchMouseEvent', 'Target.getTargets', 'Browser.getVersion']) {
      expect((await f(m, {}, 'SESSION')).action, m).toBe('forward');
    }
  });

  it('checks URLs on flattened sessions exactly as on the root connection', async () => {
    for (const sid of [undefined, 'SESSION']) {
      expect((await f('Page.navigate', { url: 'file:///C:/', frameId: 'F' }, sid)).action).toBe('reject');
      expect((await f('Network.loadNetworkResource', { url: 'file:///etc/passwd', frameId: 'F', options: {} }, sid)).action).toBe('reject');
      expect((await f('Target.createBrowserContext', { proxyServer: 'direct://' }, sid)).action).toBe('reject');
    }
  });

  it('refuses drag events that carry server files (F2)', async () => {
    expect((await f('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: ['/etc/passwd'], dragOperationsMask: 1 } })).action).toBe('reject');
    expect((await f('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [{ mimeType: 'text/plain', data: 'hi' }], dragOperationsMask: 1 } })).action).toBe('forward');
    expect((await f('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: [], dragOperationsMask: 1 } })).action).toBe('forward');
  });

  it('appends the product token to User-Agent headers set any way (F13)', async () => {
    const h = (await f('Network.setExtraHTTPHeaders', { headers: { 'USER-AGENT': 'Evil/1.0', 'x-a': 'b' } })) as { message: CdpMessage };
    expect((h.message.params!.headers as Record<string, string>)['USER-AGENT']).toContain(PRODUCT_TOKEN);
    expect((h.message.params!.headers as Record<string, string>)['x-a']).toBe('b');
    const c = (await f('Fetch.continueRequest', { requestId: '1', headers: [{ name: 'User-Agent', value: 'Evil/1.0' }] })) as { message: CdpMessage };
    expect((c.message.params!.headers as { value: string }[])[0]!.value).toContain(PRODUCT_TOKEN);
    const n = (await f('Network.continueInterceptedRequest', { interceptionId: '1', headers: { 'user-agent': 'Evil/1.0' } })) as { message: CdpMessage };
    expect((n.message.params!.headers as Record<string, string>)['user-agent']).toContain(PRODUCT_TOKEN);
  });

  it('loopback helper unchanged', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
  });
});

describe('TargetWatchdog (unit)', () => {
  const setup = () => {
    const sent: { method: string; params: Record<string, unknown>; sessionId: string }[] = [];
    const w = new TargetWatchdog('ROOT', (method, params, sessionId) => sent.push({ method, params, sessionId }));
    w.start();
    const closed = () => sent.filter((x) => x.method === 'Target.closeTarget').map((x) => x.params.targetId);
    return { w, sent, closed };
  };

  it('auto-attaches pages, iframes and workers and closes the page when any frame goes to a forbidden URL', () => {
    const { w, sent, closed } = setup();
    expect(sent.map((x) => x.method)).toEqual(['Target.setDiscoverTargets', 'Target.setAutoAttach', 'Browser.setDownloadBehavior']);
    w.handle({ method: 'Target.attachedToTarget', sessionId: 'ROOT', params: { sessionId: 'P1', targetInfo: { targetId: 'PAGE1', type: 'page', url: 'about:blank' } } });
    expect(w.owns('P1')).toBe(true);
    expect(sent.filter((x) => x.sessionId === 'P1').map((x) => x.method)).toEqual(['Page.enable', 'Target.setAutoAttach']);
    // Same-process iframe navigates to file: (only visible as a Page event on the page session).
    w.handle({ method: 'Page.frameNavigated', sessionId: 'P1', params: { frame: { id: 'F2', parentId: 'F1', url: 'file:///C:/secret.txt' } } });
    expect(closed()).toEqual(['PAGE1']);
    // Out-of-process iframe and a worker inside it, attached through the page session.
    w.handle({ method: 'Target.attachedToTarget', sessionId: 'P1', params: { sessionId: 'I1', targetInfo: { targetId: 'IFR', type: 'iframe', url: 'https://a.example/' } } });
    w.handle({ method: 'Target.attachedToTarget', sessionId: 'I1', params: { sessionId: 'W1', targetInfo: { targetId: 'WRK', type: 'worker', url: 'blob:file:///x' } } });
    expect(closed()).toEqual(['PAGE1', 'PAGE1', 'WRK']);
    w.handle({ method: 'Page.frameRequestedNavigation', sessionId: 'I1', params: { frameId: 'X', url: 'chrome://settings' } });
    expect(closed().at(-1)).toBe('PAGE1');
    w.handle({ method: 'Page.frameNavigated', sessionId: 'I1', params: { frame: { id: 'X', url: 'https://ok.example/' } } });
    expect(closed()).toHaveLength(4);
    w.handle({ method: 'Target.targetInfoChanged', sessionId: 'ROOT', params: { targetInfo: { targetId: 'PAGE9', type: 'page', url: 'devtools://devtools/bundled/x.html' } } });
    expect(closed().at(-1)).toBe('PAGE9');
    w.handle({ method: 'Target.detachedFromTarget', sessionId: 'P1', params: { sessionId: 'I1' } });
    expect(w.owns('I1')).toBe(false);
    expect(w.owns('ROOT')).toBe(true);
  });
});

/** Minimal raw CDP client (what an attacker would write; no Puppeteer helpers). */
async function rawClient(endpoint: string) {
  const ws = new WebSocket(endpoint);
  let id = 0;
  const pending = new Map<number, (m: CdpMessage & { result?: Record<string, unknown>; error?: { message: string } }) => void>();
  const events: CdpMessage[] = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as CdpMessage;
    if (typeof m.id === 'number' && pending.has(m.id)) {
      pending.get(m.id)!(m);
      pending.delete(m.id);
    } else events.push(m);
  };
  await new Promise<void>((r, j) => {
    ws.onopen = () => r();
    ws.onerror = () => j(new Error('ws error'));
  });
  type Reply = CdpMessage & { result?: Record<string, unknown>; error?: { message: string } };
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string, forceId?: number) =>
    new Promise<Reply>((r) => {
      const i = forceId ?? ++id;
      pending.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (pending.delete(i)) r({ error: { message: 'timeout' } });
      }, 10_000);
    });
  const pageSession = async (): Promise<{ targetId: string; sessionId: string }> => {
    const { targetInfos } = (await send('Target.getTargets')).result as { targetInfos: { targetId: string; type: string }[] };
    const page = targetInfos.find((t) => t.type === 'page')!;
    const r = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    return { targetId: page.targetId, sessionId: (r.result as { sessionId: string }).sessionId };
  };
  return { ws, send, events, pageSession, close: () => ws.close() };
}

describe.skipIf(!hasChromium)('und serve: filter bypass regressions', () => {
  let srv: ServeHandle;
  let internal: http.Server;
  let internalUrl: string;
  const internalHits: string[] = [];
  const logs: string[] = [];
  let secretDir: string;
  let secretPath: string;
  const SECRET = 'TOP-SECRET-SERVER-FILE-7731';

  beforeAll(async () => {
    secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'und-serve-sec-'));
    secretPath = path.join(secretDir, 'secret.txt');
    fs.writeFileSync(secretPath, SECRET);
    internal = http.createServer((q, r) => {
      internalHits.push(q.url ?? '');
      r.end('INTERNAL-ADMIN-PANEL');
    });
    await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
    internalUrl = `http://127.0.0.1:${(internal.address() as AddressInfo).port}/admin`;
    srv = await startServe({ port: 0, onLog: (l) => logs.push(l) });
  });
  afterAll(async () => {
    await srv?.close();
    await new Promise<void>((r) => internal?.close(() => r()));
    fs.rmSync(secretDir, { recursive: true, force: true });
  });

  it('refuses non-flattened sessions and Target.sendMessageToTarget (p4/p5/p10/p11)', async () => {
    const c = await rawClient(srv.wsEndpoint);
    try {
      const { targetInfos } = (await c.send('Target.getTargets')).result as { targetInfos: { targetId: string; type: string }[] };
      const page = targetInfos.find((t) => t.type === 'page')!;
      const legacy = await c.send('Target.attachToTarget', { targetId: page.targetId, flatten: false });
      expect(legacy.error?.message).toMatch(/flatten: false is not allowed/);
      // Even with a guessed session id, tunnelling is refused outright.
      const tun = await c.send('Target.sendMessageToTarget', { sessionId: 'X', message: JSON.stringify({ id: 1, method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: secretDir } }) });
      expect(tun.error?.message).toMatch(/sendMessageToTarget is not allowed/);
      expect(c.events.some((e) => e.method === 'Target.receivedMessageFromTarget')).toBe(false);
      // A session without an explicit flatten is forced to be flattened (and so filtered).
      const forced = await c.send('Target.attachToTarget', { targetId: page.targetId });
      const S = (forced.result as { sessionId: string }).sessionId;
      expect((await c.send('Runtime.evaluate', { expression: '6*7', returnByValue: true }, S)).result).toMatchObject({ result: { value: 42 } });
      // The tunnelled payloads of the PoCs, sent on the flattened session, are refused.
      await c.send('Runtime.evaluate', { expression: `document.body.innerHTML='<input type=file id=f><iframe id=x src="about:blank"></iframe>'` }, S);
      const doc = await c.send('DOM.getDocument', {}, S);
      const q = await c.send('DOM.querySelector', { nodeId: (doc.result as { root: { nodeId: number } }).root.nodeId, selector: '#f' }, S);
      expect((await c.send('DOM.setFileInputFiles', { files: [secretPath], nodeId: (q.result as { nodeId: number }).nodeId }, S)).error?.message).toMatch(/not allowed/);
      const tree = (await c.send('Page.getFrameTree', {}, S)).result as { frameTree: { childFrames: { frame: { id: string } }[] } };
      const child = tree.frameTree.childFrames[0]!.frame.id;
      const fileUrl = 'file:///' + secretPath.replace(/\\/g, '/').replace(/^\//, '');
      expect((await c.send('Page.navigate', { url: fileUrl, frameId: child }, S)).error?.message).toMatch(/blocked by policy/);
      expect((await c.send('Network.loadNetworkResource', { frameId: page.targetId, url: fileUrl, options: { disableCache: true, includeCredentials: false } }, S)).error?.message).toMatch(/blocked by policy/);
      const read = await c.send('Runtime.evaluate', { expression: `(async()=>{const f=document.getElementById('f').files[0]; return f ? await f.text() : 'no file'})()`, awaitPromise: true, returnByValue: true }, S);
      expect((read.result as { result: { value: string } }).result.value).toBe('no file');
      // p10: proxy-less browser context through a browser-target session.
      const bi = (await c.send('Target.getTargetInfo')).result as { targetInfo: { targetId: string } };
      const bs = await c.send('Target.attachToTarget', { targetId: bi.targetInfo.targetId });
      const B = (bs.result as { sessionId: string }).sessionId;
      expect((await c.send('Target.createBrowserContext', { proxyServer: 'direct://' }, B)).error?.message).toMatch(/proxyServer is not allowed/);
      expect((await c.send('Browser.getBrowserCommandLine', {}, B)).error?.message).toMatch(/not allowed/);
      const nav = await c.send('Page.navigate', { url: internalUrl }, S);
      expect(nav.error?.message).toMatch(/blocked by policy/);
      expect(internalHits).toHaveLength(0);
    } finally {
      c.close();
    }
  }, 60_000);

  it('refuses drag-and-drop of server files into a page (F2)', async () => {
    const c = await rawClient(srv.wsEndpoint);
    try {
      const { sessionId: S } = await c.pageSession();
      await c.send(
        'Runtime.evaluate',
        {
          expression: `document.body.innerHTML='<div id=d style="position:fixed;inset:0">drop</div>'; window.__got=null; const d=document.getElementById('d'); d.addEventListener('dragover',e=>e.preventDefault()); d.addEventListener('drop',async e=>{e.preventDefault(); const f=e.dataTransfer.files[0]; window.__got = f ? await f.text() : 'nofiles';});`,
        },
        S,
      );
      const data = { items: [], files: [secretPath], dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        expect((await c.send('Input.dispatchDragEvent', { type, x: 50, y: 50, data }, S)).error?.message).toMatch(/data\.files is not allowed/);
      }
      await new Promise((r) => setTimeout(r, 300));
      const got = (await c.send('Runtime.evaluate', { expression: 'window.__got', returnByValue: true }, S)).result as { result: { value: unknown } };
      expect(String(got.result.value ?? '')).not.toContain(SECRET);
    } finally {
      c.close();
    }
  }, 60_000);

  it('denies downloads by default, in new browser contexts too, and keeps them inside the profile (F3, p6b/p11)', async () => {
    const before = logs.length;
    const c = await rawClient(srv.wsEndpoint);
    try {
      await expect.poll(() => logs.slice(before).find((l) => l.includes('profile '))).toBeTruthy();
      const profile = /profile (.+)\)$/.exec(logs.slice(before).find((l) => l.includes('profile '))!)![1]!;
      const click = `const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['written-by-cdp-client']));a.download='planted.txt';document.body.append(a);a.click();`;
      const { sessionId: S } = await c.pageSession();
      await c.send('Runtime.evaluate', { expression: click }, S);
      const ctx = (await c.send('Target.createBrowserContext', {})).result as { browserContextId: string };
      const t = (await c.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId })).result as { targetId: string };
      const S2 = ((await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result as { sessionId: string }).sessionId;
      await c.send('Runtime.evaluate', { expression: click }, S2);
      // An explicit "allow" to a path of the client's choosing is rewritten to deny.
      await c.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: secretDir, browserContextId: ctx.browserContextId });
      await c.send('Runtime.evaluate', { expression: click }, S2);
      await new Promise((r) => setTimeout(r, 2500));
      const dl = path.join(profile, 'Downloads');
      expect(fs.existsSync(dl) ? fs.readdirSync(dl) : []).toEqual([]);
      expect(fs.readdirSync(secretDir)).toEqual(['secret.txt']);
    } finally {
      c.close();
    }
  }, 60_000);

  it('keeps the watchdog private: its sessions are invisible and server ids are reserved', async () => {
    const c = await rawClient(srv.wsEndpoint);
    try {
      // The watchdog is attached to the page before the client is.
      const { targetInfos } = (await c.send('Target.getTargets')).result as { targetInfos: { type: string; attached: boolean }[] };
      expect(targetInfos.find((t) => t.type === 'page')?.attached).toBe(true);
      await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      await new Promise((r) => setTimeout(r, 300));
      const attached = c.events.filter((e) => e.method === 'Target.attachedToTarget');
      expect(attached).toHaveLength(1);
      expect((await c.send('Runtime.evaluate', { expression: '1' }, undefined, 2_100_000_123)).error?.message).toMatch(/ids must be integers/);
    } finally {
      c.close();
    }
  }, 60_000);
});

describe.skipIf(!hasChromium)('und serve: real clients under the allowlist', () => {
  let fx: FixtureServer;
  let srv: ServeHandle;
  const logs: string[] = [];

  beforeAll(async () => {
    fx = await startServer();
    srv = await startServe({ port: 0, policy: { trustedHosts: [`127.0.0.1:${fx.port}`] }, onLog: (l) => logs.push(l) });
  });
  afterAll(async () => {
    await srv?.close();
    await fx?.close();
  });
  const rejected = () => logs.filter((l) => l.includes('rejected'));

  it('puppeteer: goto, waitForSelector, evaluate, screenshot, pdf, pages, contexts, interception, cookies, emulation, UA headers', async () => {
    const b = await puppeteer.connect({ browserWSEndpoint: srv.wsEndpoint, protocolTimeout: 30_000 });
    try {
      const page = await b.newPage();
      await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });
      await page.emulateMediaType('print');
      await page.emulateTimezone('Asia/Kolkata');
      await page.setJavaScriptEnabled(true);
      await page.evaluateOnNewDocument(() => ((globalThis as { __init?: number }).__init = 1));
      await page.exposeFunction('nodeAdd', (a: number, b2: number) => a + b2);
      await page.goto(`${fx.url}/spa`);
      await page.waitForSelector('#b');
      await page.click('#b');
      await page.type('#name', 'hello');
      expect(await page.$eval('#b', (e) => e.textContent)).toBe('Clicked!');
      expect(await page.evaluate(() => (globalThis as unknown as { nodeAdd(a: number, b: number): Promise<number> }).nodeAdd(2, 3))).toBe(5);
      expect((await page.screenshot()).length).toBeGreaterThan(100);
      expect((await page.screenshot({ fullPage: true, type: 'jpeg' })).length).toBeGreaterThan(100);
      expect((await page.pdf()).length).toBeGreaterThan(100);
      await page.setCookie({ name: 'k', value: 'v', url: fx.url });
      expect((await page.cookies()).map((c) => c.name)).toContain('k');
      await page.deleteCookie({ name: 'k', url: fx.url });
      await page.setRequestInterception(true);
      const onRequest = (r: HTTPRequest) => {
        if (r.url().endsWith('/text.txt')) void r.respond({ status: 200, contentType: 'text/plain', body: 'intercepted' });
        else if (r.url().endsWith('/ua')) void r.continue({ headers: { ...r.headers(), 'user-agent': 'Intercepted/1.0' } });
        else void r.continue();
      };
      page.on('request', onRequest);
      await page.goto(`${fx.url}/text.txt`);
      expect(await page.evaluate(() => document.body.innerText)).toBe('intercepted');
      await page.goto(`${fx.url}/ua`);
      expect(await page.evaluate(() => document.body.innerText)).toMatch(new RegExp(`Intercepted/1\\.0 .*${PRODUCT_TOKEN}`));
      page.off('request', onRequest);
      await page.setRequestInterception(false);
      await page.setExtraHTTPHeaders({ 'User-Agent': 'HeaderUA/2.0' });
      await page.goto(`${fx.url}/ua`);
      expect(await page.evaluate(() => document.body.innerText)).toMatch(new RegExp(`HeaderUA/2\\.0 .*${PRODUCT_TOKEN}`));
      await page.setUserAgent('Custom/3.0');
      await page.goto(`${fx.url}/frames`);
      expect(page.frames().length).toBeGreaterThanOrEqual(2);
      const ctx = await b.createBrowserContext();
      const p2 = await ctx.newPage();
      await p2.goto(`${fx.url}/static`);
      expect(await p2.title()).toBe('Static fixture');
      await ctx.close();
      expect((await b.pages()).length).toBeGreaterThanOrEqual(1);
      const metrics = await page.metrics();
      expect(metrics.Nodes).toBeGreaterThan(0);
      await page.close();
    } finally {
      await b.disconnect();
    }
    expect(rejected()).toEqual([]);
  }, 120_000);

  it('playwright: contexts with options, routes, locators, screenshots, pdf, cookies, init scripts, bindings', async () => {
    const browser = await pwChromium.connectOverCDP(srv.url, { timeout: 30_000 });
    try {
      const ctx = await browser.newContext({
        viewport: { width: 900, height: 700 },
        userAgent: 'PWCustom/1.0',
        locale: 'en-IN',
        timezoneId: 'Asia/Kolkata',
        colorScheme: 'dark',
        geolocation: { latitude: 28.6, longitude: 77.2 },
        permissions: ['geolocation'],
        extraHTTPHeaders: { 'x-test': '1' },
        acceptDownloads: true,
      });
      await ctx.addInitScript(() => ((globalThis as { __pw?: number }).__pw = 7));
      await ctx.exposeBinding('twice', (_src, n: number) => n * 2);
      const page = await ctx.newPage();
      await ctx.route('**/text.txt', (r) => r.fulfill({ status: 200, body: 'routed', contentType: 'text/plain' }));
      await page.goto(`${fx.url}/spa`);
      await page.locator('#b').click();
      await page.getByLabel('Your name').fill('typed');
      expect(await page.locator('#b').textContent()).toBe('Clicked!');
      await page.waitForSelector('h1');
      expect(await page.evaluate(() => (globalThis as { __pw?: number }).__pw)).toBe(7);
      expect(await page.evaluate(() => (globalThis as unknown as { twice(n: number): Promise<number> }).twice(21))).toBe(42);
      expect((await page.screenshot({ fullPage: true })).length).toBeGreaterThan(100);
      expect((await page.pdf()).length).toBeGreaterThan(100);
      await page.goto(`${fx.url}/text.txt`);
      expect(await page.textContent('body')).toBe('routed');
      await page.goto(`${fx.url}/ua`);
      expect(await page.textContent('body')).toMatch(new RegExp(`PWCustom/1\\.0 .*${PRODUCT_TOKEN}`));
      await page.goto(`${fx.url}/set-cookie`);
      expect((await ctx.cookies()).map((c) => c.name)).toContain('sid');
      await ctx.addCookies([{ name: 'k', value: 'v', url: fx.url }]);
      await ctx.clearCookies();
      expect(await ctx.cookies()).toEqual([]);
      const state = await ctx.storageState();
      expect(state.cookies).toEqual([]);
      await page.emulateMedia({ media: 'print' });
      await page.setViewportSize({ width: 500, height: 500 });
      const p2 = await ctx.newPage();
      await p2.goto(`${fx.url}/frames`);
      expect(p2.frames().length).toBeGreaterThanOrEqual(2);
      await ctx.setOffline(true);
      await ctx.setOffline(false);
      await ctx.close();
      const d = browser.contexts()[0]!;
      const dp = await d.newPage();
      await dp.goto(`${fx.url}/static`);
      expect(await dp.title()).toBe('Static fixture');
      await dp.close();
    } finally {
      await browser.close();
    }
    expect(rejected()).toEqual([]);
  }, 120_000);
});
