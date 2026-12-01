/**
 * Live view HTTP server. Loopback only.
 *
 * Security model:
 * - Binds to 127.0.0.1 / ::1 only; any other bind address is refused.
 * - Access needs a secret. Programmatic clients send `Authorization: Bearer <token>` (the
 *   `token`, never put in a URL). People open `url`, which carries a separate one-time link
 *   token (`/?token=...`): the first use swaps it for a fresh random session cookie and a new
 *   link token is minted (`url` then returns the new one, `onUrl` is told), so a URL left in
 *   browser history or a log is dead once opened. Opening a used link again in a browser that
 *   already holds a session simply continues that session.
 * - The session cookie (HttpOnly, SameSite=Strict) is scoped to a random path (`/s/<random>`)
 *   the UI is served under: cookies are not port-specific, and without the path every other
 *   server on 127.0.0.1 the browser visits would receive it. No credentials: 401. Wrong: 403.
 * - Host header must be the loopback address and port we listen on (DNS-rebinding guard).
 * - State-changing requests are POST with a JSON body, same Origin, and are rejected for
 *   cross-site Sec-Fetch-Site values (CSRF guard on top of SameSite=Strict).
 * - Strict CSP (no inline script/style, no external origins, no framing), nosniff,
 *   no-referrer, no-store.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { LiveHub } from './hub.js';
import { LiveHub as Hub } from './hub.js';
import { CLIENT_JS } from './ui/client.js';
import { LIVE_HTML } from './ui/html.js';
import { LIVE_CSS } from './ui/styles.js';

export interface LiveServerOptions {
  /** Loopback address to bind: `127.0.0.1` (default) or `::1`. */
  host?: string;
  /** Port (default 0: random free port). */
  port?: number;
  /** Access token (default: 24 random bytes, base64url). */
  token?: string;
}

export const LIVE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': LIVE_CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_BODY = 16 * 1024;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class LiveServer {
  readonly hub: LiveHub;
  readonly token: string;
  private readonly host: string;
  private readonly wantPort: number;
  private server: http.Server | undefined;
  private port = 0;
  private readonly clients = new Set<http.ServerResponse>();
  private readonly offs: (() => void)[] = [];
  private frameTimer: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  /** Last authenticated state / frame poll (clients without EventSource poll instead). */
  private lastPoll = 0;
  /** One-time token of the current `url`. */
  private linkToken = randomBytes(24).toString('base64url');
  /** Live browser sessions (cookie values), oldest first. */
  private readonly sessions = new Set<string>();
  /** Random path the UI is served under; the session cookie is scoped to it. */
  readonly basePath = `/s/${randomBytes(16).toString('base64url')}/`;
  /** Called with the new `url` whenever the previous one was used. */
  onUrl: ((url: string) => void) | undefined;

  constructor(hub: LiveHub, opts: LiveServerOptions = {}) {
    const host = opts.host ?? '127.0.0.1';
    if (!LOOPBACK.has(host)) throw new Error(`live view only binds to loopback (127.0.0.1 or ::1), not ${host}`);
    this.hub = hub;
    this.host = host === 'localhost' ? '127.0.0.1' : host;
    this.wantPort = opts.port ?? 0;
    this.token = opts.token ?? randomBytes(24).toString('base64url');
  }

  /** `http://127.0.0.1:<port>` */
  get origin(): string {
    return `http://${this.host.includes(':') ? `[${this.host}]` : this.host}:${this.port}`;
  }

  /** URL to open in a browser: single use (a fresh one is minted once it has been opened). */
  get url(): string {
    return `${this.origin}/?token=${this.linkToken}`;
  }

  /** True while someone has the live view open (an event stream, or a poll in the last 10 s). */
  get watching(): boolean {
    return this.clients.size > 0 || Date.now() - this.lastPoll < 10_000;
  }

  private get cookieName(): string {
    return `und_live_${this.port}`;
  }

  async start(): Promise<string> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) this.send(res, 500, 'internal error');
        else res.end();
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.wantPort, this.host, () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    const onState = () => this.broadcast('state', JSON.stringify(this.hub.state()));
    const onFrame = () => {
      // Coalesce frames: at most ~12 per second to every client.
      if (this.frameTimer) return;
      this.frameTimer = setTimeout(() => {
        this.frameTimer = undefined;
        const f = this.hub.frame;
        if (f) this.broadcast('frame', JSON.stringify({ data: f.data, width: f.width, height: f.height }), true);
      }, 80);
    };
    this.hub.events.on('state', onState);
    this.hub.events.on('frame', onFrame);
    this.offs.push(() => this.hub.events.off('state', onState), () => this.hub.events.off('frame', onFrame));
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) c.write(': ping\n\n');
    }, 15_000);
    this.heartbeat.unref();
    return this.url;
  }

  private send(res: http.ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}): void {
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, ...extra });
    res.end(body);
  }

  private allowedHosts(): Set<string> {
    const p = this.port;
    return new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]);
  }

  private authorized(req: http.IncomingMessage): 'ok' | 'missing' | 'wrong' {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) return safeEqual(auth.slice(7).trim(), this.token) ? 'ok' : 'wrong';
    const cookies = (req.headers.cookie ?? '').split(';').map((c) => c.trim());
    const prefix = this.cookieName + '=';
    const c = cookies.find((x) => x.startsWith(prefix));
    if (!c) return 'missing';
    return this.hasSession(c.slice(prefix.length)) ? 'ok' : 'wrong';
  }

  private hasSession(value: string): boolean {
    let ok = false;
    for (const s of this.sessions) if (safeEqual(value, s)) ok = true;
    return ok;
  }

  private sessionFrom(req: http.IncomingMessage): boolean {
    const prefix = this.cookieName + '=';
    const c = (req.headers.cookie ?? '')
      .split(';')
      .map((x) => x.trim())
      .find((x) => x.startsWith(prefix));
    return !!c && this.hasSession(c.slice(prefix.length));
  }

  private async readJson(req: http.IncomingMessage): Promise<unknown> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 });
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw Object.assign(new Error('invalid JSON'), { status: 400 });
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!this.allowedHosts().has(host)) return this.send(res, 403, 'forbidden: unexpected Host header');
    const url = new URL(req.url ?? '/', this.origin);
    // The UI lives under the random base path (the cookie's scope); the API answers at both.
    const path = url.pathname.startsWith(this.basePath) ? `/${url.pathname.slice(this.basePath.length)}` : url.pathname;

    // Link exchange: /?token=<one-time> -> new session cookie, redirect to drop the token.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      const theme = url.searchParams.get('theme');
      const next = `${this.basePath}${theme && /^(light|dark|system)$/.test(theme) ? `?theme=${theme}` : ''}`;
      if (!safeEqual(url.searchParams.get('token') ?? '', this.linkToken)) {
        // A used link opened again in a browser that already has a session: carry on.
        if (this.sessionFrom(req)) {
          res.writeHead(303, { ...SECURITY_HEADERS, location: next });
          res.end();
          return;
        }
        return this.send(res, 403, 'forbidden: wrong or already used link (each live view link works once; und prints a fresh one when an approval or hand-off is waiting)');
      }
      const session = randomBytes(24).toString('base64url');
      this.sessions.add(session);
      if (this.sessions.size > 32) this.sessions.delete(this.sessions.values().next().value!);
      this.linkToken = randomBytes(24).toString('base64url');
      try {
        this.onUrl?.(this.url);
      } catch {
        /* observers never break the exchange */
      }
      res.writeHead(303, {
        ...SECURITY_HEADERS,
        location: next,
        'set-cookie': `${this.cookieName}=${session}; HttpOnly; SameSite=Strict; Path=${this.basePath.slice(0, -1)}`,
      });
      res.end();
      return;
    }

    const auth = this.authorized(req);
    if (auth === 'missing') {
      return this.send(res, 401, 'unauthorized: open the live view URL printed by und (it contains an access token)', 'text/plain; charset=utf-8', { 'www-authenticate': 'Bearer realm="und-live"' });
    }
    if (auth === 'wrong') return this.send(res, 403, 'forbidden: wrong token');

    if (req.method === 'GET') {
      switch (path) {
        case '/':
          return this.send(res, 200, LIVE_HTML, 'text/html; charset=utf-8');
        case '/assets/app.js':
          return this.send(res, 200, CLIENT_JS, 'text/javascript; charset=utf-8');
        case '/assets/app.css':
          return this.send(res, 200, LIVE_CSS, 'text/css; charset=utf-8');
        case '/api/state':
          this.lastPoll = Date.now();
          return this.send(res, 200, JSON.stringify(this.hub.state()), 'application/json; charset=utf-8');
        case '/api/frame': {
          // Polling fallback for browsers without EventSource (or when the stream fails).
          this.lastPoll = Date.now();
          const f = this.hub.frame;
          return this.send(res, 200, f ? JSON.stringify({ data: f.data, width: f.width, height: f.height }) : 'null', 'application/json; charset=utf-8');
        }
        case '/api/events':
          return this.openEvents(res);
        default:
          return this.send(res, 404, 'not found');
      }
    }
    if (req.method !== 'POST') return this.send(res, 405, 'method not allowed', 'text/plain; charset=utf-8', { allow: 'GET, POST' });

    // CSRF guards for state-changing requests.
    const origin = req.headers.origin;
    if (origin !== undefined && !this.allowedHosts().has(origin.replace(/^http:\/\//, '').toLowerCase())) return this.send(res, 403, 'forbidden: cross-origin request');
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return this.send(res, 403, 'forbidden: cross-site request');
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return this.send(res, 415, 'expected application/json');

    let body: Record<string, unknown>;
    try {
      const raw = await this.readJson(req);
      if (!raw || typeof raw !== 'object') throw Object.assign(new Error('expected a JSON object'), { status: 400 });
      body = raw as Record<string, unknown>;
    } catch (err) {
      return this.send(res, (err as { status?: number }).status ?? 400, (err as Error).message);
    }
    const id = typeof body.id === 'string' ? body.id : '';
    switch (path) {
      case '/api/confirm': {
        if (body.decision !== 'approve' && body.decision !== 'deny') return this.send(res, 400, 'decision must be approve or deny');
        const ok = this.hub.decide(id, body.decision === 'approve');
        return ok ? this.send(res, 200, '{"ok":true}', 'application/json') : this.send(res, 404, 'no pending confirmation with that id');
      }
      case '/api/handoff/done': {
        const ok = this.hub.finishHandoff(id, 'done');
        return ok ? this.send(res, 200, '{"ok":true}', 'application/json') : this.send(res, 404, 'no active hand-off with that id');
      }
      case '/api/handoff/input': {
        const ev = Hub.parseInput(body.event);
        if (!ev) return this.send(res, 400, 'invalid input event');
        if (this.hub.activeHandoff()?.id !== id) return this.send(res, 409, 'no active hand-off with that id');
        try {
          await this.hub.input(id, ev);
        } catch (err) {
          return this.send(res, 409, (err as Error).message.split('\n')[0] ?? 'input failed');
        }
        return this.send(res, 200, '{"ok":true}', 'application/json');
      }
      default:
        return this.send(res, 404, 'not found');
    }
  }

  private openEvents(res: http.ServerResponse): void {
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
    res.write(`event: state\ndata: ${JSON.stringify(this.hub.state())}\n\n`);
    const f = this.hub.frame;
    if (f) res.write(`event: frame\ndata: ${JSON.stringify({ data: f.data, width: f.width, height: f.height })}\n\n`);
  }

  private broadcast(event: string, data: string, droppable = false): void {
    for (const c of this.clients) {
      // Frames are dropped for clients that are not keeping up; state never is.
      if (droppable && c.writableNeedDrain) continue;
      c.write(`event: ${event}\ndata: ${data}\n\n`);
    }
  }

  async close(): Promise<void> {
    for (const off of this.offs) off();
    if (this.frameTimer) clearTimeout(this.frameTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.clients) c.end();
    this.clients.clear();
    const s = this.server;
    this.server = undefined;
    if (s) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  }
}
