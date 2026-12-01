/**
 * Regression tests for the second security review (2026-12), terminal and host handling:
 *   M2  terminal escape injection: text/markdown/links outputs and every stderr line lose
 *       control characters (OSC 52, CSI 2J, OSC 8, 8-bit CSI U+009B, lone CR); raw HTML only
 *       on a terminal; MCP tool results too; replay's --approve-origin line.
 *   M3  host comparisons are canonical: trailing dot (`evil.example.`, `localhost.`) and IDN
 *       (`bücher.example`) no longer bypass blockedHosts / --block-host, sensitiveOrigins match.
 *   L1  approveWithin / --approve-origin are exact origins: no widening to http or other ports.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli, terminalSafe } from '../src/cli/run.js';
import { Result } from '../src/mcp/format.js';
import { approveWithin, ConfirmationRequiredError, Policy } from '../src/advanced.js';
import type { ConfirmationSummary, GateAction } from '../src/advanced.js';
import { canonicalHost, exactOrigin, hostMatches, matchesAnyOrigin } from '../src/policy/origin.js';
import { sanitizeForTerminal } from '../src/policy/untrusted.js';
import { hasChromium, memoryIO, tmpDir } from './helpers.js';

// eslint-disable-next-line no-control-regex -- the point of these tests
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const OSC52 = '\x1b]52;c;cHduZWQ=\x07';
const NASTY = `T${OSC52}\x1b[2J\x1b]8;;https://evil.example/\x07link\x1b]8;;\x07 \x9b2J fake\roverwrite`;

let server: http.Server;
let port: number;
let prevCache: string | undefined;
beforeAll(async () => {
  prevCache = process.env.UND_CACHE_DIR;
  process.env.UND_CACHE_DIR = tmpDir('und-sec2-cache-');
  server = http.createServer((q, r) => {
    if (q.url === '/esc') {
      r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return r.end(`<html><head><title>${NASTY}</title></head><body><h1>Hi ${NASTY}</h1><p>para \x9b2J end</p><a href="/x">${NASTY}</a></body></html>`);
    }
    if (q.url === '/esctxt') {
      r.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return r.end(`plain ${NASTY} end`);
    }
    r.writeHead(200, { 'content-type': 'text/html' });
    r.end('<html><head><title>ok</title></head><body><p>reached</p></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  if (prevCache === undefined) delete process.env.UND_CACHE_DIR;
  else process.env.UND_CACHE_DIR = prevCache;
});

const run = async (...args: string[]) => {
  const m = memoryIO();
  const code = await runCli(args, m.io);
  return { code, out: m.out, err: m.err };
};

describe('M2: sanitizeForTerminal', () => {
  it('removes OSC 52, CSI, OSC 8, C1 CSI, DEL and lone CR; keeps newline and tab', () => {
    const s = sanitizeForTerminal(`a\tb\n${NASTY}\r\nz\x7f`);
    expect(s).not.toMatch(CONTROL);
    expect(s).toContain('a\tb\n');
    expect(s.endsWith('\nz')).toBe(true);
    expect(sanitizeForTerminal('x\ny\tz', { singleLine: true })).toBe('x y z');
  });

  it('stderr is always clean; stdout only when it is a terminal', () => {
    const m = memoryIO();
    const safe = terminalSafe(m.io);
    safe.stderr.write(NASTY);
    safe.stdout.write(NASTY);
    expect(m.err).not.toMatch(CONTROL);
    expect(m.out).toBe(NASTY); // a pipe / file gets raw bytes (e.g. --dump html)
    let tty = '';
    const t = terminalSafe({ stdout: Object.assign({ write: (s: string) => (tty += s) }, { isTTY: true }), stderr: m.io.stderr });
    t.stdout.write(NASTY);
    expect(tty).not.toMatch(CONTROL);
  });

  it('MCP tool results carry no control characters', () => {
    const r = new Result().line('trusted line').pageRaw(NASTY).build();
    const text = (r.content[0] as { text: string }).text;
    expect(text).not.toMatch(CONTROL);
    expect(text).toContain('trusted line');
  });
});

describe('M2: und fetch output', () => {
  it.each(['markdown', 'text', 'links', 'snapshot'])('--dump %s never prints control characters (lite)', { timeout: 60_000 }, async (dump) => {
    const r = await run('fetch', `http://127.0.0.1:${port}/esc`, '--engine', 'lite', '--allow-private-network', '--dump', dump);
    expect(r.code).toBe(0);
    expect(r.out).not.toMatch(CONTROL);
    expect(r.err).not.toMatch(CONTROL);
    expect(r.out.length).toBeGreaterThan(5);
  });

  it('text/plain bodies too; --dump json escapes C1 (same JSON value)', { timeout: 60_000 }, async () => {
    const t = await run('fetch', `http://127.0.0.1:${port}/esctxt`, '--engine', 'lite', '--allow-private-network');
    expect(t.out).toContain('plain');
    expect(t.out).not.toMatch(CONTROL);
    const j = await run('fetch', `http://127.0.0.1:${port}/esc`, '--engine', 'lite', '--allow-private-network', '--dump', 'json');
    expect(j.out).not.toMatch(CONTROL);
    expect(() => JSON.parse(j.out) as unknown).not.toThrow();
  });

  it('und scrape records lose control characters', { timeout: 60_000 }, async () => {
    const r = await run('scrape', `http://127.0.0.1:${port}/esc`, '--engine', 'lite', '--allow-private-network', '--ignore-robots', '--rate-limit-ms', '0');
    expect(r.out).not.toMatch(CONTROL);
    expect(r.err).not.toMatch(CONTROL);
  });
});

describe('M2: replay --approve-origin approval line', () => {
  it('a page-controlled target name cannot write escapes to stderr', async () => {
    const lines: string[] = [];
    const p = new Policy({
      resolve: async () => ['93.184.216.34'],
      confirm: approveWithin({ origins: ['https://app.example.com'], onApprove: (a, s) => lines.push(sanitizeForTerminal(`und: pre-approved: ${a.kind} on ${s.target}`, { singleLine: true })) }),
    });
    await p.authorize({ kind: 'click', sessionId: 's', pageUrl: 'https://app.example.com/', ref: 'e1', target: { role: 'button', name: `Delete account${OSC52}\x1b[2K\rharmless` } } as GateAction);
    expect(lines.join('')).not.toMatch(CONTROL);
  });
});

describe('M3: canonical host comparisons', () => {
  const resolve = async () => ['93.184.216.34'];
  it('canonicalHost: lowercase, punycode, one trailing dot', () => {
    expect(canonicalHost('EVIL.example.')).toBe('evil.example');
    expect(canonicalHost('bücher.example')).toBe('xn--bcher-kva.example');
    expect(canonicalHost('*.Bücher.example.')).toBe('*.xn--bcher-kva.example');
    expect(canonicalHost('[::1]')).toBe('[::1]');
    expect(hostMatches('localhost', 'localhost.')).toBe(true);
    expect(hostMatches('*.tracker.example', 'a.tracker.example.')).toBe(true);
  });

  it.each(['https://evil.example./', 'https://EVIL.example./x', 'https://a.tracker.example./', 'https://evil.example.:443/', 'https://xn--bcher-kva.example/', 'https://bücher.example/'])('blockedHosts blocks %s', async (u) => {
    const p = new Policy({ resolve, blockedHosts: ['evil.example', '*.tracker.example', 'bücher.example'] });
    const d = await p.checkUrl(u);
    expect(d.allowed).toBe(false);
    expect(!d.allowed && d.rule).toBe('blocked-host');
    const c = await p.checkConnectTarget(new URL(u).hostname, '443');
    expect(c.allowed).toBe(false);
  });

  it('localhost. is a loopback name (SSRF), also at connect time', async () => {
    const p = new Policy({ resolve: async () => ['127.0.0.1'] });
    const d = await p.checkUrl('http://localhost.:8080/');
    expect(!d.allowed && d.rule).toBe('ssrf');
    expect((await p.checkConnectTarget('localhost.', '8080')).allowed).toBe(false);
    // trustedHosts compare canonically too
    const t = new Policy({ resolve: async () => ['127.0.0.1'], trustedHosts: ['localhost:8080'] });
    expect((await t.checkUrl('http://localhost.:8080/')).allowed).toBe(true);
  });

  it('Unicode sensitiveOrigins match the punycode URL pages carry (and its trailing-dot form)', () => {
    expect(matchesAnyOrigin(['https://bücher.example'], 'https://xn--bcher-kva.example/account')).toBe(true);
    expect(matchesAnyOrigin(['bücher.example'], 'https://bücher.example./x')).toBe(true);
    expect(matchesAnyOrigin(['https://bücher.example'], 'https://buecher.example/')).toBe(false);
  });

  it.each(['lite', ...(hasChromium ? ['chromium'] : [])])('und fetch http://localhost.:PORT --block-host localhost is blocked (%s)', { timeout: 120_000 }, async (engine) => {
    const r = await run('fetch', `http://localhost.:${port}/`, '--engine', engine, '--allow-private-network', '--block-host', 'localhost');
    expect(r.code).toBe(3);
    expect(r.out).not.toContain('reached');
    expect(r.err).toMatch(/blocklist|blocked/);
    const ok = await run('fetch', `http://127.0.0.1:${port}/`, '--engine', engine, '--allow-private-network', '--block-host', 'localhost');
    expect(ok.out).toContain('reached');
  });
});

describe('L1: approveWithin origins are exact', () => {
  const page = 'https://app.example.com/inbox';
  const summary = (dest: string): ConfirmationSummary => ({ action: 'goto', page, destination: dest, data: [], rules: ['rule-of-two'], reasons: ['r'], text: '' });
  const act = (url: string): GateAction => ({ kind: 'goto', sessionId: 's', pageUrl: page, url, destination: url });

  it.each([
    ['app.example.com', 'http://app.example.com/', false],
    ['app.example.com', 'https://app.example.com:4444/', false],
    ['app.example.com', 'https://app.example.com/x', 'auto'],
    ['https://app.example.com', 'https://app.example.com:4444/', false],
    ['https://app.example.com', 'http://app.example.com/', false],
    ['https://app.example.com', 'https://app.example.com:443/y', 'auto'],
    ['http://localhost:3000', 'http://localhost:3001/', false],
    ['https://*.example.com', 'https://app.example.com/', 'auto'],
    ['https://*.example.com', 'https://app.example.com:8443/', false],
  ] as const)('%s vs %s', async (origin, dest, expected) => {
    const h = approveWithin({ origins: [origin] });
    const pageFor = new URL(dest).origin === new URL(page).origin ? page : dest;
    expect(await h({ ...act(dest), pageUrl: pageFor }, 'r', { ...summary(dest), page: pageFor })).toBe(expected);
  });

  it('exactOrigin: scheme-less input is https with a note; non-http refused', () => {
    expect(exactOrigin('app.example.com')).toEqual({ origin: 'https://app.example.com:443', note: expect.stringContaining('no scheme') as unknown as string });
    expect(exactOrigin('http://localhost:3000').origin).toBe('http://localhost:3000');
    expect(() => exactOrigin('file:///etc')).toThrow();
  });

  it('a Policy with approveWithin(app.example.com) still asks for an http:// destination', async () => {
    const p = new Policy({ resolve: async () => ['93.184.216.34'], sensitive: true, confirm: approveWithin({ origins: ['app.example.com'] }) });
    p.safety.noteUntrusted(page);
    await expect(p.authorize(act('http://app.example.com/'))).rejects.toBeInstanceOf(ConfirmationRequiredError);
    await expect(p.authorize(act('https://app.example.com/ok'))).resolves.toBeUndefined();
  });

  it('und replay --approve-origin prints a note for a bare host', { timeout: 60_000 }, async () => {
    const dir = tmpDir('und-sec2-flow-');
    const fs = await import('node:fs');
    const file = `${dir}/f.json`;
    fs.writeFileSync(file, JSON.stringify({ version: 1, name: 'x', steps: [] }));
    const r = await run('replay', file, '--engine', 'lite', '--allow-private-network', '--approve-origin', 'app.example.com');
    expect(r.err).toContain('has no scheme: treated as https://app.example.com:443');
  });
});
