/**
 * `und serve`: a Chrome DevTools Protocol endpoint for Puppeteer / Playwright
 * (`puppeteer.connect`, `chromium.connectOverCDP`) with und's safety layer in front.
 *
 *   client ──WS──▶ und serve (token, Host/Origin checks, CDP filter) ──pipe──▶ Chromium
 *                                                                              │
 *                       policy proxy (SSRF / scheme / blocklist) ◀──all HTTP(S)┘
 *
 * - One fresh Chromium process (own temp profile) per WebSocket connection, so clients
 *   never share cookies, storage, cache or targets. The profile is deleted afterwards.
 * - Chromium is driven over --remote-debugging-pipe: it opens no DevTools port.
 * - Every web request goes through a loopback policy proxy (see policy-proxy.ts).
 * - Client commands pass through `filterCommand` (see cdp-filter.ts): a deny-by-default
 *   allowlist, applied identically to the root connection and every flattened session;
 *   non-flattened sessions and `Target.sendMessageToTarget` are refused.
 * - Downloads are denied for every browser context (and land in the profile if not).
 * - A watchdog on private sessions (see watchdog.ts) closes any page whose target, frame
 *   or worker ends up on file:, chrome:, devtools: and similar URLs.
 * - Token required for non-loopback binds; WebSocket upgrades carrying an `Origin`
 *   header (i.e. from a web page) are refused unless allowed; the Host header must be an
 *   IP literal, `localhost`, or an allowed name (DNS-rebinding protection).
 * - Limits: max concurrent sessions, idle timeout; graceful shutdown closes everything.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { chromium } from 'playwright-core';
import { honestUserAgent } from '../identity/user-agent.js';
import { Policy } from '../policy/policy.js';
import type { PolicyOptions } from '../policy/policy.js';
import { isIpLiteral, stripBrackets } from '../policy/ssrf.js';
import { VERSION } from '../version.js';
import type { CdpMessage } from './cdp-filter.js';
import { filterCommand } from './cdp-filter.js';
import { ChromiumProcess, pipeCall, sweepStaleProfiles } from './chromium-process.js';
import { startPolicyProxy } from './policy-proxy.js';
import type { PolicyProxy, PolicyProxyEvent } from './policy-proxy.js';
import type { WsConnection } from './ws.js';
import { acceptUpgrade, rejectUpgrade } from './ws.js';
import { TargetWatchdog } from './watchdog.js';
import type { DocumentVerdict } from './watchdog.js';

export interface ServeOptions {
  /** Bind address. Default 127.0.0.1. Non-loopback addresses require `token`. */
  host?: string;
  /** Port. Default 9222; 0 picks a free port. */
  port?: number;
  /** Shared secret: `Authorization: Bearer <token>` or `?token=<token>`. */
  token?: string;
  /** Concurrent browser sessions (default 4). */
  maxSessions?: number;
  /** Close a session after this long without CDP traffic (default 5 min). */
  idleTimeoutMs?: number;
  policy?: Policy | PolicyOptions;
  executablePath?: string;
  headless?: boolean;
  chromiumArgs?: string[];
  /** Keep Chromium's OS sandbox on (default false, like Playwright). */
  sandbox?: boolean;
  /** Allowed `Origin` values for WebSocket upgrades (default none: browsers can't connect). */
  allowOrigins?: string[];
  /** Extra Host header names accepted besides IP literals and localhost (e.g. a Docker service name). */
  allowHosts?: string[];
  /** Forward the CDP `Tracing` domain (traces include the server's Chromium command line). Default false. */
  allowTracing?: boolean;
  onLog?: (line: string) => void;
}

export interface ServeHandle {
  /** `http://host:port` (for connectOverCDP / browserURL). */
  url: string;
  /** `ws://host:port/devtools/browser` (for browserWSEndpoint; add the token yourself). */
  wsEndpoint: string;
  port: number;
  host: string;
  sessionCount(): number;
  close(): Promise<void>;
}

const OWN_ID_BASE = 2_100_000_000;

export function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host).toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function sha(s: string): Buffer {
  return crypto.createHash('sha256').update(s).digest();
}

function tokenOk(expected: string | undefined, req: http.IncomingMessage): { ok: boolean; viaQuery: boolean } {
  if (!expected) return { ok: true, viaQuery: false };
  const auth = req.headers.authorization ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  const q = new URL(req.url ?? '/', 'http://x').searchParams.get('token');
  const given = m?.[1]?.trim() ?? q ?? '';
  return { ok: crypto.timingSafeEqual(sha(given), sha(expected)), viaQuery: !m && q !== null };
}

interface Session {
  id: string;
  ws: WsConnection;
  browser: ChromiumProcess;
  lastActivity: number;
  queue: Promise<void>;
  /** Private URL watchdog; its sessions are never visible to the client. */
  watchdog: TargetWatchdog;
  /** Client `Target.createBrowserContext` calls in flight (`sessionId:id`), so new contexts get downloads denied. */
  pendingContexts: Set<string>;
  closing: boolean;
}


export async function startServe(opts: ServeOptions = {}): Promise<ServeHandle> {
  const host = opts.host ?? '127.0.0.1';
  const log = opts.onLog ?? (() => undefined);
  if (!isLoopbackHost(host) && !opts.token) {
    throw new Error(`refusing to bind ${host} without a token: set --token (or UND_SERVE_TOKEN); only loopback binds may run without one`);
  }
  if (opts.token !== undefined && opts.token.length < 16) throw new Error('token must be at least 16 characters');
  const policy = opts.policy instanceof Policy ? opts.policy : new Policy(opts.policy ?? {});
  // Profiles a killed server left behind hold cookies and history of past sessions: remove them.
  const swept = sweepStaleProfiles();
  if (swept.length) log(`removed ${swept.length} stale session profile(s) left by an earlier und serve`);
  const maxSessions = Math.max(1, opts.maxSessions ?? 4);
  const idleTimeoutMs = opts.idleTimeoutMs ?? 5 * 60_000;
  const executablePath = opts.executablePath ?? process.env.UND_CHROMIUM_EXECUTABLE ?? chromium.executablePath();
  const allowOrigins = new Set((opts.allowOrigins ?? []).map((o) => o.toLowerCase()));
  const allowHosts = new Set((opts.allowHosts ?? []).map((h) => h.toLowerCase()));

  const proxy: PolicyProxy = await startPolicyProxy(policy, {
    onEvent: (e: PolicyProxyEvent) => {
      if (!e.allowed) log(`proxy: ${e.network ? 'unreachable' : 'denied'} ${e.kind} ${e.target}: ${e.reason}`);
    },
  });

  // Probe the browser once: native UA (we append our token) and version info.
  let version: { product: string; protocolVersion: string; userAgent: string; jsVersion?: string };
  const probe = ChromiumProcess.launch({ executablePath, proxyUrl: proxy.url, headless: opts.headless, sandbox: opts.sandbox, args: opts.chromiumArgs });
  try {
    version = await pipeCall(probe, 'Browser.getVersion', {}, 30_000);
  } catch (err) {
    probe.kill();
    await probe.close(0);
    await proxy.close();
    throw new Error(`could not start Chromium at ${executablePath}: ${(err as Error).message}. Install it with \`npx playwright-core install chromium\` or set UND_CHROMIUM_EXECUTABLE.`, { cause: err });
  }
  await probe.close();
  const userAgent = honestUserAgent(undefined, version.userAgent);

  /*
   * Document gate (see watchdog.ts): with a task read scope or an origin allowlist, every
   * document request (link clicks, form posts, script navigations, redirects, iframes) is
   * checked, not only the CDP navigation commands the filter sees. Top-level documents get
   * the full static navigation check (scheme, blocklist, origin allowlist, read scope);
   * iframe documents the read scope and the blocklist.
   */
  const gateDocuments = !!policy.scope || !!policy.options.allowedOrigins?.length;
  const checkDocument = (url: string, topLevel: boolean): DocumentVerdict => {
    if (topLevel) return policy.checkUrlStatic(url, 'navigation');
    const d = policy.checkUrlStatic(url, 'request');
    if (!d.allowed) return d;
    if (!policy.inReadScope(url)) return { allowed: false, rule: 'read-scope', reason: `${new URL(url).origin} is outside the task's read scope` };
    return { allowed: true };
  };

  const sessions = new Map<string, Session>();
  let launching = 0;
  let shuttingDown = false;
  let ownId = OWN_ID_BASE;

  const hostAllowed = (req: http.IncomingMessage): boolean => {
    const raw = req.headers.host ?? '';
    let hn: string;
    try {
      hn = new URL(`http://${raw}`).hostname.toLowerCase();
    } catch {
      return false;
    }
    return isIpLiteral(hn) || hn === 'localhost' || allowHosts.has(hn);
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: shuttingDown ? 'stopping' : 'ok' }) + '\n');
      return;
    }
    if (!hostAllowed(req)) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('Host header not allowed\n');
      return;
    }
    const t = tokenOk(opts.token, req);
    if (!t.ok) {
      res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Bearer' }).end('missing or invalid token\n');
      return;
    }
    const path = u.pathname.replace(/\/+$/, '');
    if (path === '/json/version') {
      const ws = `ws://${req.headers.host}/devtools/browser${t.viaQuery ? `?token=${encodeURIComponent(opts.token!)}` : ''}`;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify(
          {
            Browser: version.product,
            'Protocol-Version': version.protocolVersion,
            'User-Agent': userAgent,
            'V8-Version': version.jsVersion ?? '',
            'und-serve': VERSION,
            webSocketDebuggerUrl: ws,
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }
    if (path === '/json' || path === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('[]\n'); // every connection gets its own browser
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
  });

  const sockets = new Set<Socket>();
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  const closeSession = async (s: Session, code: number, reason: string) => {
    if (s.closing) return;
    s.closing = true;
    sessions.delete(s.id);
    s.ws.close(code, reason);
    await s.browser.close();
    log(`session ${s.id} closed (${reason})`);
  };

  const ownSend = (s: Session, method: string, params: Record<string, unknown>, sessionId?: string) => {
    const msg: CdpMessage = { id: ownId++, method, params };
    if (sessionId) msg.sessionId = sessionId;
    s.browser.send(JSON.stringify(msg));
  };

  server.on('upgrade', async (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => undefined);
    const u = new URL(req.url ?? '/', 'http://x');
    if (shuttingDown) return rejectUpgrade(socket, 503, 'shutting down');
    if (!u.pathname.startsWith('/devtools/browser')) return rejectUpgrade(socket, 404, 'only /devtools/browser is served');
    if (!hostAllowed(req)) return rejectUpgrade(socket, 403, 'Host header not allowed');
    const origin = req.headers.origin;
    if (origin && !allowOrigins.has(origin.toLowerCase())) return rejectUpgrade(socket, 403, `Origin ${origin} not allowed (use --allow-ws-origin)`);
    if (!tokenOk(opts.token, req).ok) return rejectUpgrade(socket, 401, 'missing or invalid token');
    if (sessions.size + launching >= maxSessions) return rejectUpgrade(socket, 503, `max sessions (${maxSessions}) reached`);

    launching++;
    let browser: ChromiumProcess;
    let watchSession: string;
    try {
      browser = ChromiumProcess.launch({ executablePath, proxyUrl: proxy.url, userAgent, headless: opts.headless, sandbox: opts.sandbox, args: opts.chromiumArgs });
      try {
        await pipeCall(browser, 'Browser.getVersion', {}, 30_000);
        // Downloads are off for the default context before the client can send anything
        // (client calls are rewritten to deny, new contexts get the same below).
        await pipeCall(browser, 'Browser.setDownloadBehavior', { behavior: 'deny' }, 10_000);
        // A private browser-level session for the URL watchdog; its traffic is never forwarded.
        watchSession = (await pipeCall<{ sessionId: string }>(browser, 'Target.attachToBrowserTarget', {}, 10_000)).sessionId;
      } catch (err) {
        browser.kill();
        await browser.close(0);
        throw err;
      }
    } catch (err) {
      launching--;
      log(`session launch failed: ${(err as Error).message}`);
      return rejectUpgrade(socket, 503, 'could not start browser');
    }
    launching--;
    if (shuttingDown || socket.destroyed) {
      await browser.close();
      return socket.destroy();
    }
    const ws = acceptUpgrade(req, socket, head);
    if (!ws) {
      await browser.close();
      return;
    }
    const sid = crypto.randomUUID().slice(0, 8);
    const watchdog = new TargetWatchdog(
      watchSession,
      (method, params, sessionId) => browser.send(JSON.stringify({ id: ownId++, method, params, sessionId })),
      (l) => log(`session ${sid}: ${l}`),
      {
        checkDocument: gateDocuments ? checkDocument : undefined,
        onBlocked: (url, rule, reason) => void policy.audit({ action: 'request', sessionId: `serve:${sid}`, outcome: 'blocked', destination: url, rules: [rule], reason }).catch(() => undefined),
        onDownload: (url, filename) =>
          void policy
            .audit({ action: 'download', sessionId: `serve:${sid}`, outcome: 'denied', destination: url || undefined, rules: ['downloads-disabled'], reason: `downloads are disabled by und serve${filename ? ` (${filename.slice(0, 200)})` : ''}` })
            .catch(() => undefined),
      },
    );
    const s: Session = { id: sid, ws, browser, lastActivity: Date.now(), queue: Promise.resolve(), watchdog, pendingContexts: new Set(), closing: false };
    sessions.set(s.id, s);
    log(`session ${s.id} opened (${sessions.size}/${maxSessions}, profile ${browser.userDataDir})`);
    watchdog.start();

    browser.on('message', (text) => {
      // Only traffic the client sees counts as activity (not our own watchdog commands/events).
      let m: CdpMessage;
      try {
        m = JSON.parse(text) as CdpMessage;
      } catch {
        return;
      }
      if (typeof m.id === 'number' && m.id >= OWN_ID_BASE) return;
      if (s.watchdog.owns(m.sessionId)) {
        s.watchdog.handle(m);
        return;
      }
      const evSession = (m.params as { sessionId?: string } | undefined)?.sessionId;
      if ((m.method === 'Target.attachedToTarget' || m.method === 'Target.detachedFromTarget') && s.watchdog.owns(evSession)) return;
      if (typeof m.id === 'number' && s.pendingContexts.delete(`${m.sessionId ?? ''}:${m.id}`)) {
        const ctx = (m.result as { browserContextId?: string } | undefined)?.browserContextId;
        // Sent before the client sees the context id, so no download can start in it first.
        if (ctx) ownSend(s, 'Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: ctx, eventsEnabled: true }, s.watchdog.rootSession);
      }
      s.lastActivity = Date.now();
      ws.send(text);
    });
    browser.on('exit', () => void closeSession(s, 1011, 'browser exited'));

    ws.on('message', (text) => {
      s.lastActivity = Date.now();
      s.queue = s.queue.then(async () => {
        let m: CdpMessage;
        try {
          m = JSON.parse(text) as CdpMessage;
        } catch {
          return;
        }
        if (m.id !== undefined && (!Number.isSafeInteger(m.id) || m.id < 0 || m.id >= OWN_ID_BASE)) {
          // Ids from OWN_ID_BASE up are the server's own (their answers are never forwarded).
          ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message: `und serve: message ids must be integers below ${OWN_ID_BASE}` } }));
          return;
        }
        const target = m.sessionId ?? (m.method === 'Target.detachFromTarget' ? (m.params as { sessionId?: unknown } | undefined)?.sessionId : undefined);
        if (typeof target === 'string' && s.watchdog.owns(target)) {
          ws.send(JSON.stringify({ id: m.id, error: { code: -32001, message: 'Session not found' }, sessionId: m.sessionId }));
          return;
        }
        const r = await filterCommand(m, policy, { allowTracing: opts.allowTracing === true });
        if (r.action === 'reject') {
          log(`session ${s.id}: rejected ${m.method}: ${r.reason}`);
          const reply: CdpMessage = { id: m.id, error: { code: -32000, message: `und serve: ${r.reason}` } };
          if (m.sessionId !== undefined) reply.sessionId = m.sessionId;
          ws.send(JSON.stringify(reply));
          // A paused request whose continuation was refused would hang until the page times out:
          // fail it instead, so the client sees net::ERR_BLOCKED_BY_CLIENT right away.
          const requestId = (m.params as { requestId?: unknown } | undefined)?.requestId;
          if (m.method === 'Fetch.continueRequest' && typeof requestId === 'string') {
            ownSend(s, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, m.sessionId);
          }
          return;
        }
        if (r.note) log(`session ${s.id}: ${m.method}: ${r.note}`);
        if (m.method === 'Target.createBrowserContext' && typeof m.id === 'number') s.pendingContexts.add(`${m.sessionId ?? ''}:${m.id}`);
        browser.send(r.message === m ? text : JSON.stringify(r.message));
      });
    });
    ws.on('close', () => void closeSession(s, 1000, 'client disconnected'));
  });

  const idleTimer = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) if (now - s.lastActivity > idleTimeoutMs) void closeSession(s, 1001, 'idle timeout');
  }, Math.min(5000, Math.max(250, Math.floor(idleTimeoutMs / 4))));
  idleTimer.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 9222, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const hostForUrl = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host;
  log(`und serve listening on http://${hostForUrl}:${port} (max ${maxSessions} sessions, idle timeout ${Math.round(idleTimeoutMs / 1000)} s${opts.token ? ', token required' : ''})`);

  return {
    url: `http://${hostForUrl}:${port}`,
    wsEndpoint: `ws://${hostForUrl}:${port}/devtools/browser`,
    port,
    host,
    sessionCount: () => sessions.size,
    close: async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(idleTimer);
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([...sessions.values()].map((s) => closeSession(s, 1001, 'server shutting down')));
      for (const sock of sockets) sock.destroy();
      await stopped;
      await proxy.close();
    },
  };
}
