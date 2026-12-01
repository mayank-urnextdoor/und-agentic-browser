import fs from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assessRender, createBrowser, MemoryAuditLog, Policy, Router, RouterMemory, LITE_CAPABILITIES, CHROMIUM_CAPABILITIES, CDP_CAPABILITIES } from '../src/advanced.js';
import type { PageSignals } from '../src/advanced.js';
import { pageAgent } from '../src/snapshot/page-agent.js';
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
    const a = assessRender(sig({ emptyCustomElements: 2, bodyTextLength: 300 }), ok, { js: false });
    expect(a.broken).toBe(true);
    expect(a.reasons.join()).toMatch(/custom element/);
    const b = assessRender(sig({ emptyCustomElements: 2, emptyDynamicContainers: 1, bodyTextLength: 300 }), ok, { js: true });
    expect(b.broken).toBe(false);
    expect(b.pending).toHaveLength(2);
    // A page with plenty of server-rendered text is complete without them.
    expect(assessRender(sig({ emptyCustomElements: 2, emptyDynamicContainers: 1, bodyTextLength: 1500 }), ok, { js: false })).toMatchObject({ broken: false, pending: [] });
    expect(assessRender(sig({ emptyDynamicContainers: 1, bodyTextLength: 1499 }), ok, { js: false }).broken).toBe(true);
  });
  it('short pages that rendered their controls are not near-empty (the-internet /dropdown shape)', () => {
    expect(assessRender(sig({ bodyTextLength: 59, interactiveCount: 6, htmlBytes: 2500 }), ok, { js: true }).broken).toBe(false);
    expect(assessRender(sig({ bodyTextLength: 59, interactiveCount: 1, htmlBytes: 2500 }), ok, { js: true }).broken).toBe(true);
  });
  it('ignores non-HTML responses', () => {
    expect(assessRender(sig({ bodyTextLength: 0 }), { status: 200, contentType: 'application/json' }, { js: false }).broken).toBe(false);
  });
});

describe('empty script-populated containers (lite signals)', () => {
  const signalsOf = (html: string) => pageAgent(parseHTML(html).document as unknown as Document, { cmd: 'signals', layout: false }) as PageSignals;
  const bench = (id: string) => fs.readFileSync(path.join(import.meta.dirname, '..', 'bench', 'sites', id, 'index.html'), 'utf8');
  const lite = (html: string) => assessRender({ ...signalsOf(html), jsErrors: 0 }, { status: 200, contentType: 'text/html' }, { js: false });
  const page = (body: string) => `<!doctype html><html><body><main><h1>Title</h1><p>${'Readable static content. '.repeat(8)}</p>${body}</main><script>void 0</script></body></html>`;

  it('keeps true positives: empty result lists, feeds, logs, grids and busy containers', () => {
    expect(signalsOf(bench('search-xhr')).emptyDynamicContainers).toBe(1); // visible empty results listbox
    expect(signalsOf(bench('infinite-scroll')).emptyDynamicContainers).toBe(1); // aria-busy feed
    expect(lite(bench('search-xhr')).broken).toBe(true);
    expect(lite(bench('infinite-scroll')).broken).toBe(true);
    for (const c of ['<div role="feed"></div>', '<div role="log"></div>', '<div role="grid"></div>', '<section aria-busy="true"></section>', '<ul role="listbox" id="r"></ul><input role="combobox" aria-controls="r" aria-expanded="true">']) {
      expect(signalsOf(page(c)).emptyDynamicContainers, c).toBe(1);
    }
  });

  it('server-rendered pages with empty widgets stay on lite (Wikipedia / GitHub shapes, saved offline)', () => {
    const para = (n: number) => Array.from({ length: n }, (_, i) => `<p>Paragraph ${i} of a long server-rendered article with plenty of readable text in it, as encyclopedia and repository pages have.</p>`).join('');
    // Wikipedia: search suggestions listbox and status live region filled by scripts, the article itself is static.
    const wiki = `<!doctype html><html class="client-nojs" lang="en"><head><title>Lantern - Wikipedia</title><script>document.documentElement.className="client-js"</script><script async src="/w/load.php"></script></head><body>
      <div class="vector-header"><form id="searchform"><input id="searchInput" role="combobox" aria-controls="sugg" aria-expanded="false" value=""><ul id="sugg" role="listbox" class="cdx-menu__listbox"></ul></form></div>
      <div id="mw-notification-area" aria-live="polite" role="status"></div><div class="mw-portlet" aria-busy="true"></div>
      <main id="content"><h1>Lantern</h1>${para(30)}</main><div role="grid" class="ext-gadget"></div></body></html>`;
    // GitHub repository page: lazily filled custom elements and an empty listbox, README rendered on the server.
    const gh = `<!doctype html><html lang="en"><head><title>owner/repo</title><script type="module" src="/assets/app.js"></script></head><body>
      <react-partial partial-name="global-nav"></react-partial><include-fragment src="/x"></include-fragment><tool-tip for="b1"></tool-tip><qbsearch-input></qbsearch-input>
      <ul role="listbox" id="jump-to-results"></ul><div role="feed" class="dashboard"></div>
      <main><h1>owner/repo</h1><article class="markdown-body">${para(25)}</article></main></body></html>`;
    for (const html of [wiki, gh]) {
      const sg = signalsOf(html);
      expect(sg.bodyTextLength).toBeGreaterThan(1500);
      expect(sg.emptyCustomElements + sg.emptyDynamicContainers).toBeGreaterThan(0); // the widgets are there...
      expect(lite(html)).toMatchObject({ broken: false, reasons: [] }); // ...but the page rendered
    }
    // The same widgets on a thin page are still evidence of client rendering.
    expect(lite(page('<include-fragment></include-fragment>').replace(/Readable static content\. /g, '')).broken).toBe(true);
  });

  it('does not count containers that are empty by design (bench combobox and date-picker stay on lite)', () => {
    expect(signalsOf(bench('combobox')).emptyDynamicContainers).toBe(0); // hidden, collapsed listbox popup
    expect(signalsOf(bench('date-picker')).emptyDynamicContainers).toBe(0); // empty aria-live month label
    expect(lite(bench('combobox')).broken).toBe(false);
    expect(lite(bench('date-picker')).broken).toBe(false);
    for (const c of [
      '<p role="status" aria-live="polite"></p>',
      '<div aria-live="assertive"></div>',
      '<ul role="listbox" hidden></ul>',
      '<div style="display:none"><div role="feed"></div></div>',
      '<div aria-hidden="true"><ul role="listbox"></ul></div>',
      '<input role="combobox" aria-controls="lb" aria-expanded="false"><ul id="lb" role="listbox"></ul>',
      '<details><summary>More</summary><div role="grid"></div></details>',
      '<select role="listbox"></select>',
    ]) {
      expect(signalsOf(page(c)).emptyDynamicContainers, c).toBe(0);
    }
  });
});

describe.skipIf(!hasChromium)('frameset pages', () => {
  it('escalate off lite (which reads one frame level) and render nested frames on chromium', { timeout: 120_000 }, async () => {
    const b = await createBrowser({ memory: false, policy: { allowPrivateNetwork: true } });
    try {
      const p = await b.newPage();
      const nav = await p.goto(`${srv.url}/frameset`);
      expect(nav.decision.attempts[0]).toMatchObject({ engine: 'lite', outcome: 'escalated', reason: expect.stringMatching(/frameset/) });
      expect(nav.engine).toBe('chromium');
      const text = (await p.snapshot()).text;
      expect(text).toContain('NESTED-FRAME-LEFT');
      expect(text).not.toContain('Frames are not rendering');
    } finally {
      await b.close();
    }
  });
});

describe('escalation budget', () => {
  it('keeps the result already loaded once the budget is used up', async () => {
    const b = await createBrowser({ memory: false, escalationBudgetMs: 0, policy: { allowPrivateNetwork: true } });
    try {
      const p = await b.newPage();
      const nav = await p.goto(`${srv.url}/spa`);
      expect(nav.engine).toBe('lite');
      expect(nav.decision.attempts).toHaveLength(1);
      expect(nav.decision.reason).toMatch(/escalation budget \(0 ms\) used up/);
      expect(nav.decision.attempts[0]!.reason).toMatch(/not escalated/);
    } finally {
      await b.close();
    }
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
