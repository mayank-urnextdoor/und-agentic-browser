/**
 * Vault-secret leakage review: a `secret:name` value must never come back in snapshots,
 * MCP tool results, recordings (flows / Playwright export), errors or the audit log, even
 * when the page echoes it back into its own text, title, URL or an error.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrowser, JsonlAuditLog } from '../src/index.js';
import { createMcpServer } from '../src/mcp/server.js';
import { exportPlaywright, Recorder } from '../src/record/index.js';
import { hasChromium, tmpDir } from './helpers.js';

const SECRET = 'Vault-Leak-Canary-5a7b';

/** A page that echoes whatever is typed into its form back everywhere it can. */
const PAGE = `<!doctype html><html><head><title>Echo</title></head><body><main>
<form method="get" action="/echo"><label for="u">Account name</label><input id="u" name="u">
<label for="pw">Password</label><input id="pw" name="pw" type="password"><button type="submit">Sign in</button></form></main></body></html>`;

let srv: http.Server;
let origin: string;
beforeAll(async () => {
  srv = http.createServer((q, r) => {
    const u = new URL(q.url ?? '/', 'http://x');
    if (u.pathname === '/echo') {
      const all = [...u.searchParams.values()].join(' | ');
      r.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html><head><title>You typed ${all}</title></head><body><p>Echo: ${all}</p><a href="/x?v=${encodeURIComponent(all)}">again ${Buffer.from(all).toString('base64')}</a></body></html>`);
      return;
    }
    r.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => srv.close(() => r())));

describe.skipIf(!hasChromium)('vault secrets do not leak (library + recorder + audit)', () => {
  it('snapshots, page text, recordings, the Playwright export and the audit log never contain the value', { timeout: 60_000 }, async () => {
    const dir = tmpDir('und-leak-');
    const auditFile = path.join(dir, 'audit.jsonl');
    const asked: string[] = [];
    const b = await createBrowser({
      engine: 'chromium',
      memory: false,
      policy: { allowPrivateNetwork: true, vault: { acct: { value: SECRET, origins: [origin] } }, audit: new JsonlAuditLog(auditFile, { warnUnkeyed: false }), confirm: async (_a, _r, sum) => (asked.push(sum.text), true) },
    });
    try {
      const p = await b.newPage();
      const rec = new Recorder(p, { name: 'leak' });
      await p.goto(`${origin}/`);
      let snap = await p.snapshot();
      const ref = (n: string) => Object.values(snap.refs).find((r) => r.name === n)!.ref;
      await p.fill(ref('Password'), 'secret:acct');
      await p.fill(ref('Account name'), 'secret:acct'); // non-secret field (human approved)
      await p.click(ref('Sign in'));
      // The echo page's URL carries the value (GET form): every action from here reports it scrubbed.
      snap = await p.snapshot();
      await p.click(Object.values(snap.refs).find((r) => r.role === 'link')!.ref);
      snap = await p.snapshot();
      const outputs = [snap.text, JSON.stringify(snap.refs), await p.text(), await p.markdown(), JSON.stringify(await p.links()), await p.content(), p.url(), JSON.stringify(p.safetyStatus())];
      rec.stop();
      const flow = rec.flow();
      outputs.push(JSON.stringify(flow), exportPlaywright(flow), ...asked);
      for (const o of outputs) {
        expect(o).not.toContain(SECRET);
        expect(o).not.toContain(Buffer.from(SECRET).toString('base64').replace(/=+$/, ''));
      }
    } finally {
      await b.close();
    }
    const log = fs.readFileSync(auditFile, 'utf8');
    expect(log).not.toContain(SECRET);
    expect(log).toContain('acct'); // the secret's name is logged, never its value
  });
});

describe('vault secrets do not leak through MCP results', () => {
  it('browser_type with secret:name, then reading the echo page, returns no secret value', async () => {
    const prev = { v: process.env.UND_SECRET_ACCT, o: process.env.UND_SECRET_ACCT_ORIGINS };
    process.env.UND_SECRET_ACCT = SECRET;
    process.env.UND_SECRET_ACCT_ORIGINS = origin;
    const und = createMcpServer({ engine: 'lite', allowPrivateNetwork: true, memory: false, outputDir: tmpDir('und-mcp-out-') });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
    const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept', content: { approve: true } }));
    await Promise.all([und.server.connect(st), client.connect(ct)]);
    const all: string[] = [];
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[] };
      const t = r.content.map((c) => c.text ?? '').join('\n');
      all.push(t);
      return t;
    };
    try {
      const nav = await call('browser_navigate', { url: `${origin}/` });
      const refOf = (text: string, name: string) => new RegExp(`"${name}"[^\\n]*?\\[ref=(e\\d+)\\]`).exec(text)![1]!;
      await call('browser_type', { ref: refOf(nav, 'Password'), text: 'secret:acct' });
      await call('browser_type', { ref: refOf(nav, 'Account name'), text: 'secret:acct' });
      await call('browser_click', { ref: refOf(nav, 'Sign in') });
      await call('browser_snapshot');
      await call('browser_tabs', { action: 'list' });
      for (const t of all) expect(t).not.toContain(SECRET);
      expect(all.join('\n')).toMatch(/Echo/);
    } finally {
      await client.close();
      await und.close();
      if (prev.v === undefined) Reflect.deleteProperty(process.env, 'UND_SECRET_ACCT');
      else process.env.UND_SECRET_ACCT = prev.v;
      if (prev.o === undefined) Reflect.deleteProperty(process.env, 'UND_SECRET_ACCT_ORIGINS');
      else process.env.UND_SECRET_ACCT_ORIGINS = prev.o;
    }
  });
});
