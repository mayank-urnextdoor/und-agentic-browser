/**
 * `und serve` QA regressions: --scope-read stops link clicks, script navigations, popups and
 * iframes (not only CDP Page.navigate), --allow-origin likewise for top-level documents; a
 * refused Fetch.continueRequest fails the request instead of leaving it paused; denied
 * downloads are audited; refusing DOM.setFileInputFiles points to setInputFiles.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium as pwChromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import type { Browser as PptrBrowser } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryAuditLog, Policy } from '../src/index.js';
import { filterCommand, startServe } from '../src/serve/index.js';
import type { ServeHandle } from '../src/serve/index.js';
import { hasChromium } from './helpers.js';

const TOKEN = 'qa-serve-token-0123456789';

interface Site {
  url: string;
  hits: string[];
  close(): Promise<void>;
}

async function site(pages: (base: string) => Record<string, string>): Promise<Site> {
  const hits: string[] = [];
  let routes: Record<string, string> = {};
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    hits.push(p);
    if (p === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="file.bin"' });
      return res.end(Buffer.alloc(64));
    }
    const body = routes[p];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body ?? '<html><body>missing</body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  routes = pages(url);
  return {
    url,
    hits,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

describe('serve CDP filter messages', () => {
  it('DOM.setFileInputFiles refusal suggests setInputFiles with file contents', async () => {
    const r = await filterCommand({ id: 1, method: 'DOM.setFileInputFiles', params: { files: ['/etc/passwd'] } }, new Policy());
    expect(r.action).toBe('reject');
    expect(r.action === 'reject' && r.reason).toMatch(/setInputFiles/);
  });
});

describe.skipIf(!hasChromium)('und serve --scope-read without --strict-scope', () => {
  let outside: Site;
  let inside: Site;
  let srv: ServeHandle;
  const audit = new MemoryAuditLog();
  const open: PptrBrowser[] = [];

  beforeAll(async () => {
    outside = await site(() => ({ '/': '<html><head><title>Outside</title></head><body>OUTSIDE</body></html>' }));
    inside = await site((base) => ({
      '/': `<html><head><title>Inside</title></head><body>
        <a id="out" href="${outside.url}/">leave</a>
        <a id="in" href="${base}/two">stay</a>
        <a id="dl" href="${base}/file.bin" download>download</a>
        <img src="${outside.url}/pixel.png">
      </body></html>`,
      '/two': '<html><head><title>Two</title></head><body>TWO</body></html>',
      '/frame': `<html><head><title>Frame host</title></head><body><iframe src="${outside.url}/"></iframe></body></html>`,
    }));
    srv = await startServe({
      port: 0,
      token: TOKEN,
      policy: { allowPrivateNetwork: true, scope: { read: [inside.url], subresources: 'any' }, audit },
    });
  });
  afterAll(async () => {
    for (const b of open) await b.disconnect().catch(() => undefined);
    await srv?.close();
    await inside?.close();
    await outside?.close();
  });

  const connect = async () => {
    const b = await puppeteer.connect({ browserWSEndpoint: `${srv.wsEndpoint}?token=${TOKEN}`, protocolTimeout: 20_000 });
    open.push(b);
    return b;
  };
  const outsideDocs = () => outside.hits.filter((h) => h === '/');

  it('puppeteer: link clicks, location changes and popups outside the scope are refused; in-scope ones work', async () => {
    const b = await connect();
    const page = await b.newPage();
    await page.goto(`${inside.url}/`);
    // Sub-resources outside the scope still load without --strict-scope.
    await page.waitForNetworkIdle({ idleTime: 200 }).catch(() => undefined);
    expect(outside.hits).toContain('/pixel.png');
    const before = outsideDocs().length;
    const [clickNav] = await Promise.allSettled([page.waitForNavigation({ timeout: 10_000 }), page.click('#out')]);
    expect(clickNav.status === 'rejected' || page.url() !== `${outside.url}/`).toBe(true);
    expect(await page.title()).not.toBe('Outside');
    await page.evaluate((u) => {
      location.href = u;
    }, `${outside.url}/`);
    await new Promise((r) => setTimeout(r, 1000));
    expect(page.url()).not.toBe(`${outside.url}/`);
    await page.goto(`${inside.url}/`);
    await page.evaluate((u) => void window.open(u), `${outside.url}/`);
    await new Promise((r) => setTimeout(r, 1500));
    expect(outsideDocs().length).toBe(before);
    // The popup took the foreground (a background tab runs no animation frames, so clicks would wait).
    for (const p of await b.pages()) if (p !== page) await p.close().catch(() => undefined);
    await page.bringToFront();
    // In scope: fine.
    await Promise.all([page.waitForNavigation(), page.click('#in')]);
    expect(await page.title()).toBe('Two');
    expect(audit.entries.some((e) => e.outcome === 'blocked' && e.rules?.includes('read-scope') && e.destination === `${outside.url}/`)).toBe(true);
    await b.disconnect();
  });

  it('iframes outside the read scope are refused too', async () => {
    const b = await connect();
    const page = await b.newPage();
    const before = outsideDocs().length;
    await page.goto(`${inside.url}/frame`);
    await new Promise((r) => setTimeout(r, 800));
    expect(outsideDocs().length).toBe(before);
    await b.disconnect();
  });

  it('playwright connectOverCDP: a link click outside the scope fails with ERR_BLOCKED_BY_CLIENT', async () => {
    const browser = await pwChromium.connectOverCDP(srv.url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const page = await ctx.newPage();
      await page.goto(`${inside.url}/`);
      const nav = page.waitForEvent('requestfailed', { timeout: 10_000 });
      await page.click('#out');
      const failed = await nav;
      expect(failed.url()).toBe(`${outside.url}/`);
      expect(failed.failure()?.errorText).toContain('ERR_BLOCKED_BY_CLIENT');
      expect(await page.title()).not.toBe('Outside');
    } finally {
      await browser.close();
    }
  });

  it('a refused Fetch.continueRequest fails the paused request instead of hanging it', async () => {
    const b = await connect();
    const page = await b.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().endsWith('/two')) void req.continue({ url: 'file:///etc/passwd' }).catch(() => undefined);
      else void req.continue().catch(() => undefined);
    });
    await page.goto(`${inside.url}/`);
    const t0 = Date.now();
    const err = await page.goto(`${inside.url}/two`, { timeout: 15_000 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toMatch(/timeout/i);
    expect(Date.now() - t0).toBeLessThan(10_000);
    await b.disconnect();
  });

  it('downloads are denied and audited', async () => {
    const b = await connect();
    const page = await b.newPage();
    await page.goto(`${inside.url}/`);
    await page.click('#dl');
    for (let i = 0; i < 40 && !audit.entries.some((e) => e.action === 'download'); i++) await new Promise((r) => setTimeout(r, 100));
    const d = audit.entries.find((e) => e.action === 'download');
    expect(d).toMatchObject({ outcome: 'denied', destination: `${inside.url}/file.bin` });
    expect(d?.rules).toContain('downloads-disabled');
    await b.disconnect();
  });
});

describe.skipIf(!hasChromium)('und serve --allow-origin applies to every top-level navigation', () => {
  let a: Site;
  let other: Site;
  let srv: ServeHandle;

  beforeAll(async () => {
    other = await site(() => ({ '/': '<html><head><title>Other</title></head><body>OTHER</body></html>' }));
    a = await site(() => ({ '/': `<html><head><title>A</title></head><body><a id="go" href="${other.url}/">go</a></body></html>` }));
    srv = await startServe({ port: 0, token: TOKEN, policy: { allowPrivateNetwork: true, allowedOrigins: [a.url] } });
  });
  afterAll(async () => {
    await srv?.close();
    await a?.close();
    await other?.close();
  });

  it('a link click to a non-allowed origin is refused', async () => {
    const b = await puppeteer.connect({ browserWSEndpoint: `${srv.wsEndpoint}?token=${TOKEN}`, protocolTimeout: 20_000 });
    try {
      const page = await b.newPage();
      await page.goto(`${a.url}/`);
      await Promise.allSettled([page.waitForNavigation({ timeout: 5000 }), page.click('#go')]);
      expect(await page.title()).not.toBe('Other');
      expect(other.hits.filter((h) => h === '/')).toHaveLength(0);
    } finally {
      await b.disconnect();
    }
  });
});
