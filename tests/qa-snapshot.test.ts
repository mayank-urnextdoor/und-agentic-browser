/**
 * Output quality on real-site shapes (QA round on books.toscrape.com, news.ycombinator.com,
 * en.wikipedia.org, quotes.toscrape.com, nodejs.org): snapshot budgets, large pages, images, file inputs, app shells. Fixtures in tests/fixtures/qa are
 * saved HTML shaped like those sites; nothing here touches the network.
 */
import { describe, expect, it } from 'vitest';
import { parseDocument } from '../src/engines/lite.js';
import { buildSnapshot, createAgentState, pageAgent } from '../src/advanced.js';
import type { RawSnapshot } from '../src/advanced.js';
import { fixture, md, raw, snap } from './qa-helpers.js';

describe('snapshot: truncation priorities and budgets (en.wikipedia.org)', () => {
  const html = fixture('wiki-article.html');
  const url = 'https://en.wikipedia.org/wiki/Web_browser';

  it('lite skips content hidden by convention: checkbox-hack menus, skip links, collapsed navboxes', () => {
    const full = snap(html, {}, url);
    expect(full.text).not.toContain('Language 1"');
    expect(full.text).not.toContain('Jump to content');
    expect(full.text).not.toContain('Random article');
    expect(full.text).not.toContain('Web browsers item 3');
    expect(full.text).toContain('Web browsers'); // the navbox title row stays
    expect(full.text).toContain('button "60 languages"');
    expect(full.text).toContain('LEAD-SENTENCE-MARKER');
  });

  it('a budget keeps headings, controls and the lead prose over link lists and footers; whole output fits', () => {
    const s = snap(html, { maxTokens: 2500 }, url);
    expect(s.tokens).toBeLessThanOrEqual(2500);
    expect(s.truncated).toBe(true);
    expect(s.text).toContain('LEAD-SENTENCE-MARKER');
    expect(s.text).toContain('Paragraph 10 of the article');
    for (const h of ['Function', 'History', 'Features', 'Security', 'See also', 'References']) expect(s.text).toContain(`heading "${h}"`);
    expect(s.text).toContain('searchbox "Search Wikipedia"');
    expect(s.text).not.toContain('Footer link 3');
    expect(s.text).not.toContain('See also item 20');
    // refs: counts what is shown; no orphan indentation (every indented line has its parent)
    const shown = (s.text.match(/\[ref=e\d+\]/g) ?? []).length;
    expect(s.text).toContain(`refs: ${shown} · truncated`);
    const body = s.text.split('\n').filter((l) => /^\s*- /.test(l));
    for (let i = 1; i < body.length; i++) {
      const d = body[i]!.search(/\S/);
      expect(d - body[i - 1]!.search(/\S/)).toBeLessThanOrEqual(2);
    }
    expect(s.warnings.find((w) => w.kind === 'truncated')!.message).toMatch(/or mode=interactive/);
  });

  it('interactive mode: the truncation hint does not suggest the mode already in use', () => {
    const s = snap(html, { mode: 'interactive', maxTokens: 600 }, url);
    expect(s.tokens).toBeLessThanOrEqual(600);
    expect(s.warnings.find((w) => w.kind === 'truncated')!.message).not.toMatch(/mode=interactive/);
  });

  it('a tiny budget is raised to a sane minimum instead of returning nothing', () => {
    const s = snap(html, { maxTokens: 10 }, url);
    expect(s.text).toContain('heading "Web browser"');
    expect(s.tokens).toBeLessThan(800);
  });

  it('viewport mode counts only the viewport refs', () => {
    const r = raw(html, url);
    let seen = 0;
    const mark = (l: RawSnapshot['nodes']) =>
      l.forEach((n) => {
        n.inViewport = seen++ < 15;
        if (n.children) mark(n.children);
      });
    mark(r.nodes);
    const s = buildSnapshot({ raw: { ...r, layout: true }, engine: 'chromium', options: { mode: 'viewport' } }).snapshot;
    const shown = (s.text.match(/\[ref=e\d+\]/g) ?? []).length;
    expect(s.text).toContain(`refs: ${shown}\n`);
    expect(shown).toBeLessThan(Object.keys(s.refs).length);
  });
});

describe('snapshot: very large pages', () => {
  const big = `<!doctype html><html><head><title>Big</title><style>.x{color:red}</style></head><body><main><h1>Big</h1>${Array.from({ length: 30000 }, (_, i) => `<p>Paragraph ${i} with <a href="/p${i}">a link</a>.</p>`).join('')}</main></body></html>`;

  it('stays near-linear, caps the walk and says where it stopped', () => {
    const doc = parseDocument(big);
    const t0 = Date.now();
    const r = pageAgent(doc, { cmd: 'snapshot', layout: false, includeHidden: false, maxTextLength: 4000, baseUrl: 'https://big.test/', seed: 0, maxNodes: 5000 }, createAgentState()) as RawSnapshot;
    const s = buildSnapshot({ raw: r, engine: 'lite', options: { maxTokens: 4000 } }).snapshot;
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(r.truncatedAt).toBe(5000);
    expect(s.warnings.find((w) => w.kind === 'page-truncated')!.message).toMatch(/truncated at 5000 nodes/);
    expect(s.tokens).toBeLessThanOrEqual(4000);
    const t1 = Date.now();
    expect(md(big).length).toBeGreaterThan(30000 * 20);
    expect(Date.now() - t1).toBeLessThan(15_000);
  });
});

describe('snapshot: images, file inputs, app shells', () => {
  it('gives refs to hoverable images (avatars, tooltips) but not to images inside links', () => {
    const s = snap(
      '<html><head><title>t</title></head><body><main><p>Team page with a paragraph of text.</p><img class="avatar" src="/a.png" alt="Ada Lovelace"><span data-tooltip="Bio"><img src="/b.png" alt="Grace"></span><img src="/c.png" alt="Plain photo"><a href="/x"><img src="/d.png" alt="Linked"></a></main></body></html>',
    );
    expect(s.text).toMatch(/img "Ada Lovelace" \[ref=e\d+\]/);
    expect(s.text).toMatch(/img "Grace" \[ref=e\d+\]/);
    expect(s.text).toMatch(/img "Plain photo"$/m);
    expect(s.text).toMatch(/img "Linked"$/m);
  });

  it('renders file inputs as `file input` with their accessible name', () => {
    const s = snap('<html><head><title>t</title></head><body><form><label for="cv">Resume</label><input type="file" id="cv"><input type="file" multiple></form></body></html>');
    expect(s.text).toMatch(/file input "Resume" \[ref=e\d+\]/);
    expect(s.text).toMatch(/file input "Choose Files" \[ref=e\d+\]/);
  });

  it('warns when the page is an unrendered JavaScript app shell', () => {
    const s = snap('<!doctype html><html><head><title>App</title><script type="module" src="/assets/index.js"></script></head><body><div id="root">Loading...</div></body></html>');
    expect(s.warnings.some((w) => w.kind === 'app-shell' && /runs no JavaScript/.test(w.message))).toBe(true);
    const fine = snap(
      '<html><head><title>t</title><script src="/a.js"></script></head><body><main><h1>Real</h1><p>Server-rendered content with plenty of text in it, long enough to be the page itself and not a loading placeholder at all, which is what a real article looks like before and after its scripts run on the client.</p></main></body></html>',
    );
    expect(fine.warnings.some((w) => w.kind === 'app-shell')).toBe(false);
  });
});
