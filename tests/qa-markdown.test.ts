/**
 * Output quality on real-site shapes (QA round on books.toscrape.com, news.ycombinator.com,
 * en.wikipedia.org, quotes.toscrape.com, nodejs.org): markdown extraction. Fixtures in tests/fixtures/qa are
 * saved HTML shaped like those sites; nothing here touches the network.
 */
import { describe, expect, it } from 'vitest';
import { fixture, md } from './qa-helpers.js';

describe('markdown: main content on listing pages', () => {
  it('keeps every repeated article of a product grid, its heading and the pager (books.toscrape.com)', () => {
    const out = md(fixture('books-listing.html'), 'https://books.toscrape.com/');
    for (let i = 1; i <= 20; i++) expect(out).toContain(`Book title ${i}`);
    expect(out).toContain('# All products');
    expect(out).toContain('[next](https://books.toscrape.com/catalogue/page-2.html)');
    // the sidebar and site header are chrome, not content
    expect(out).not.toContain('Mystery');
    expect(out).not.toContain('We love being scraped');
    // card headings stay on their item line, image links keep valid markdown
    expect(out).toMatch(/^1\. \[!\[Book title 1\]\(https:\/\/books\.toscrape\.com\/media\/cache\/1\.jpg\)\]\(.*\) \*\*\[Book title 1\]/m);
  });

  it('prefers <main> over articles inside it', () => {
    const out = md(
      '<html><head><title>t</title></head><body><nav>Site nav</nav><main><h1>Blog</h1><article><p>Post one body.</p></article><article><p>Post two body.</p></article></main></body></html>',
    );
    expect(out).toContain('# Blog');
    expect(out).toContain('Post one body.');
    expect(out).toContain('Post two body.');
    expect(out).not.toContain('Site nav');
  });

  it('keeps pagination when there is no <main> (nav pager, rel=next, page numbers)', () => {
    const quotes = md(fixture('quotes-js.html'), 'https://quotes.toscrape.com/js/');
    expect(quotes).toContain('[Next](https://quotes.toscrape.com/js/page/2/)');
    expect(quotes).not.toContain('GoodReads');
    const numbered = md(
      '<html><head><title>t</title></head><body><p>Results here, a sentence of content.</p><nav aria-label="Site"><a href="/about">About us</a></nav><footer><div class="pages"><a href="/p/1">1</a> <a href="/p/2">2</a> <a href="/p/3">3</a> <a href="/p/2">Next page</a></div></footer></body></html>',
    );
    expect(numbered).toContain('[2](https://site.test/p/2)');
    expect(numbered).toContain('[Next page](https://site.test/p/2)');
    expect(numbered).not.toContain('About us');
    const rel = md('<html><head><title>t</title></head><body><main><p>Article text.</p></main><footer><a href="/old" rel="prev">Older</a> <a href="/contact">Contact</a></footer></body></html>');
    expect(rel).toContain('[Older](https://site.test/old)');
    expect(rel).not.toContain('Contact');
  });
});

describe('markdown: layout tables (news.ycombinator.com)', () => {
  const out = md(fixture('hn-front.html'), 'https://news.ycombinator.com/');

  it('flattens nested layout tables into a clean list of 30 stories, each once, with points and comments', () => {
    expect(out).not.toMatch(/^\|/m); // no markdown tables of tables
    for (let i = 1; i <= 30; i++) {
      const title = `[Story number ${i} title](https://story${i}.example/post)`;
      expect(out.split(title).length - 1).toBe(1);
      expect(out).toContain(`${i}. ${title} ([story${i}.example](https://news.ycombinator.com/from?site=story${i}.example))\n${i * 7} points by [user${i}]`);
      expect(out).toContain(`[${i * 3} comments](https://news.ycombinator.com/item?id=${40000000 + i})`);
    }
    expect(out).toContain('[More](https://news.ycombinator.com/?p=2)');
    expect(out.length).toBeLessThan(14_000); // 25 KB before, with every story twice
  });

  it('still renders data tables (header cells) as markdown tables', () => {
    const docs = md(fixture('node-docs-code.html'), 'https://nodejs.org/api/fs.html');
    expect(docs).toContain("| Flag | Description |\n| --- | --- |\n| `'r'` | Open file for reading. |");
  });
});

describe('markdown: inline spacing and code blocks', () => {
  it('separates adjacent block-styled spans the no-layout engine cannot see (quotes.toscrape.com/js)', () => {
    const out = md(fixture('quotes-js.html'));
    expect(out).toContain('thinking.” by Albert Einstein');
    expect(out).not.toContain('”by');
    expect(md('<html><head><title>t</title></head><body><p><b>Price:</b><span>12</span> <span>a</span><span>b</span></p></body></html>')).toContain('**Price:**12 ab');
  });

  it('drops copy buttons, language labels and line numbers from code blocks and fences with the language (nodejs.org)', () => {
    const out = md(fixture('node-docs-code.html'), 'https://nodejs.org/api/fs.html');
    expect(out).toContain("```mjs\nimport * as fs from 'node:fs/promises';\n```");
    expect(out).toContain("```cjs\nconst fs = require('node:fs/promises');\n```");
    expect(out).toContain('```\nls -la\ncat file.txt\n```');
    expect(out).not.toMatch(/copy|javascript\n/i);
  });
});
