/**
 * DNS-pinning forward proxy for browser engines (SSRF / DNS-rebinding defence).
 *
 * Request interception sees URLs, not sockets: Chromium resolves hostnames itself after our
 * check, so a hostname that answered "public" to the policy check can answer "127.0.0.1"
 * to the browser a moment later (DNS rebinding), and sub-resource redirect hops never reach
 * the interception layer at all. Pointing the browser context at this local proxy moves
 * every connection (navigations, sub-resources, every redirect hop, WebSockets,
 * Playwright's own `route.fetch`) through one place that:
 *
 *   1. resolves the hostname once with the policy's resolver,
 *   2. checks every resolved address (`Policy.checkConnectTarget`), and
 *   3. connects to exactly those addresses, so a second DNS answer is never used.
 *
 * Chromium sends `CONNECT host:port` for TLS and WebSockets and absolute-form requests for
 * plain HTTP; both are handled.
 *
 * Refusals and network failures are kept apart. A policy refusal answers `403` and is
 * reported through `onBlock`. A host that does not resolve or refuses the connection is not a
 * policy matter: the proxy fails the request the way a network would (it drops the
 * connection, for CONNECT and plain HTTP alike), never with a page, and records the real
 * cause on the Policy (`net::ERR_NAME_NOT_RESOLVED`, `net::ERR_CONNECTION_REFUSED`) so the
 * page's NavigationError can name it. The proxy listens on 127.0.0.1 only. Trade-offs (vs
 * `--host-resolver-rules`, which can only pin a static list at launch) are documented in
 * docs/security-model.md.
 */
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Policy } from '../policy/policy.js';

export interface ProxyBlock {
  host: string;
  port: string;
  rule: string;
  reason: string;
}

export interface PinningProxyOptions {
  /** Called whenever the policy refuses a connection (not for network failures). */
  onBlock?: (b: ProxyBlock) => void;
  /** Called when a target cannot be reached (DNS failure, connection refused, timeout). */
  onNetworkError?: (e: { host: string; port: string; code: string; reason: string }) => void;
  /** Connect timeout per address (ms). Default 15000. */
  connectTimeoutMs?: number;
}

const HOP_BY_HOP = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade']);

/** Chromium's name for a socket error, so messages read like the browser's own. */
function netCode(err: unknown): string {
  switch ((err as NodeJS.ErrnoException)?.code) {
    case 'ECONNREFUSED':
      return 'ERR_CONNECTION_REFUSED';
    case 'ECONNRESET':
      return 'ERR_CONNECTION_RESET';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'ERR_ADDRESS_UNREACHABLE';
    case 'ETIMEDOUT':
      return 'ERR_CONNECTION_TIMED_OUT';
    default:
      return /timeout/i.test((err as Error)?.message ?? '') ? 'ERR_CONNECTION_TIMED_OUT' : 'ERR_CONNECTION_FAILED';
  }
}

function splitAuthority(authority: string, defaultPort: string): { host: string; port: string } {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    const host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    return { host, port: rest.startsWith(':') ? rest.slice(1) : defaultPort };
  }
  const i = authority.lastIndexOf(':');
  if (i > 0 && /^\d+$/.test(authority.slice(i + 1))) return { host: authority.slice(0, i), port: authority.slice(i + 1) };
  return { host: authority, port: defaultPort };
}

export class PinningProxy {
  private readonly policy: Policy;
  private readonly opts: PinningProxyOptions;
  private server: http.Server | undefined;
  private readonly sockets = new Set<net.Socket | Duplex>();
  /** Connections refused so far (most recent last, capped). */
  readonly blocked: ProxyBlock[] = [];

  constructor(policy: Policy, opts: PinningProxyOptions = {}) {
    this.policy = policy;
    this.opts = opts;
  }

  /** Start listening on 127.0.0.1 (random port). Returns the proxy URL for the browser. */
  async start(): Promise<string> {
    const server = http.createServer((req, res) => void this.onRequest(req, res));
    server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void this.onConnect(req, socket, head));
    server.on('connection', (s: net.Socket) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
      s.on('error', () => undefined);
    });
    server.on('clientError', (_err, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    for (const sock of this.sockets) sock.destroy();
    this.sockets.clear();
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  private block(host: string, port: string, rule: string, reason: string): void {
    const b = { host, port, rule, reason };
    this.blocked.push(b);
    if (this.blocked.length > 100) this.blocked.shift();
    this.opts.onBlock?.(b);
  }

  /** Resolve + check once, then connect to one of the checked addresses (never re-resolving). */
  private async dial(host: string, port: string): Promise<net.Socket> {
    // Strict task scope (`subresources: 'read'`): every connection must target the read scope.
    // Request interception never sees WebSockets; their CONNECT tunnels are checked here.
    if (this.policy.scope?.subresources === 'read' && !this.policy.inReadScopeAuthority(host, port)) {
      const reason = `${host}:${port} is outside the task's read scope`;
      this.block(host, port, 'read-scope', reason);
      throw Object.assign(new Error(reason), { blocked: true });
    }
    const d = await this.policy.checkConnectTarget(host, port);
    if (!d.allowed) {
      if (d.network) {
        this.networkError(host, port, 'ERR_NAME_NOT_RESOLVED', d.reason);
        throw Object.assign(new Error(d.reason), { network: true });
      }
      this.block(host, port, d.rule, d.reason);
      throw Object.assign(new Error(d.reason), { blocked: true });
    }
    let lastErr: unknown;
    for (const ip of d.addresses) {
      try {
        return await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect({ host: ip, port: Number(port) });
          const timer = setTimeout(() => s.destroy(new Error(`connect timeout to ${ip}:${port}`)), this.opts.connectTimeoutMs ?? 15_000);
          s.once('connect', () => {
            clearTimeout(timer);
            this.policy.clearNetworkError(host);
            s.removeListener('error', reject);
            resolve(s);
          });
          s.once('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
        });
      } catch (err) {
        lastErr = err;
      }
    }
    const reason = `could not connect to ${host}:${port}: ${(lastErr as Error)?.message ?? 'no address answered'}`;
    this.networkError(host, port, netCode(lastErr), reason);
    throw Object.assign(new Error(reason), { network: true });
  }

  private networkError(host: string, port: string, code: string, reason: string): void {
    this.policy.noteNetworkError(host, code, reason);
    this.opts.onNetworkError?.({ host, port, code, reason });
  }

  private async onConnect(req: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    this.sockets.add(client);
    client.on('error', () => undefined);
    client.on('close', () => this.sockets.delete(client));
    const { host, port } = splitAuthority(req.url ?? '', '443');
    let upstream: net.Socket;
    try {
      upstream = await this.dial(host, port);
    } catch (err) {
      // Policy refusal: 403. Network failure: drop the connection without an answer. A 502
      // would come back as a page: Playwright's route.fetch (used for documents) hands a
      // failed CONNECT's response back as if the site had sent it.
      if ((err as { blocked?: boolean }).blocked) client.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nblocked by und policy');
      else client.destroy();
      return;
    }
    this.sockets.add(upstream);
    upstream.on('close', () => this.sockets.delete(upstream));
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
      if (target.protocol !== 'http:') throw new Error('only absolute http:// URLs are proxied');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('bad proxy request');
      return;
    }
    const port = target.port || '80';
    let sock: net.Socket;
    try {
      sock = await this.dial(target.hostname.replace(/^\[|\]$/g, ''), port);
    } catch (err) {
      if ((err as { blocked?: boolean }).blocked) {
        if (!res.headersSent) res.writeHead(403, { 'content-type': 'text/plain' }).end('blocked by und policy');
        return;
      }
      // Network failure: drop the connection (the browser reports a network error, not a 502 page).
      req.socket.destroy();
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
    headers.connection = 'close';
    const up = http.request({
      method: req.method,
      path: target.pathname + target.search,
      headers,
      setHost: false,
      createConnection: () => sock,
    });
    up.on('response', (r) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(r.headers)) if (!HOP_BY_HOP.has(k.toLowerCase()) && v !== undefined) out[k] = v;
      res.writeHead(r.statusCode ?? 502, r.statusMessage, out);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end();
    });
    req.pipe(up);
  }
}
