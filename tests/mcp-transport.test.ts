/**
 * MCP transports: Streamable HTTP (auth, Host/Origin checks, a real client session) and
 * a real stdio smoke test that spawns the built CLI (`node dist/cli/bin.js mcp`).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseMcpArgs, runMcpCommand } from '../src/cli/commands/mcp.js';
import { runCli } from '../src/cli/run.js';
import { generateToken, startHttpServer } from '../src/mcp/http.js';
import type { RunningHttpServer } from '../src/mcp/http.js';
import { createMcpServer } from '../src/mcp/server.js';
import { memoryIO, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

let srv: FixtureServer;
let prevCache: string | undefined;
beforeAll(async () => {
  prevCache = process.env.UND_CACHE_DIR;
  process.env.UND_CACHE_DIR = tmpDir('und-mcpt-cache-');
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
  if (prevCache === undefined) delete process.env.UND_CACHE_DIR;
  else process.env.UND_CACHE_DIR = prevCache;
});

const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

function raw(url: string, headers: Record<string, string>, body = INIT): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      let b = '';
      res.on('data', (c: Buffer) => (b += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('MCP over Streamable HTTP', () => {
  let running: RunningHttpServer;
  const token = generateToken();
  beforeAll(async () => {
    running = await startHttpServer(() => createMcpServer({ engine: 'lite', allowPrivateNetwork: true, memory: false }), { port: 0, token });
  });
  afterAll(async () => {
    await running.close();
  });

  it('binds to loopback and rejects requests without a valid bearer token (401)', async () => {
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const none = await raw(running.url, {});
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toContain('Bearer');
    const wrong = await raw(running.url, { authorization: `Bearer ${token}x` });
    expect(wrong.status).toBe(401);
    const res = await fetch(running.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: INIT });
    expect(res.status).toBe(401);
  });

  it('rejects foreign Origins and Host headers (403) and unknown paths (404)', async () => {
    const auth = { authorization: `Bearer ${token}` };
    expect((await raw(running.url, { ...auth, origin: 'https://evil.example' })).status).toBe(403);
    expect((await raw(running.url, { ...auth, host: 'evil.example' })).status).toBe(403);
    expect((await raw(running.url.replace('/mcp', '/other'), auth)).status).toBe(404);
    expect((await raw(running.url, { ...auth, origin: `http://127.0.0.1:${running.port}` })).status).toBe(200);
  });

  it('serves a full MCP session to a client that sends the token', async () => {
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(running.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('browser_navigate');
      const r = (await client.callTool({ name: 'browser_navigate', arguments: { url: `${srv.url}/static` } })) as CallToolResult;
      const first = r.content[0];
      expect(first?.type === 'text' ? first.text : '').toContain('Hello fixture');
      expect(running.sessions()).toBeGreaterThanOrEqual(1);
    } finally {
      await transport.terminateSession().catch(() => undefined);
      await client.close();
    }
  });

  it('refuses short tokens', async () => {
    await expect(startHttpServer(() => createMcpServer(), { port: 0, token: 'short' })).rejects.toThrow(/at least 16/);
  });
});

describe('und mcp CLI', () => {
  it('parses flags', () => {
    const c = parseMcpArgs(['--engine', 'lite', '--caps', 'pdf,upload', '--upload-root', '/tmp/x', '--allowed-origins', 'a.com,b.com', '--allowed-origins', '*.c.com', '--snapshot-mode', 'interactive', '--confirm', 'token', '--profile', 'p']);
    expect(c.options).toMatchObject({ engine: 'lite', caps: ['pdf', 'upload'], uploadRoots: ['/tmp/x'], allowedOrigins: ['a.com', 'b.com', '*.c.com'], snapshotMode: 'interactive', confirm: 'token', profileDir: 'p' });
    expect(c.http).toBeUndefined();
    expect(parseMcpArgs(['--http', '--port', '0']).http).toMatchObject({ host: '127.0.0.1', port: 0 });
    expect(parseMcpArgs(['--caps', 'all']).options.caps).toEqual(['pdf', 'evaluate', 'upload']);
    expect(() => parseMcpArgs(['--port', '1'])).toThrow(/need --http/);
    expect(() => parseMcpArgs(['--caps', 'bogus'])).toThrow(/unknown cap/);
    expect(() => parseMcpArgs(['--upload-root', 'x'])).toThrow(/--caps upload/);
  });

  it('help and usage errors', async () => {
    const m = memoryIO();
    expect(await runMcpCommand(['--help'], m.io)).toBe(0);
    expect(m.out).toContain('und mcp --http');
    const e = memoryIO();
    expect(await runCli(['mcp', '--bogus'], e.io)).toBe(2);
    expect(e.err).toContain("Unknown option '--bogus'");
  });

  const bin = path.join(import.meta.dirname, '..', 'dist', 'cli', 'bin.js');
  it.skipIf(!fs.existsSync(bin))('stdio smoke test: spawns node dist/cli/bin.js mcp and drives it', { timeout: 60_000 }, async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, 'mcp', '--engine', 'lite', '--allow-private-network'],
      env: { ...(process.env as Record<string, string>), UND_CACHE_DIR: tmpDir('und-mcp-stdio-') },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (c: Buffer) => (stderr += c.toString()));
    const client = new Client({ name: 'stdio-smoke', version: '1.0.0' });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()).toMatchObject({ name: 'und-agentic-browser' });
      const tools = (await client.listTools()).tools;
      expect(tools.length).toBeGreaterThanOrEqual(20);
      const r = (await client.callTool({ name: 'browser_navigate', arguments: { url: `${srv.url}/static` } })) as CallToolResult;
      const first = r.content[0];
      expect(first?.type === 'text' ? first.text : '').toMatch(/link "Docs" \[ref=e\d+\]/);
      expect(stderr).toContain('ready on stdio');
    } finally {
      await client.close();
    }
  });
});
