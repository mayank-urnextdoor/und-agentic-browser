/**
 * Regression tests for the second security review (2026-12), M1: PDF text extraction is
 * bounded. Hostile files (decompression bomb, quadratic whitespace checks, a shared content
 * stream on hundreds of pages, a huge ToUnicode bfrange, a 20 000-level page tree) finish in
 * well under 2 s with a "PDF too complex or too large" note, and `und mcp` keeps answering
 * while it reads one. Also M2's PDF part: control characters never survive in text or title.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractPdfText, truncationNote } from '../src/net/pdf-text.js';
import { createMcpServer } from '../src/mcp/server.js';
import { tmpDir } from './helpers.js';

const obj = (s: string) => Buffer.from(s);
function pdf(objs: Buffer[], trailer = '<< /Root 1 0 R >>'): Buffer {
  return Buffer.concat([obj('%PDF-1.4\n'), ...objs, obj(`trailer\n${trailer}\n%%EOF`)]);
}
function sobj(n: number, dict: string, data: Buffer): Buffer {
  return Buffer.concat([obj(`${n} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`), data, obj('\nendstream\nendobj\n')]);
}
const head = [obj('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n'), obj('2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n')];

/** The reviewer's pdfbomb.mjs variants. */
const files: Record<string, () => Buffer> = {
  // 256 MB of zeros in one FlateDecode stream (~250 KB on the wire).
  bomb: () => pdf([...head, obj('3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n'), sobj(4, '/Filter /FlateDecode', zlib.deflateSync(Buffer.alloc(256 * 1024 * 1024), { level: 1 }))]),
  // One 7.5 MB content stream referenced by 500 pages.
  amp: () => {
    const z = zlib.deflateSync(Buffer.from(' 1 0 0 1 0 0 Tm'.repeat(500_000)), { level: 9 });
    const kids = Array.from({ length: 500 }, (_, i) => `${10 + i} 0 R`).join(' ');
    const objs = [head[0]!, obj(`2 0 obj << /Type /Pages /Kids [${kids}] >> endobj\n`), sobj(4, '/Filter /FlateDecode', z)];
    for (let i = 0; i < 500; i++) objs.push(obj(`${10 + i} 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n`));
    return pdf(objs);
  },
  // TJ kerning numbers: a whitespace regex on the growing text was quadratic.
  quad: () => pdf([...head, obj('3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n'), sobj(4, '/Filter /FlateDecode', zlib.deflateSync(Buffer.from('BT /F1 10 Tf [' + '(ab) -300 (c) 5 '.repeat(200_000) + '] TJ ET')))]),
  // 300 full-range bfranges with 400-hex-digit destinations.
  cmap: () => {
    const ranges = Array.from({ length: 300 }, () => `<0000> <FFFF> <${'00'.repeat(200)}0041>`).join('\n');
    const cm = Buffer.from(`begincodespacerange <0000> <FFFF> endcodespacerange 300 beginbfrange\n${ranges}\nendbfrange`);
    return pdf([
      ...head,
      obj('3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj\n'),
      sobj(4, '', Buffer.from('BT /F1 1 Tf <0041> Tj ET')),
      obj('5 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >> endobj\n'),
      sobj(6, '/Filter /FlateDecode', zlib.deflateSync(cm)),
    ]);
  },
  // A 20 000-level page tree (recursion used to overflow the stack).
  deep: () => {
    const objs = [head[0]!];
    for (let i = 0; i < 20_000; i++) objs.push(obj(`${2 + i} 0 obj << /Type /Pages /Kids [${3 + i} 0 R] >> endobj\n`));
    return pdf(objs);
  },
  // A huge /W width table.
  widths: () =>
    pdf([
      ...head,
      obj('3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj\n'),
      sobj(4, '', Buffer.from('BT /F1 1 Tf <0041> Tj ET')),
      obj('5 0 obj << /Type /Font /Subtype /Type0 /DescendantFonts [7 0 R] >> endobj\n'),
      obj(`7 0 obj << /Type /Font /W [${'0 65535 500 '.repeat(2000)}] >> endobj\n`),
    ]),
};
const cache = new Map<string, Buffer>();
const file = (k: string) => {
  if (!cache.has(k)) cache.set(k, files[k]!());
  return cache.get(k)!;
};

describe('M1: hostile PDFs are bounded', () => {
  it.each(['bomb', 'amp', 'cmap', 'deep', 'widths'])('%s: stops in well under 2 s with a truncation reason', { timeout: 60_000 }, (k) => {
    const bytes = file(k);
    const t0 = Date.now();
    const r = extractPdfText(bytes);
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(2000);
    expect(r.truncated).toBeTruthy();
    expect(truncationNote(r.truncated!)).toMatch(/^\[PDF too complex or too large: text truncated \(.+\)\]$/);
  });

  it('quad: linear, and the text is still read', { timeout: 60_000 }, () => {
    const t0 = Date.now();
    const r = extractPdfText(file('quad'));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.pages[0]).toMatch(/^ab cab cab c/);
  });

  it('a bomb never allocates its full size', { timeout: 60_000 }, () => {
    const before = process.memoryUsage().rss;
    extractPdfText(file('bomb'));
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  });

  it('ordinary PDFs are unaffected', () => {
    const r = extractPdfText(pdf([...head, obj('3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n'), sobj(4, '/Filter /FlateDecode', zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 700 Td (Hello PDF world) Tj ET')))]));
    expect(r.pages).toEqual(['Hello PDF world']);
    expect(r.truncated).toBeUndefined();
  });
});

describe('M2: control characters never survive PDF extraction', () => {
  it('text and title lose OSC 52, CSI, OSC 8, C1 CSI and lone CR', () => {
    const r = extractPdfText(
      pdf(
        [
          ...head,
          obj('3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n'),
          sobj(4, '', Buffer.from('BT (hello \x1b]52;c;aGk=\x07 world \x9b2J\rfake) Tj ET', 'latin1')),
          Buffer.from('9 0 obj << /Title (EVIL\x1b]52;c;cHduZWQ=\x07\x1b[2J\x1b]8;;https://evil/\x07click\x1b]8;;\x07\x9b2J) >> endobj\n', 'latin1'),
        ],
        '<< /Root 1 0 R /Info 9 0 R >>',
      ),
    );
    const all = `${r.title}\n${r.pages.join('\n')}`;
    // eslint-disable-next-line no-control-regex -- the point of the test
    expect(all).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(r.pages[0]).toContain('hello');
  });
});

describe('M1: und mcp keeps answering while it reads a hostile PDF', () => {
  let server: http.Server;
  let origin: string;
  beforeAll(async () => {
    server = http.createServer((q, res) => {
      const k = (q.url ?? '/').slice(1).replace(/\.pdf$/, '');
      if (!files[k]) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(file(k));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it.each(['bomb', 'amp', 'deep'])('%s: navigate returns the truncation note quickly, ping is answered meanwhile', { timeout: 120_000 }, async (k) => {
    file(k); // build outside the timed part
    const und = createMcpServer({ allowPrivateNetwork: true, memory: false, engine: 'lite', outputDir: tmpDir('und-mcp-out-') });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await Promise.all([und.server.connect(st), client.connect(ct)]);
    try {
      const t0 = Date.now();
      const nav = client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/${k}.pdf` } }) as Promise<CallToolResult>;
      await client.ping();
      const r = await nav;
      const text = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(text).toContain('PDF too complex or too large');
    } finally {
      await client.close();
      await und.close();
    }
  });
});
