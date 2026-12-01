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

describe('snapshot: pagination survives truncation (news.ycombinator.com)', () => {
  const html = fixture('hn-front.html');
  const url = 'https://news.ycombinator.com/';

  it('the default 5,000-token full snapshot keeps the "More" link (rel=next) that interactive mode shows', () => {
    const full = snap(html, { maxTokens: 5000 }, url);
    expect(full.truncated).toBe(true);
    expect(full.tokens).toBeLessThanOrEqual(5000);
    expect(full.text).toMatch(/link "More" \[ref=e\d+\] -> \/\?p=2$/m);
    const interactive = snap(html, { mode: 'interactive', maxTokens: 5000 }, url);
    expect(interactive.text).toContain('link "More"');
  });

  it('flags pager controls: rel=next/prev, named More/Next/Older, page numbers only inside a pager', () => {
    const page = `<html><body><main><h1>Listing</h1><p>${'Body text. '.repeat(20)}</p>
      <ul>${Array.from({ length: 6 }, (_, i) => `<li><a href="/item/${i}">Item ${i}</a> <a href="/user/${i}">${i + 2}</a></li>`).join('')}</ul>
      <a href="/l?after=x" rel="next">Load the rest</a> <a href="/older">Older posts »</a> <a href="/tags">More tags here</a>
      <nav aria-label="Pagination"><a href="/p/1">« Prev</a> <a href="/p/2">2</a> <a href="/p/3">3</a> <a href="/about">About</a></nav>
      </main></body></html>`;
    const pagers: string[] = [];
    const visit = (l: RawSnapshot['nodes']) => l.forEach((n) => (n.pager && pagers.push(n.name ?? ''), n.children && visit(n.children)));
    visit(raw(page, 'https://site.test/').nodes);
    expect(pagers).toEqual(['Load the rest', 'Older posts »', '« Prev', '2', '3']);
  });

  it('a tight budget keeps pager links ahead of the listing and other chrome, even inside a navigation landmark', () => {
    const rows = Array.from({ length: 120 }, (_, i) => `<li><a href="/story/${i}">Story number ${i} with a reasonably long title about something</a></li>`).join('');
    const menu = Array.from({ length: 200 }, (_, i) => `<a href="/m/${i}">M${i}</a>`).join(' ');
    const page = `<html><body><header><nav>${menu}</nav></header><main><h1>Stories</h1><ol>${rows}</ol></main><nav class="pagination"><a href="/?p=2" rel="next">Next</a> <a href="/?p=3">3</a></nav></body></html>`;
    const s = snap(page, { maxTokens: 600 }, 'https://site.test/');
    expect(s.truncated).toBe(true);
    expect(s.text).toContain('link "Next"');
    expect(s.text).toContain('link "3"');
    expect(s.text).not.toContain('Story number 119');
  });
});
