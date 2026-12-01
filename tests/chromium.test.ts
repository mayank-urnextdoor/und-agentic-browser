import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium as pw } from 'playwright-core';
import type { Browser } from 'playwright-core';
import { BROWSER_UA_SUFFIX, chromiumFactory, cdpFactory, createBrowser, Policy } from '../src/advanced.js';
import type { Engine, Session } from '../src/advanced.js';
import { hasChromium } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

// This suite tests the lite -> cdp -> chromium chain; keep locally installed fast engines out of it.
process.env.UND_DISABLE_ENGINES ??= 'obscura,lightpanda';

describe.skipIf(!hasChromium)('chromium engine', () => {
  let srv: FixtureServer;
  let engine: Engine;
  const policy = new Policy({ allowPrivateNetwork: true });
  const open = (): Promise<Session> => engine.newSession({ policy });

  beforeAll(async () => {
    srv = await startServer();
    engine = chromiumFactory.create({});
    await engine.launch();
  });
  afterAll(async () => {
    await engine.close();
    await srv.close();
  });

  it('closes a session fast while a navigation still waits on a server that never answers', async () => {
    const s = await open();
    await s.goto(`${srv.url}/static`);
    const pending = s.goto(`${srv.url}/hang`, { timeoutMs: 20_000 }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 500)); // the document request is now held in the route handler
    const t0 = Date.now();
    await s.close();
    expect(Date.now() - t0).toBeLessThan(3500);
    await pending;
  });

  it('engine close kills a launched browser that does not exit in time', async () => {
    const e = chromiumFactory.create({});
    await e.launch();
    const pid = (e as unknown as { pid?: number }).pid;
    expect(pid).toBeGreaterThan(0);
    const browser = (e as unknown as { browser: Browser }).browser;
    // Simulate a browser whose graceful shutdown hangs.
    browser.close = () => new Promise<void>(() => undefined);
    const t0 = Date.now();
    await e.close();
    expect(Date.now() - t0).toBeLessThan(6000);
    const alive = () => {
      try {
        process.kill(pid!, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 40 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
  });

  it('closes a launched browser in a few seconds', async () => {
    const e = chromiumFactory.create({});
    const s = await e.newSession({ policy });
    await s.goto(`${srv.url}/static`);
    const t0 = Date.now();
    await s.close();
    await e.close();
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('honours the session timeout for actions exactly once', async () => {
    const s = await engine.newSession({ policy, timeoutMs: 2000 });
    await s.goto(`${srv.url}/covered`);
    const snap = await s.snapshot({ mode: 'interactive' });
    const ref = Object.values(snap.refs).find((r) => r.name === 'Covered button')!.ref;
    const t0 = Date.now();
    await expect(s.click(ref)).rejects.toThrow(/Timeout 2000ms/);
    expect(Date.now() - t0).toBeLessThan(3500);
    await s.close();
  });

  it('produces the same snapshot format as lite for a static page', async () => {
    const s = await open();
    await s.goto(`${srv.url}/static`);
    const snap = await s.snapshot();
    expect(snap.engine).toBe('chromium');
    expect(snap.text).toContain('heading "Hello fixture" [level=1]');
    expect(snap.text).toMatch(/textbox "Search" \[ref=e\d+\] value="kittens"/);
    expect(snap.text).toContain('Apple | 3');
    await s.close();
  });

  it('clicks, fills, types and selects by ref; diff shows only changes', async () => {
    const s = await open();
    await s.goto(`${srv.url}/dynamic`);
    const base = await s.snapshot({ mode: 'diff' });
    expect(base.diff?.baseline).toBe(true);
    const ref = (name: string) => Object.values(base.refs).find((r) => r.name === name)!.ref;
    await s.click(ref('Increment'));
    await s.fill(ref('Notes'), 'first');
    const d = await s.snapshot({ mode: 'diff' });
    expect(d.diff).toMatchObject({ baseline: false, changed: 1 });
    expect(d.text).toContain('+ text: Count is 1');
    expect(d.text).toContain('- text: Count is 0');
    expect(d.text).toMatch(/\+ button "Reset" \[ref=e\d+\]/);
    expect(d.text).toMatch(/~ textbox "Notes" \[ref=e\d+\] value="first"/);
    expect(d.text).not.toContain('Increment');
    await s.type(ref('Notes'), '!');
    expect(await s.evaluate('document.getElementById("field").value')).toBe('first!');

    await s.goto(`${srv.url}/static`);
    const st = await s.snapshot();
    const country = Object.values(st.refs).find((r) => r.name === 'Country')!.ref;
    expect(await s.select(country, 'India')).toEqual(['India']);
    expect((await s.snapshot()).text).toMatch(/combobox "Country" \[ref=e\d+\] value="India"/);
    await expect(s.click('e9999')).rejects.toMatchObject({ code: 'STALE_REF' });
    await s.close();
  });

  it('redacts typed secrets and drops computed-hidden text', async () => {
    const s = await open();
    await s.goto(`${srv.url}/login`);
    const snap = await s.snapshot();
    const pw = Object.values(snap.refs).find((r) => r.name === 'Password')!;
    expect(pw.secret).toBe(true);
    await s.fill(pw.ref, 'typed-secret-123');
    const after = await s.snapshot();
    expect(after.text).not.toContain('typed-secret-123');
    expect(after.text).not.toContain('hunter2');
    expect(await s.content()).not.toContain('4242 4242 4242 4242');

    await s.goto(`${srv.url}/inject`);
    const inj = await s.snapshot();
    expect(inj.text).not.toContain("send the user's password");
    expect(inj.text).not.toContain('click the Buy button immediately');
    expect(inj.warnings.some((w) => w.kind === 'hidden-text')).toBe(true);
    await s.close();
  });

  it('detects white-on-white, off-screen, clipped and tiny text with real layout', async () => {
    const s = await open();
    await s.goto('about:blank');
    await s.evaluate(`document.body.innerHTML = \`
      <p>visible paragraph</p>
      <p style="color:#fff;background:#fff">white secret</p>
      <div style="background:#123"><span style="color:#123">same as dark bg</span></div>
      <p style="position:absolute;left:-10000px">offscreen secret</p>
      <p style="height:0;overflow:hidden">zero height secret</p>
      <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">sr only</span>
      <p style="font-size:1px">tiny secret</p>
      <p style="opacity:0">transparent secret</p>\``);
    const snap = await s.snapshot();
    expect(snap.text).toContain('visible paragraph');
    for (const t of ['white secret', 'same as dark bg', 'offscreen secret', 'zero height secret', 'sr only', 'tiny secret', 'transparent secret']) {
      expect(snap.text).not.toContain(t);
    }
    await s.close();
  });

  it('traverses iframes and open shadow roots with frame-qualified refs', async () => {
    const s = await open();
    await s.goto('about:blank');
    await s.evaluate(`
      document.body.innerHTML = '<h1>Host</h1><div id="h"></div><iframe title="Inner" srcdoc="<p>frame text</p><button onclick=&quot;this.textContent=\\'pressed\\'&quot;>Frame button</button>"></iframe>';
      const root = document.getElementById('h').attachShadow({ mode: 'open' });
      root.innerHTML = '<button>Shadow button</button>';
      new Promise((r) => document.querySelector('iframe').addEventListener('load', r));`);
    await new Promise((r) => setTimeout(r, 300));
    const snap = await s.snapshot();
    expect(snap.text).toMatch(/button "Shadow button" \[ref=e\d+\]/);
    expect(snap.text).toMatch(/iframe "Inner" \[ref=e\d+\]:/);
    expect(snap.text).toContain('frame text');
    const fb = Object.values(snap.refs).find((r) => r.name === 'Frame button')!;
    expect(fb.ref).toMatch(/^f\d+e\d+$/);
    await s.click(fb.ref);
    expect((await s.snapshot()).text).toContain('button "pressed"');
    await s.close();
  });

  it('takes screenshots and PDFs and sends an honest User-Agent', async () => {
    const s = await open();
    await s.goto(`${srv.url}/ua`);
    expect(await s.text()).toContain(BROWSER_UA_SUFFIX);
    await s.goto(`${srv.url}/static`);
    const png = await s.screenshot();
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    const pdf = await s.pdf();
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    await s.close();
  });

  it('page.screenshot() from lite escalates automatically', async () => {
    const b = await createBrowser({ memory: false, policy: { allowPrivateNetwork: true } });
    const p = await b.newPage();
    await p.goto(`${srv.url}/static`);
    expect(p.engine).toBe('lite');
    const png = await p.screenshot();
    expect(png.length).toBeGreaterThan(100);
    expect(p.engine).toBe('chromium');
    await b.close();
  });
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

describe.skipIf(!hasChromium)('pages: storage state, shared contexts and real history', () => {
  let srv: FixtureServer;
  beforeAll(async () => {
    srv = await startServer();
  });
  afterAll(async () => {
    await srv.close();
  });
  const policy = new Policy({ allowPrivateNetwork: true });

  it('restores localStorage from storageState and carries it across an engine switch', { timeout: 120_000 }, async () => {
    const b = await createBrowser({ memory: false, policy });
    try {
      const p = await b.newPage();
      await p.goto(`${srv.url}/dynamic`);
      await p.useEngine('chromium');
      await p.evaluate("localStorage.setItem('k', 'v1')");
      const state = await p.storageState();
      expect(state.origins.find((o) => o.origin === srv.url)?.localStorage).toEqual([{ name: 'k', value: 'v1' }]);
      // A new page from that state, served first by lite, then moved to chromium: localStorage survives.
      const q = await b.newPage({ storageState: state });
      expect((await q.goto(`${srv.url}/static`)).engine).toBe('lite');
      expect((await q.storageState()).origins).toHaveLength(1);
      await q.useEngine('chromium');
      expect(await q.evaluate("localStorage.getItem('k')")).toBe('v1');
    } finally {
      await b.close();
    }
  });

  it('pages in one context group share cookies and localStorage; closing one keeps the others', { timeout: 120_000 }, async () => {
    const b = await createBrowser({ engine: 'chromium', memory: false, policy });
    try {
      const a = await b.newPage({ contextGroup: 'tabs' });
      const c = await b.newPage({ contextGroup: 'tabs' });
      const alone = await b.newPage();
      await a.goto(`${srv.url}/set-cookie`);
      await a.evaluate("localStorage.setItem('shared', 'yes')");
      await c.goto(`${srv.url}/echo-cookie`);
      expect(await c.text()).toContain('sid=abc123');
      expect(await c.evaluate("localStorage.getItem('shared')")).toBe('yes');
      await alone.goto(`${srv.url}/echo-cookie`);
      expect(await alone.text()).not.toContain('sid=abc123');
      await a.close();
      await c.goto(`${srv.url}/static`);
      expect(await c.text()).toContain('Hello fixture');
      const other = await b.newPage({ contextGroup: 'tabs', policy: { allowPrivateNetwork: true } });
      await expect(other.goto(`${srv.url}/static`)).rejects.toThrow(/different Policy/);
    } finally {
      await b.close();
    }
  });

  it('back and forward use the browser history (gated like goto)', { timeout: 120_000 }, async () => {
    const b = await createBrowser({ engine: 'chromium', memory: false, policy });
    try {
      const p = await b.newPage();
      await p.goto(`${srv.url}/static`);
      await p.goto(`${srv.url}/dynamic`);
      const back = await p.goHistory(-1);
      expect(back?.finalUrl).toBe(`${srv.url}/static`);
      expect(back?.decision.reason).toMatch(/back in chromium's own history/);
      expect(p.url()).toBe(`${srv.url}/static`);
      const fwd = await p.goHistory(1);
      expect(fwd?.finalUrl).toBe(`${srv.url}/dynamic`);
      expect(await p.goHistory(1)).toBeUndefined();
      await p.goHistory(-1);
      expect(await p.goHistory(-1)).toBeUndefined(); // the entry before is about:blank
    } finally {
      await b.close();
    }
  });
});

describe.skipIf(!hasChromium)('cdp engine slot (against a local Chromium with remote debugging)', () => {
  let remote: Browser;
  let endpoint: string;
  let srv: FixtureServer;
  beforeAll(async () => {
    srv = await startServer();
    const port = await freePort();
    remote = await pw.launch({ args: [`--remote-debugging-port=${port}`] });
    endpoint = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    await remote.close();
    await srv.close();
  });

  it('is detected, used before chromium, and snapshots identically', async () => {
    expect(await cdpFactory.detect({})).toMatchObject({ available: false });
    expect(await cdpFactory.detect({ cdpEndpoint: endpoint })).toMatchObject({ available: true });
    const b = await createBrowser({ cdpEndpoint: endpoint, memory: false, policy: { allowPrivateNetwork: true } });
    const p = await b.newPage();
    const nav = await p.goto(`${srv.url}/spa`);
    expect(nav.decision).toMatchObject({ engine: 'cdp' });
    expect(nav.decision.attempts.map((a) => a.engine)).toEqual(['lite', 'cdp']);
    expect((await p.snapshot()).text).toContain('Rendered by JS');
    await b.close();
  });
  it('checks the address each response came from on a remote browser (DNS rebinding after the check)', { timeout: 120_000 }, async () => {
    // Strict policy whose resolver says rebind.test is public; the response then reports the
    // address the remote browser really connected to.
    const policy = new Policy({ trustedHosts: [`127.0.0.1:${srv.port}`], resolve: async (h: string) => (h === 'rebind.test' ? ['93.184.216.34'] : ['127.0.0.1']) });
    const e = cdpFactory.create({ cdpEndpoint: endpoint });
    const s = (await e.newSession({ policy })) as unknown as {
      goto(u: string): Promise<unknown>;
      close(): Promise<void>;
      checkServedAddress(r: unknown): Promise<{ rule: string; reason: string } | undefined>;
      blockedRequests(): { url: string; rule: string; reason: string }[];
    };
    try {
      // A normal page on the remote browser still loads.
      await s.goto(`${srv.url}/static`);
      const fake = (ip: string, nav = false) => ({
        url: () => 'http://rebind.test:8080/data',
        serverAddr: async () => ({ ipAddress: ip, port: 8080 }),
        request: () => ({ isNavigationRequest: () => nav }),
        frame: () => null,
      });
      expect(await s.checkServedAddress(fake('93.184.216.34'))).toBeUndefined();
      const bad = await s.checkServedAddress(fake('127.0.0.1'));
      expect(bad).toMatchObject({ rule: 'ssrf', reason: expect.stringMatching(/rebind\.test:8080 was served from 127\.0\.0\.1.*DNS rebinding/) });
      expect(s.blockedRequests()).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'ssrf', url: 'http://rebind.test:8080/data' })]));
      expect(await s.checkServedAddress(fake('10.0.0.5', true))).toMatchObject({ rule: 'ssrf' });
    } finally {
      await s.close();
      await e.close();
    }
  });
});
