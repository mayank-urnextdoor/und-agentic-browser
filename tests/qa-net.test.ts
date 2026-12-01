/**
 * Lite engine and network layer QA regressions: non-HTML responses (PDF text, pretty JSON,
 * binary bodies never rendered as text), browser-like Sec-Fetch headers on navigations, and
 * restored cookies for hosts tough-cookie treats as public suffixes, and the network cause on
 * Chromium route aborts.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiteSession, liteContentKind } from '../src/engines/lite.js';
import { extractPdfText } from '../src/net/pdf-text.js';
import { Policy } from '../src/policy/policy.js';

/** A minimal one-page PDF with a FlateDecode content stream and a standard (WinAnsi) font. */
function makePdf(lines: string[]): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td ${lines.map((l, i) => `${i ? '0 -16 Td ' : ''}(${l.replace(/[()\\]/g, (c) => '\\' + c)}) Tj`).join(' ')} ET`;
  const stream = zlib.deflateSync(Buffer.from(content, 'latin1'));
  const objs: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>'),
    Buffer.concat([Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, Buffer.from('\nendstream')]),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    Buffer.from('<< /Title (QA fixture PDF) >>'),
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let pos = parts[0]!.length;
  objs.forEach((o, i) => {
    offsets.push(pos);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
    parts.push(b);
    pos += b.length;
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${pos}\n%%EOF\n`));
  return Buffer.concat(parts);
}

let server: http.Server;
let base: string;
const seen: { path: string; headers: http.IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: u.pathname, headers: req.headers });
    if (u.pathname === '/doc.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      return res.end(makePdf(['Quarterly report', 'Revenue (net) grew 12%']));
    }
    if (u.pathname === '/data.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"a":1,"nested":{"b":"c"}}');
    }
    if (u.pathname === '/pixel.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><head><title>OK</title></head><body><main><h1>Fine page</h1><p>Plenty of ordinary text on this page.</p></main></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
});

describe('lite: non-HTML responses', () => {
  it('extractPdfText reads title and pages', () => {
    const t = extractPdfText(makePdf(['Hello PDF', 'Second line']));
    expect(t.title).toBe('QA fixture PDF');
    expect(t.pages[0]).toBe('Hello PDF\nSecond line');
  });

  it('content kinds', () => {
    expect(liteContentKind('application/problem+json')).toBe('json');
    expect(liteContentKind('text/csv')).toBe('text');
    expect(liteContentKind('image/svg+xml')).toBe('html');
    expect(liteContentKind('application/octet-stream', Buffer.from('%PDF-1.7 ...'))).toBe('pdf');
    expect(liteContentKind('application/octet-stream', Buffer.from('plain words'))).toBe('text');
    expect(liteContentKind('video/mp4')).toBe('binary');
  });

  it('PDF text, pretty JSON and binary bodies render sensibly (never as raw bytes)', async () => {
    const s = await LiteSession.create({ policy: new Policy({ allowPrivateNetwork: true }), id: 'n', timeoutMs: 5000 });
    await s.goto(`${base}/doc.pdf`);
    const md = await s.markdown();
    expect(md).toContain('Quarterly report');
    expect(md).not.toContain('%PDF');
    await s.goto(`${base}/data.json`);
    expect(await s.markdown()).toContain('"nested": {');
    await s.goto(`${base}/pixel.png`);
    const png = await s.text();
    expect(png).toContain('image/png response');
    expect(png).not.toContain('PNG');
  });
});

describe('lite request headers and cookies', () => {
  it('top-level navigations send Sec-Fetch-Mode: navigate / Sec-Fetch-Dest: document', async () => {
    seen.length = 0;
    const s = await LiteSession.create({ policy: new Policy({ allowPrivateNetwork: true }), id: 't', timeoutMs: 5000 });
    await s.goto(`${base}/ok`);
    const h = seen.find((s) => s.path === '/ok')!.headers;
    expect(h['sec-fetch-mode']).toBe('navigate');
    expect(h['sec-fetch-dest']).toBe('document');
    expect(h['x-und-fetch-dest']).toBeUndefined();
  });

  it('restored host-only cookies survive hosts tough-cookie treats as public suffixes', async () => {
    const s = await LiteSession.create({ policy: new Policy(), id: 't', timeoutMs: 5000 });
    const warnings: string[] = [];
    const onWarn = (w: Error) => warnings.push(w.message);
    process.on('warning', onWarn);
    try {
      const cookie = { path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' as const };
      await s.setCookies([
        { name: 'sid', value: '1', domain: 'httpbin.org', ...cookie },
        { name: 'app', value: '2', domain: 'myapp.herokuapp.com', ...cookie },
        { name: 'dev', value: '3', domain: 'app.test', ...cookie },
        { name: 'dom', value: '4', domain: '.httpbin.org', ...cookie },
      ]);
      const names = (await s.cookies()).map((c) => `${c.name}@${c.domain}`).sort();
      expect(names).toEqual(['app@myapp.herokuapp.com', 'dev@app.test', 'dom@httpbin.org', 'sid@httpbin.org']);
      await new Promise((r) => setTimeout(r, 10));
      expect(warnings.some((w) => w.includes('"dom"') && w.includes('restored as host-only'))).toBe(true);
    } finally {
      process.off('warning', onWarn);
    }
  });
});

describe('chromium route aborts carry the network cause', () => {
  it('maps the net::ERR_* code the pinning proxy recorded to a Playwright abort code', async () => {
    const { abortCode } = await import('../src/engines/chromium.js');
    const p = new Policy();
    p.noteNetworkError('gone.example', 'ERR_NAME_NOT_RESOLVED', 'could not resolve gone.example');
    p.noteNetworkError('[::1]', 'ERR_CONNECTION_REFUSED', 'refused');
    expect(abortCode(p.recentNetworkError('https://gone.example/a.js')?.code)).toBe('namenotresolved');
    expect(abortCode(p.recentNetworkError('http://[::1]:9/x')?.code)).toBe('connectionrefused');
    expect(abortCode(p.recentNetworkError('https://fine.example/')?.code)).toBe('failed');
    expect(['ERR_CONNECTION_RESET', 'ERR_ADDRESS_UNREACHABLE', 'ERR_CONNECTION_TIMED_OUT', 'ERR_CONNECTION_FAILED', 'ERR_SOMETHING_NEW'].map(abortCode)).toEqual([
      'connectionreset',
      'addressunreachable',
      'timedout',
      'connectionfailed',
      'failed',
    ]);
  });
});
