import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assessRender, createBrowser, MemoryAuditLog, Policy, Router, RouterMemory, LITE_CAPABILITIES, CHROMIUM_CAPABILITIES, CDP_CAPABILITIES } from '../src/index.js';
import type { PageSignals } from '../src/index.js';
import { hasChromium, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

// This suite tests the lite -> cdp -> chromium chain; keep locally installed fast engines out of it.
process.env.UND_DISABLE_ENGINES ??= 'obscura,lightpanda';

let srv: FixtureServer;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});

const sig = (o: Partial<PageSignals & { jsErrors: number }>): PageSignals & { jsErrors: number } => ({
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

describe('assessRender', () => {
  const ok = { status: 200, contentType: 'text/html' };
  it('accepts normal pages and tiny pages without scripts', () => {
    expect(assessRender(sig({}), ok, { js: false }).broken).toBe(false);
    expect(assessRender(sig({ bodyTextLength: 20, scriptCount: 0, htmlBytes: 200 }), ok, { js: false }).broken).toBe(false);
  });
  it('flags SPA shells, JS-required messages, noscript-only and empty bodies', () => {
    expect(assessRender(sig({ spaRootEmpty: true, bodyTextLength: 0 }), ok, { js: false }).reasons.join()).toMatch(/SPA mount point/);
    expect(assessRender(sig({ jsRequiredMessage: true }), ok, { js: false }).reasons.join()).toMatch(/JavaScript is required/);
    expect(assessRender(sig({ noscriptTextLength: 40, bodyTextLength: 10 }), ok, { js: false }).reasons.join()).toMatch(/noscript/);
    expect(assessRender(sig({ bodyTextLength: 5, htmlBytes: 300 }), ok, { js: false }).reasons.join()).toMatch(/tiny HTML shell/);
    expect(assessRender(sig({ bodyTextLength: 5, jsErrors: 2 }), ok, { js: true }).reasons.join()).toMatch(/JavaScript error/);
  });
  it('flags empty web components for no-JS engines but only waits on JS engines', () => {
    const a = assessRender(sig({ emptyCustomElements: 2 }), ok, { js: false });
    expect(a.broken).toBe(true);
    expect(a.reasons.join()).toMatch(/custom element/);
    const b = assessRender(sig({ emptyCustomElements: 2, emptyDynamicContainers: 1 }), ok, { js: true });
    expect(b.broken).toBe(false);
    expect(b.pending).toHaveLength(2);
  });
  it('ignores non-HTML responses', () => {
    expect(assessRender(sig({ bodyTextLength: 0 }), { status: 200, contentType: 'application/json' }, { js: false }).broken).toBe(false);
  });
});

describe('Router', () => {
  const engines = [
    { name: 'chromium', cost: 20, capabilities: CHROMIUM_CAPABILITIES },
    { name: 'lite', cost: 0, capabilities: LITE_CAPABILITIES },
    { name: 'cdp', cost: 10, capabilities: CDP_CAPABILITIES },
  ];
  it('orders by cost and escalates lite → cdp → chromium, by capability', () => {
    const r = new Router(engines);
    expect(r.initial('https://a.test/').engine).toBe('lite');
    expect(r.next('lite')).toBe('cdp');
    expect(r.next('cdp')).toBe('chromium');
    expect(r.next('chromium')).toBeUndefined();
    expect(r.next('lite', 'pdf')).toBe('chromium');
  });
  it('forced engine and disabled escalation never move', () => {
    expect(new Router(engines, { engine: 'lite' }).next('lite')).toBeUndefined();
    expect(new Router(engines, { escalate: false }).next('lite')).toBeUndefined();
    expect(() => new Router(engines, { engine: 'nope' })).toThrow(/not available/);
  });
  it('per-route memory persists to disk and expires', () => {
    const file = path.join(tmpDir(), 'mem.json');
    const m = new RouterMemory(file, 1000);
    m.set('https://spa.test/a', 'chromium', 'lite looked broken', 10_000);
    const m2 = new RouterMemory(file, 1000);
    expect(m2.get('https://spa.test/a/other', 10_500)?.engine).toBe('chromium');
    expect(m2.get('https://spa.test/a/other', 12_000)).toBeUndefined();
    expect(m2.get('https://other.test/')).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(2);
    const r = new Router(engines, { memory: new RouterMemory(file, 1e15, 1e15) });
    expect(r.initial('https://spa.test/a/x')).toMatchObject({ engine: 'chromium', fromMemory: true });
  });
});

describe('UndPage routing (lite only)', () => {
  it('serves static pages from lite and explains the decision', async () => {
    const b = await createBrowser({ engine: 'lite', memory: false, policy: { allowPrivateNetwork: true } });
    const p = await b.newPage();
    const nav = await p.goto(`${srv.url}/static`);
    expect(nav.engine).toBe('lite');
    expect(nav.decision).toMatchObject({ engine: 'lite', forced: true, escalations: 0 });
    // forced lite: capability errors are surfaced, not escalated
    await expect(p.click('e1')).rejects.toMatchObject({ code: 'ENGINE_CAPABILITY' });
    await b.close();
  });

  it('audits every action with redaction', async () => {
    const audit = new MemoryAuditLog();
    const b = await createBrowser({ engine: 'lite', memory: false, policy: new Policy({ allowPrivateNetwork: true, audit }) });
    const p = await b.newPage();
    await p.goto(`${srv.url}/static?token=supersecret`);
    await expect(p.fill('e5', 'my value')).rejects.toThrow();
    await expect(p.goto('file:///etc/passwd')).rejects.toThrow();
    await b.close();
    expect(audit.entries.map((e) => `${e.action}:${e.outcome}`)).toEqual(['goto:ok', 'fill:error', 'goto:denied']);
    expect(JSON.stringify(audit.entries)).not.toContain('supersecret');
    expect(JSON.stringify(audit.entries)).not.toContain('my value');
    expect(audit.entries[1]).toMatchObject({ valueLength: 8, ref: 'e5' });
  });
});

describe.skipIf(!hasChromium)('UndPage routing with chromium', () => {
  it('escalates an SPA from lite to chromium and remembers the domain', async () => {
    const memFile = path.join(tmpDir(), 'router.json');
    const b = await createBrowser({ memory: memFile, policy: { allowPrivateNetwork: true } });
    const p = await b.newPage();
    const nav = await p.goto(`${srv.url}/spa`);
    expect(nav.engine).toBe('chromium');
    expect(nav.decision.initial).toBe('lite');
    expect(nav.decision.attempts[0]).toMatchObject({ engine: 'lite', outcome: 'escalated' });
    expect(nav.decision.attempts[0]!.reason).toMatch(/SPA mount point|JavaScript is required/);
    const snap = await p.snapshot();
    expect(snap.text).toContain('Rendered by JS');
    expect(snap.engine).toBe('chromium');

    // Second visit to the same route starts on chromium straight away.
    const p2 = await b.newPage();
    const nav2 = await p2.goto(`${srv.url}/spa?again=1`);
    expect(nav2.decision).toMatchObject({ initial: 'chromium', fromMemory: true, escalations: 0 });
    expect(JSON.parse(fs.readFileSync(memFile, 'utf8')).routes[`127.0.0.1:${srv.port}/spa`].engine).toBe('chromium');
    await b.close();
  });

  it('escalates pages whose web components need JavaScript', async () => {
    const b = await createBrowser({ memory: false, policy: { allowPrivateNetwork: true } });
    const p = await b.newPage();
    const nav = await p.goto(`${srv.url}/widget`);
    expect(nav.engine).toBe('chromium');
    expect((await p.snapshot()).text).toContain('WIDGET-RENDERED-42');
    await b.close();
  });

  it('escalates on click from lite, carrying refs to the new engine', async () => {
    const audit = new MemoryAuditLog();
    const b = await createBrowser({ memory: false, policy: new Policy({ allowPrivateNetwork: true, audit }) });
    const p = await b.newPage();
    await p.goto(`${srv.url}/dynamic`);
    expect(p.engine).toBe('lite');
    const snap = await p.snapshot({ mode: 'interactive' });
    const inc = Object.values(snap.refs).find((r) => r.name === 'Increment')!;
    await p.click(inc.ref);
    expect(p.engine).toBe('chromium');
    expect(p.lastDecision?.attempts.at(-1)).toMatchObject({ engine: 'chromium', outcome: 'ok' });
    expect(p.lastDecision?.attempts.at(-1)?.reason).toMatch(/click requires capability "js"/);
    const after = await p.snapshot();
    expect(after.text).toContain('Count is 1');
    expect(after.refs[inc.ref]?.name).toBe('Increment');
    expect(audit.entries.some((e) => e.action === 'escalate')).toBe(true);
    await b.close();
  });

  it('enforces SSRF on redirects inside chromium', async () => {
    const b = await createBrowser({ engine: 'chromium', memory: false, policy: { trustedHosts: [`127.0.0.1:${srv.port}`] } });
    const p = await b.newPage();
    const ok = await p.goto(`${srv.url}/redirect-ok`);
    expect(ok.finalUrl).toBe(`${srv.url}/static`);
    await expect(p.goto(`${srv.url}/redirect-private`)).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });
    await expect(p.goto(`${srv.url}/redirect-local`)).rejects.toMatchObject({ rule: 'ssrf' });
    await expect(p.goto('file:///C:/Windows/win.ini')).rejects.toMatchObject({ rule: 'scheme-denied' });
    await b.close();
  });
});
