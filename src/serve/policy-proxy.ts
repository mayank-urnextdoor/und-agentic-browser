/**
 * Loopback HTTP forward proxy that every byte of a served Chromium's web traffic goes
 * through (`--proxy-server`, with `--proxy-bypass-list=<-loopback>` so even localhost is
 * proxied). It enforces the Policy at the network layer, independent of anything a CDP
 * client does:
 *
 * - Plain HTTP: the absolute request URL is checked (`policy.checkUrl(url, 'request')`),
 *   then forwarded with a dialer that re-checks the resolved IP at connect time.
 * - CONNECT (HTTPS, WSS, WS): host:port is checked, then the tunnel is dialled the same way.
 *
 * Denied requests get `403` with `x-und-policy: denied` (plain HTTP) or a refused tunnel.
 * Signature headers (Web Bot Auth) are added to plain-HTTP requests when the policy has a
 * signer; HTTPS is end-to-end encrypted, so it cannot be signed here.
 */
import dns from 'node:dns';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import net from 'node:net';
import { signatureHeaders } from '../identity/registry.js';
import type { Policy } from '../policy/policy.js';

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

const HOP_BY_HOP = ['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

/** A DNS lookup that refuses addresses the policy does not allow for this host:port. */
export function checkingLookup(policy: Policy, port: string) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCb) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const list = addresses as unknown as LookupAddress[];
      for (const a of list) {
        const d = policy.checkAddress(a.address, hostname, port);
        if (!d.allowed) {
          const e = Object.assign(new Error(d.reason), { code: 'EPOLICY' }) as NodeJS.ErrnoException;
          return callback(e, []);
        }
      }
      if (options.all) callback(null, list);
      else callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

export interface PolicyProxyEvent {
  kind: 'http' | 'connect';
  target: string;
  allowed: boolean;
  reason?: string;
}

export interface PolicyProxy {
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startPolicyProxy(policy: Policy, opts: { onEvent?: (e: PolicyProxyEvent) => void; timeoutMs?: number } = {}): Promise<PolicyProxy> {
  const sockets = new Set<Socket>();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const emit = (e: PolicyProxyEvent) => opts.onEvent?.(e);

  const server = http.createServer(async (req, res) => {
    const raw = req.url ?? '';
    let url: URL;
    try {
      url = new URL(raw);
      if (url.protocol !== 'http:') throw new Error('only absolute http:// URLs are proxied');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('und serve proxy: absolute http:// URL required\n');
      return;
    }
    const d = await policy.checkUrl(url.href, 'request');
    if (!d.allowed) {
      emit({ kind: 'http', target: url.href, allowed: false, reason: d.reason });
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'x-und-policy': 'denied' }).end(`blocked by und policy (${d.rule}): ${d.reason}\n`);
      return;
    }
    emit({ kind: 'http', target: url.href, allowed: true });
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.includes(k) && v !== undefined) headers[k] = v;
    Object.assign(headers, signatureHeaders(policy, req.method ?? 'GET', url.href));
    const port = url.port || '80';
    const upstream = http.request(
      {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port,
        method: req.method,
        path: url.pathname + url.search,
        headers,
        lookup: checkingLookup(policy, port) as never,
        timeout: timeoutMs,
      },
      (up) => {
        const out: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(up.headers)) if (!HOP_BY_HOP.includes(k) && v !== undefined) out[k] = v;
        res.writeHead(up.statusCode ?? 502, up.statusMessage, out);
        up.pipe(res);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('error', (err) => {
      const policyErr = (err as NodeJS.ErrnoException).code === 'EPOLICY';
      if (!res.headersSent) {
        res.writeHead(policyErr ? 403 : 502, { 'content-type': 'text/plain; charset=utf-8', ...(policyErr ? { 'x-und-policy': 'denied' } : {}) });
        res.end(`${policyErr ? 'blocked by und policy' : 'upstream error'}: ${err.message}\n`);
      } else res.destroy();
    });
    req.pipe(upstream);
  });

  server.on('connect', async (req: http.IncomingMessage, client: Socket, head: Buffer) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    const target = req.url ?? '';
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(target);
    if (!m) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const host = m[1]!;
    const port = m[2]!;
    const d = await policy.checkUrl(`https://${host}:${port}/`, 'request');
    if (!d.allowed) {
      emit({ kind: 'connect', target, allowed: false, reason: d.reason });
      client.end(`HTTP/1.1 403 Forbidden\r\nx-und-policy: denied\r\nContent-Type: text/plain\r\n\r\nblocked by und policy (${d.rule}): ${d.reason}\n`);
      return;
    }
    emit({ kind: 'connect', target, allowed: true });
    const upstream = net.connect({ host: host.replace(/^\[|\]$/g, ''), port: Number(port), lookup: checkingLookup(policy, port) as never });
    sockets.add(upstream);
    upstream.setTimeout(timeoutMs * 5, () => upstream.destroy());
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    upstream.on('error', (err) => {
      const policyErr = (err as NodeJS.ErrnoException).code === 'EPOLICY';
      if (policyErr) emit({ kind: 'connect', target, allowed: false, reason: err.message });
      if (!client.destroyed) client.end(`HTTP/1.1 ${policyErr ? '403 Forbidden' : '502 Bad Gateway'}\r\n\r\n`);
    });
    upstream.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    client.on('close', () => upstream.destroy());
  });

  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
