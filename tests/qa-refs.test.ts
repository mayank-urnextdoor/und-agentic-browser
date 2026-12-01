/**
 * Output quality on real-site shapes (QA round on books.toscrape.com, news.ycombinator.com,
 * en.wikipedia.org, quotes.toscrape.com, nodejs.org): refs across engines and documents. Fixtures in tests/fixtures/qa are
 * saved HTML shaped like those sites; nothing here touches the network.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '../src/engines/lite.js';
import { buildSnapshot, createAgentState, createBrowser, LiteEngine, pageAgent, Policy } from '../src/advanced.js';
import type { RawSnapshot } from '../src/advanced.js';
import { hasChromium } from './helpers.js';
import { fixture, raw } from './qa-helpers.js';

describe('refs carried from lite to another DOM', () => {
  it('lite inserts the implied <tbody>, so structural paths match browser DOMs', () => {
    const doc = parseDocument('<html><head></head><body><table id="t"><tr><td>a</td></tr><tr><td>b</td></tr></table></body></html>');
    expect(doc.querySelectorAll('#t > tbody > tr').length).toBe(2);
    const r = raw(fixture('hn-front.html'), 'https://news.ycombinator.com/');
    const paths: string[] = [];
    const visit = (l: RawSnapshot['nodes']) => l.forEach((n) => (n.path && paths.push(n.path), n.children && visit(n.children)));
    visit(r.nodes);
    expect(paths.some((p) => p.includes('tbody:nth-of-type(1) > tr:nth-of-type('))).toBe(true);
  });

  it('adopt falls back to tag + name + href + ordinal when the path does not land', () => {
    const html = fixture('hn-front.html');
    const s = buildSnapshot({ raw: raw(html, 'https://news.ycombinator.com/'), engine: 'lite' }).snapshot;
    // The other engine's DOM differs (a wrapper a script inserted): every path is off by one level.
    const other = parseDocument(html.replace('<center><table id="hnmain"', '<div id="banner-slot"></div><center><div class="wrap"><table id="hnmain-x"'));
    const state = createAgentState();
    const refs = Object.values(s.refs);
    const res = pageAgent(other, { cmd: 'adopt', refs, baseUrl: 'https://news.ycombinator.com/' }, state) as { adopted: string[]; missing: string[] };
    expect(res.missing).toEqual([]);
    for (const r of refs.filter((x) => x.name === 'hide' || x.name === 'More')) {
      const el = pageAgent(other, { cmd: 'resolve', ref: r.ref }, state) as Element;
      expect(el.getAttribute('href')).toBe(new URL(r.href!).href.replace('https://news.ycombinator.com/', ''));
    }
  });
});

describe('ref numbering restarts per document', () => {
  it('the second page of a tab starts again at e1', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<html><head><title>p</title></head><body><main><p>Page ${req.url} with enough text to read as content.</p>${Array.from({ length: 30 }, (_, i) => `<a href="/l${i}">link ${i}</a>`).join(' ')}</main></body></html>`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const s = await new LiteEngine().newSession({ policy: new Policy({ allowPrivateNetwork: true }) });
    try {
      await s.goto(`${base}/one`);
      expect(Object.keys((await s.snapshot()).refs)).toContain('e30');
      await s.goto(`${base}/two`);
      const second = await s.snapshot();
      expect(Object.keys(second.refs)[0]).toBe('e1');
      expect(Object.keys(second.refs)).not.toContain('e31');
    } finally {
      await s.close();
      server.close();
    }
  });
});

describe.skipIf(!hasChromium)('lite → chromium escalation keeps refs on a table layout (news.ycombinator.com)', () => {
  let server: http.Server;
  let base = '';
  let prevDisabled: string | undefined;
  beforeAll(async () => {
    const hn = fixture('hn-front.html');
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url?.startsWith('/news') ? hn : `<html><head><title>Other</title></head><body><main><h1>Landed on ${req.url}</h1></main></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    prevDisabled = process.env.UND_DISABLE_ENGINES;
    process.env.UND_DISABLE_ENGINES = 'obscura,lightpanda';
  });
  afterAll(() => {
    server.close();
    if (prevDisabled === undefined) delete process.env.UND_DISABLE_ENGINES;
    else process.env.UND_DISABLE_ENGINES = prevDisabled;
  });

  it('a ref from the lite snapshot still works after escalating to chromium for the click', { timeout: 120_000 }, async () => {
    const b = await createBrowser({ memory: false, policy: { allowPrivateNetwork: true } });
    try {
      const p = await b.newPage();
      const nav = await p.goto(`${base}/news`);
      expect(nav.engine).toBe('lite');
      const s = await p.snapshot();
      const hide = Object.values(s.refs).filter((r) => r.name === 'hide')[16]!;
      const comments = Object.values(s.refs).find((r) => r.name === '51 comments')!;
      await p.hover(hide.ref); // escalates (hover needs a JS/layout engine) and adopts the refs
      const after = await p.snapshot();
      expect(after.engine).toBe('chromium');
      expect(after.refs[hide.ref]).toMatchObject({ name: 'hide', href: hide.href });
      expect(after.refs[comments.ref]).toMatchObject({ name: '51 comments', href: comments.href });
      await p.click(comments.ref);
      expect((await p.snapshot()).text).toContain(`Landed on /item?id=${40000017}`);
    } finally {
      await b.close();
    }
  });
});
