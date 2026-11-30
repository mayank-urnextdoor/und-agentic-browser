/**
 * Cross-feature integration: MCP <-> safety (scope, Rule of Two via the token broker), MCP
 * <-> live view (hand-off, audit tail), live view <-> hash-chained audit, und serve <-> task
 * scope. Each feature has its own suite; these tests pin down how they work together.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseMcpArgs } from '../src/cli/commands/mcp.js';
import { createBrowser, JsonlAuditLog, LiveHub, Policy, startPolicyProxy, verifyAuditFile } from '../src/advanced.js';
import { createMcpServer } from '../src/mcp/server.js';
import type { McpServerOptions } from '../src/mcp/options.js';
import { hasChromium, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

let srv: FixtureServer;
/** Same server under another origin (localhost vs 127.0.0.1). */
let other: string;
let prevDisabled: string | undefined;

beforeAll(async () => {
  srv = await startServer();
  other = `http://localhost:${srv.port}`;
  // Deterministic engines: Chromium for JS (a locally installed obscura would be picked first).
  prevDisabled = process.env.UND_DISABLE_ENGINES;
  process.env.UND_DISABLE_ENGINES = 'obscura,lightpanda';
});
afterAll(async () => {
  await srv.close();
  if (prevDisabled === undefined) delete process.env.UND_DISABLE_ENGINES;
  else process.env.UND_DISABLE_ENGINES = prevDisabled;
});

async function connect(opts: McpServerOptions = {}) {
  const und = createMcpServer({ allowPrivateNetwork: true, memory: false, outputDir: tmpDir('und-int-out-'), ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'int-test', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([und.server.connect(st), client.connect(ct)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = r.content[0];
    return { r, text: first && first.type === 'text' ? first.text : '', isError: r.isError === true };
  };
  return {
    und,
    call,
    close: async () => {
      await client.close();
      await und.close();
    },
  };
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('und mcp safety flags', () => {
  it('maps --scope-read/--scope-write/--strict-scope/--sensitive/--audit/--live onto server options', () => {
    const { options } = parseMcpArgs(['--scope-read', 'https://a.example,https://b.example', '--scope-write', 'https://a.example', '--strict-scope', '--sensitive', 'https://bank.example,all', '--audit', 'audit.jsonl', '--live']);
    expect(options.scope).toEqual({ read: ['https://a.example', 'https://b.example'], write: ['https://a.example'], subresources: 'read' });
    expect(options.sensitive).toBe(true);
    expect(options.sensitiveOrigins).toEqual(['https://bank.example']);
    expect(options.auditLog).toBe('audit.jsonl');
    expect(options.live).toEqual({ port: 0 });
    expect(() => parseMcpArgs(['--scope-write', 'https://a.example'])).toThrow(/needs --scope-read/);
  });
});

describe('MCP with the safety layer (lite engine)', () => {
  it('the task read scope blocks navigation outside it', async () => {
    const s = await connect({ engine: 'lite', scope: { read: [srv.url] } });
    try {
      expect((await s.call('browser_navigate', { url: `${srv.url}/static` })).isError).toBe(false);
      const out = await s.call('browser_navigate', { url: `${other}/static` });
      expect(out.isError).toBe(true);
      expect(out.text).toMatch(/read scope/);
    } finally {
      await s.close();
    }
  });

  it('Rule of Two asks once through the token broker; the single-use token approves exactly that call', async () => {
    const audit = path.join(tmpDir('und-int-audit-'), 'audit.jsonl');
    const s = await connect({ engine: 'lite', sensitive: true, auditLog: audit });
    try {
      await s.call('browser_navigate', { url: `${srv.url}/static` }); // untrusted input (A); sensitive (B) declared
      const first = await s.call('browser_navigate', { url: `${other}/static` }); // external action (C)
      expect(first.text).toContain('CONFIRMATION REQUIRED');
      const sc = first.r.structuredContent as { confirm_token: string; categories: string[] };
      expect(sc.categories).toEqual(['rule-of-two']);
      expect(first.text).toContain('Safety rules: rule-of-two');
      const token = sc.confirm_token;
      // A token is bound to the exact call: other arguments do not consume it.
      const wrong = await s.call('browser_navigate', { url: `${other}/docs`, confirm_token: token });
      expect(wrong.text).toContain('CONFIRMATION REQUIRED');
      const ok = await s.call('browser_navigate', { url: `${other}/static`, confirm_token: token });
      expect(ok.isError).toBe(false);
      expect(ok.text).toContain('Hello fixture');
      // Single use.
      const again = await s.call('browser_navigate', { url: `${srv.url}/static`, confirm_token: token });
      expect(again.text).toMatch(/CONFIRMATION REQUIRED|unknown, expired or already used/);
      const v = verifyAuditFile(audit);
      expect(v.ok).toBe(true);
      const entries = fs.readFileSync(audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { outcome: string; rules?: string[] });
      expect(entries.some((e) => e.outcome === 'confirmed' && e.rules?.includes('rule-of-two'))).toBe(true);
      expect(entries.some((e) => e.outcome === 'rejected' && e.rules?.includes('rule-of-two'))).toBe(true);
    } finally {
      await s.close();
    }
  });
});

describe('live view audit tail', () => {
  it('shows the hash-chained entries exactly as the JSONL log wrote them', async () => {
    const file = path.join(tmpDir('und-int-live-'), 'audit.jsonl');
    const hub = new LiveHub({});
    const browser = await createBrowser({ engine: 'lite', memory: false, policy: hub.policyOptions({ allowPrivateNetwork: true, audit: new JsonlAuditLog(file) }) });
    try {
      hub.attach(browser);
      const page = await browser.newPage();
      await page.goto(`${srv.url}/static`);
      await page.snapshot();
      const tail = hub.state().audit;
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { seq: number; hash: string });
      expect(tail.length).toBe(lines.length);
      expect(tail.map((e) => [e.seq, e.hash])).toEqual(lines.map((e) => [e.seq, e.hash]));
      expect(verifyAuditFile(file).ok).toBe(true);
    } finally {
      await browser.close();
      await hub.close();
    }
  });

  it('chains entries in memory when no log file is configured', async () => {
    const hub = new LiveHub({});
    const browser = await createBrowser({ engine: 'lite', memory: false, policy: hub.policyOptions({ allowPrivateNetwork: true }) });
    try {
      hub.attach(browser);
      const page = await browser.newPage();
      await page.goto(`${srv.url}/static`);
      const tail = hub.state().audit;
      expect(tail.length).toBeGreaterThan(0);
      tail.forEach((e, i) => {
        expect(e.seq).toBe(i);
        expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
        if (i > 0) expect(e.prev).toBe(tail[i - 1]!.hash);
      });
    } finally {
      await browser.close();
      await hub.close();
    }
  });
});

describe('und serve policy proxy', () => {
  it('applies the task scope: strict read scope and write scope for plain HTTP', async () => {
    const policy = new Policy({ allowPrivateNetwork: true, scope: { read: [srv.url], write: [], subresources: 'read' } });
    const proxy = await startPolicyProxy(policy);
    const viaProxy = (url: string, method = 'GET') =>
      new Promise<number>((resolve, reject) => {
        const p = new URL(proxy.url);
        const req = http.request({ host: p.hostname, port: p.port, method, path: url, headers: { host: new URL(url).host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    try {
      expect(await viaProxy(`${srv.url}/static`)).toBe(200);
      expect(await viaProxy(`${other}/static`)).toBe(403); // outside the read scope
      expect(await viaProxy(`${srv.url}/static`, 'POST')).toBe(403); // outside the (empty) write scope
    } finally {
      await proxy.close();
    }
  });
});

describe.skipIf(!hasChromium)('MCP with the live view (chromium)', () => {
  it('browser_handoff hands the page to the human in the live view, headless', { timeout: 180_000 }, async () => {
    const s = await connect({ engine: 'chromium', live: { port: 0 } });
    let liveUrl = '';
    s.und.controller.onLiveUrl = (u) => (liveUrl = u);
    try {
      const nav = await s.call('browser_navigate', { url: `${srv.url}/dynamic` });
      expect(nav.isError).toBe(false);
      expect(liveUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
      expect(nav.text).not.toContain(liveUrl); // the token-bearing URL is for the human, not the model
      const hub = s.und.controller.liveHub!;
      const pending = s.call('browser_handoff', { reason: 'Solve the CAPTCHA' });
      const h = await waitFor(() => hub.activeHandoff());
      expect(h.reason).toBe('Solve the CAPTCHA');
      expect(hub.finishHandoff(h.id, 'done')).toBe(true);
      const res = await pending;
      expect(res.isError).toBe(false);
      expect(res.text).toContain('finished the hand-off in the live view');
      // The live view's audit tail carries the chained entries of the MCP session's policy.
      expect(hub.state().audit.some((e) => e.action === 'goto' && typeof e.hash === 'string')).toBe(true);
    } finally {
      await s.close();
    }
  });
});
