/**
 * CLI QA regressions: exit codes (0 ok, 1 error, 2 usage, 3 policy, 4 HTTP error), HTTP
 * error bodies, binary responses, scrape reporting (policy before robots, ok:false for
 * non-2xx, safety flags), flag aliases, bare host names, network vs policy errors.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import { normalizeUrl } from '../src/cli/common.js';
import { satisfiesMinimum } from '../src/cli/commands/doctor.js';
import { safetyPolicyOptions } from '../src/cli/safety-flags.js';
import { memoryIO, tmpDir } from './helpers.js';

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

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

let server: http.Server;
let base: string;
const seen: { path: string; headers: http.IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: u.pathname, headers: req.headers });
    const send = (status: number, type: string, body: string | Buffer, extra: http.OutgoingHttpHeaders = {}) => {
      res.writeHead(status, { 'content-type': type, ...extra });
      res.end(body);
    };
    switch (u.pathname) {
      case '/robots.txt':
        return send(200, 'text/plain', 'User-agent: *\nAllow: /\n');
      case '/shell':
        return send(200, 'text/html', '<html><head><title>App</title><script src="/app.js"></script></head><body><div id="root">Loading...</div></body></html>');
      case '/secrets':
        return send(200, 'text/html', '<html><head><title>Secrets</title></head><body><main><h1>Account</h1><p>Card on file 4111 1111 1111 1111 for billing.</p><form><label>Password <input type="password" value="hunter2-secret"></label><label>OTP <input name="otp" value="123456"></label></form></main></body></html>');
      case '/ok':
        return send(200, 'text/html', '<html><head><title>OK</title></head><body><main><h1>Fine page</h1><p>Plenty of ordinary text on this page.</p></main></body></html>');
      case '/missing':
        return send(404, 'text/html', '<html><head><title>Not found</title></head><body><h1>Missing page</h1><p>Try the search instead.</p></body></html>');
      case '/boom':
        return send(500, 'text/plain', 'internal error details');
      case '/data.json':
        return send(200, 'application/json', '{"a":1,"list":[1,2],"nested":{"b":"c"}}');
      case '/notes.txt':
        return send(200, 'text/plain; charset=utf-8', 'line one\n  indented line two\n');
      case '/doc.pdf':
        return send(200, 'application/pdf', makePdf(['Quarterly report', 'Revenue (net) grew 12%']));
      case '/scan.pdf':
        return send(200, 'application/pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n'));
      case '/pixel.png':
        return send(200, 'image/png', PNG);
      case '/blob':
        return send(200, 'application/octet-stream', Buffer.from([0, 1, 2, 3, 0, 255]));
      case '/cookie-psl':
        // Domain= equal to the host: browsers keep it (host-only when the domain is a public suffix).
        return send(200, 'text/html', '<html><body><p>cookie page with some words</p></body></html>', { 'set-cookie': 'k=v; Domain=127.0.0.1; Path=/' });
      default:
        return send(404, 'text/plain', 'no');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.UND_CACHE_DIR ??= tmpDir('und-qa-cache-');
});
afterAll(async () => {
  await new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
});

const run = async (...args: string[]) => {
  const m = memoryIO();
  const code = await runCli(args, m.io);
  return { code, out: m.out, err: m.err };
};
const lite = ['--engine', 'lite', '--allow-private-network'];
describe('CLI exit codes and HTTP errors', () => {
  it('fetch of a 404 prints the body, reports the status on stderr and exits 4', async () => {
    const r = await run('fetch', `${base}/missing`, ...lite);
    expect(r.code).toBe(4);
    expect(r.out).toContain('Missing page');
    expect(r.err).toBe(`und: HTTP 404 Not Found for ${base}/missing\n`);
    const e = await run('fetch', `${base}/boom`, ...lite);
    expect(e.code).toBe(4);
    expect(e.out).toContain('internal error details');
    expect(e.err).toContain('HTTP 500 Internal Server Error');
  });

  it('scrape marks non-2xx records ok:false (body kept) and exits 4 when every URL failed with HTTP errors', async () => {
    const r = await run('scrape', `${base}/missing`, `${base}/ok`, ...lite, '--rate-limit-ms', '0', '--dump', 'text');
    expect(r.code).toBe(0); // partial success
    const recs = r.out.trim().split('\n').map((l) => JSON.parse(l) as { url: string; ok: boolean; status: number; error?: string; data?: string });
    const missing = recs.find((x) => x.url.endsWith('/missing'))!;
    expect(missing).toMatchObject({ ok: false, status: 404, error: 'HTTP 404 Not Found' });
    expect(missing.data).toContain('Missing page');
    expect(recs.find((x) => x.url.endsWith('/ok'))!.ok).toBe(true);
    const all = await run('scrape', `${base}/missing`, ...lite, '--rate-limit-ms', '0');
    expect(all.code).toBe(4);
  });

  it('und with no arguments prints help on stderr and exits 2; --help on stdout exits 0', async () => {
    const r = await run();
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('und fetch <url>');
    const h = await run('--help');
    expect(h.code).toBe(0);
    expect(h.out).toContain('Exit codes: 0 ok, 1 error');
    expect(h.out).toContain('und identity init|show|set|directory|sign');
  });

  it('--engine with an unknown name is a usage error (exit 2) listing valid engines', async () => {
    const r = await run('fetch', `${base}/ok`, '--engine', 'chromum', '--allow-private-network');
    expect(r.code).toBe(2);
    expect(r.err).toContain('did you mean "chromium"');
    expect(r.err).toContain('auto, lite, obscura, lightpanda, cdp, chromium');
    const cdp = await run('fetch', `${base}/ok`, '--engine', 'cdp', '--cdp-endpoint', 'http://127.0.0.1:1', '--allow-private-network');
    expect(cdp.code).toBe(1);
    expect(cdp.err).toMatch(/ENGINE_UNAVAILABLE.*engine "cdp" is not available: \S/);
  });

  it('und audit --help prints the audit usage', async () => {
    const r = await run('audit', '--help');
    expect(r.code).toBe(0);
    expect(r.out).toContain('und audit verify <file>');
  });

  it('doctor checks the engines.node range from package.json (>=22.12)', () => {
    expect(satisfiesMinimum('22.11.0', '>=22.12')).toBe(false);
    expect(satisfiesMinimum('22.12.0', '>=22.12')).toBe(true);
    expect(satisfiesMinimum('24.1.0', '>=22.12')).toBe(true);
    expect(satisfiesMinimum('21.9.9', '>=22')).toBe(false);
  });

  it('bare host names get a scheme', () => {
    expect(normalizeUrl('example.com')).toBe('https://example.com');
    expect(normalizeUrl('example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(normalizeUrl('localhost:3000/x')).toBe('http://localhost:3000/x');
    expect(normalizeUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeUrl('http://x.test/')).toBe('http://x.test/');
    expect(normalizeUrl('file:///etc/passwd')).toBe('file:///etc/passwd');
    expect(normalizeUrl('foo')).toBe('foo');
  });
});
describe('non-HTML responses', () => {
  it('JSON is pretty-printed in a fenced block; text/plain is printed as is', async () => {
    const j = await run('fetch', `${base}/data.json`, ...lite);
    expect(j.code).toBe(0);
    expect(j.out).toContain('```');
    expect(j.out).toContain('"nested": {\n');
    const t = await run('fetch', `${base}/notes.txt`, ...lite, '--dump', 'text');
    expect(t.out).toContain('line one\n  indented line two');
  });

  it('PDF text is extracted; a PDF without text gets a clear message', async () => {
    const r = await run('fetch', `${base}/doc.pdf`, ...lite);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Quarterly report');
    expect(r.out).toContain('Revenue (net) grew 12%');
    expect(r.out).not.toContain('%PDF');
    const s = await run('fetch', `${base}/scan.pdf`, ...lite);
    expect(s.code).toBe(1);
    expect(s.out).toBe('');
    expect(s.err).toContain('und: application/pdf response has no extractable text');
    expect(s.err).toContain('--output file.pdf');
  });

  it('images and octet-stream are refused with a message; --output file.png saves the bytes', async () => {
    const r = await run('fetch', `${base}/pixel.png`, ...lite);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toContain('image/png response is binary');
    expect(r.err).toContain('--output file.png');
    const b = await run('fetch', `${base}/blob`, ...lite);
    expect(b.code).toBe(1);
    expect(b.err).toContain('application/octet-stream response is binary');
    const file = path.join(tmpDir(), 'pixel.png');
    const o = await run('fetch', `${base}/pixel.png`, ...lite, '--output', file);
    expect(o.code).toBe(0);
    expect(fs.readFileSync(file).equals(PNG)).toBe(true);
    expect(o.err).toContain(`saved ${PNG.length} bytes (image/png)`);
  });
});

describe('scrape: policy before robots, safety flags', () => {
  it('a URL the policy refuses is reported as a policy block with its rule, not as robots', async () => {
    const r = await run('scrape', `${base}/ok`, '--engine', 'lite', '--rate-limit-ms', '0');
    expect(r.code).toBe(3);
    const rec = JSON.parse(r.out.trim()) as { skipped: string; rule: string; error: string };
    expect(rec.skipped).toBe('policy');
    expect(rec.rule).toBe('ssrf');
    expect(rec.error).toContain('--allow-private-network');
  });

  it('honours --block-host / --blocked-hosts and the read scope', async () => {
    const b = await run('scrape', `${base}/ok`, ...lite, '--blocked-hosts', '127.0.0.1', '--rate-limit-ms', '0');
    expect(JSON.parse(b.out.trim())).toMatchObject({ ok: false, skipped: 'policy', rule: 'blocked-host' });
    const s = await run('scrape', `${base}/ok`, ...lite, '--scope-read', 'https://elsewhere.example', '--rate-limit-ms', '0');
    expect(JSON.parse(s.out.trim())).toMatchObject({ ok: false, skipped: 'policy', rule: 'read-scope' });
  });

  it('warns about flags scrape ignores', async () => {
    const r = await run('scrape', `${base}/ok`, ...lite, '--screenshot', 'x.png', '--rate-limit-ms', '0');
    expect(r.err).toContain('--screenshot is not supported by scrape');
  });

  it('flag aliases map onto the same policy options', () => {
    const a = safetyPolicyOptions({ 'block-host': ['a.example'], 'blocked-hosts': ['b.example,c.example'], 'allowed-origins': ['https://x.example'] });
    expect(a.blockedHosts).toEqual(['a.example', 'b.example', 'c.example']);
    expect(a.allowedOrigins).toEqual(['https://x.example']);
    expect(a.hintStyle).toBe('cli');
  });
});

describe('CLI network errors', () => {
  it('CLI: a name that does not resolve exits 1 with NETWORK_ERROR', async () => {
    const r = await run('fetch', 'https://nonexistent.invalid/', '--engine', 'lite');
    expect(r.code).toBe(1);
    expect(r.err).toContain('NETWORK_ERROR');
    expect(r.err).not.toContain('POLICY_VIOLATION');
  });
});

describe('CLI warnings', () => {
  it('fetch prints app-shell warnings on stderr (markdown has no warnings of its own)', async () => {
    const r = await run('fetch', `${base}/shell`, ...lite);
    expect(r.err).toContain('und: warning: page looks like an unrendered JavaScript app shell');
  });

  it('the redaction warning counts every redacted value the agent sees', async () => {
    const r = await run('fetch', `${base}/secrets`, ...lite, '--dump', 'snapshot');
    const shown = (r.out.replace(/^# - \[redacted\].*$/m, '').match(/\[REDACTED\]/g) ?? []).length;
    expect(shown).toBeGreaterThanOrEqual(3);
    expect(r.out).toContain(`[redacted] ${shown} secret-looking value(s) were redacted`);
  });
});
