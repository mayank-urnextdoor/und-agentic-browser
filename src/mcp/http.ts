/**
 * Streamable HTTP transport for `und mcp --http`.
 *
 * Defaults are for a single local user: bind to 127.0.0.1, require a bearer token on every
 * request, reject foreign Host headers (DNS rebinding) and browser Origins that are not
 * explicitly allowed. Each MCP session gets its own server and its own browser.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { UndMcpServer } from './server.js';

export interface HttpServerOptions {
  host?: string;
  port?: number;
  /** Bearer token. Required (generate one with `generateToken()`). */
  token: string;
  /** Browser origins allowed to call the endpoint (exact `scheme://host:port`). */
  allowedOrigins?: string[];
  /** Max concurrent MCP sessions (each owns a browser). Default 8. */
  maxSessions?: number;
  /** Max request body bytes. Default 4 MiB. */
  maxBodyBytes?: number;
  /** Close sessions idle for this long (ms). Default 30 minutes. */
  idleMs?: number;
}

export interface RunningHttpServer {
  url: string;
  port: number;
  host: string;
  sessions(): number;
  close(): Promise<void>;
}

export function generateToken(): string {
  return randomBytes(24).toString('base64url');
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackHost(h: string): boolean {
  return LOOPBACK_NAMES.has(h.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function sameToken(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function deny(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

async function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startHttpServer(factory: () => UndMcpServer, opts: HttpServerOptions): Promise<RunningHttpServer> {
  if (!opts.token || opts.token.length < 16) throw new Error('an HTTP bearer token of at least 16 characters is required');
  const host = opts.host ?? '127.0.0.1';
  const maxSessions = opts.maxSessions ?? 8;
  const maxBody = opts.maxBodyBytes ?? 4 * 1024 * 1024;
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; mcp: UndMcpServer; seen: number }>();
  const idleMs = opts.idleMs ?? 30 * 60_000;
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.seen > idleMs) {
        sessions.delete(id);
        void s.transport.close().catch(() => undefined);
        void s.mcp.close();
      }
    }
  }, Math.min(60_000, idleMs));
  sweeper.unref();
  let port = opts.port ?? 8931;
  const loopbackBind = isLoopbackHost(host);

  const originAllowed = (origin: string): boolean => {
    if ((opts.allowedOrigins ?? []).includes(origin)) return true;
    try {
      const u = new URL(origin);
      return loopbackBind && isLoopbackHost(u.hostname) && Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === port;
    } catch {
      return false;
    }
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== '/mcp') return deny(res, 404, 'not found: the MCP endpoint is /mcp');
    // DNS rebinding: a loopback server only answers to loopback host names.
    const hostHeader = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (loopbackBind && !isLoopbackHost(hostHeader)) return deny(res, 403, 'forbidden host');
    const origin = req.headers.origin;
    if (origin && !originAllowed(origin)) return deny(res, 403, 'forbidden origin');
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!m || !sameToken(m[1]!, opts.token)) {
      return deny(res, 401, 'unauthorized: send Authorization: Bearer <token>', { 'www-authenticate': 'Bearer realm="und-mcp"' });
    }

    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    let body: unknown;
    if (req.method === 'POST') {
      let raw: string;
      try {
        raw = await readBody(req, maxBody);
      } catch (err) {
        return deny(res, (err as { status?: number }).status ?? 400, (err as Error).message);
      }
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
        return;
      }
    }

    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return deny(res, 404, 'unknown or expired session; re-initialize');
      s.seen = Date.now();
      await s.transport.handleRequest(req, res, body);
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) return deny(res, 400, 'bad request: no valid session id (initialize first)');
    if (sessions.size >= maxSessions) return deny(res, 503, 'too many sessions');

    const mcp = factory();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, mcp, seen: Date.now() });
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id && sessions.get(id)?.transport === transport) sessions.delete(id);
      void mcp.close();
    };
    await mcp.server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) deny(res, 500, `internal error: ${(err as Error).message}`);
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  const shownHost = host.includes(':') ? `[${host}]` : host;
  return {
    url: `http://${shownHost}:${port}/mcp`,
    port,
    host,
    sessions: () => sessions.size,
    async close() {
      clearInterval(sweeper);
      const all = [...sessions.values()];
      sessions.clear();
      await Promise.all(all.map(async (s) => {
        await s.transport.close().catch(() => undefined);
        await s.mcp.close();
      }));
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
