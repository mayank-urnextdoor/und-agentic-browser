/**
 * SSRF-safe HTTP client used by the `lite` engine, robots.txt and the scraper.
 *
 * Every hop (initial URL and each redirect) is checked by the Policy before it is
 * requested, and the socket dialer re-validates the resolved IP at connect time, so a
 * hostname that resolves to a public IP during the check and a private IP when
 * connecting (DNS rebinding) is still refused.
 */
import { effectiveTimeout } from '../config.js';
import dns from 'node:dns';
import type { LookupAddress } from 'node:dns';
import { Agent, fetch } from 'undici';
import type { CookieJar } from 'tough-cookie';
import { NavigationError, PolicyViolationError } from '../errors.js';
import type { Policy } from '../policy/policy.js';
import { isPublicIp } from '../policy/ssrf.js';
import { signatureHeaders } from '../identity/registry.js';
import { honestUserAgent } from '../identity/user-agent.js';

export interface SafeFetchOptions {
  policy: Policy;
  userAgent?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  maxRedirects?: number;
  cookieJar?: CookieJar;
  /** Maximum body size in bytes (default 15 MB). */
  maxBytes?: number;
  /** Policy kind for the first hop. */
  kind?: 'navigation' | 'request';
  /** Called for each redirect target before it is requested (throw to refuse the hop). */
  onRedirect?: (next: string, from: string) => Promise<void>;
}

export interface SafeFetchResult {
  url: string;
  finalUrl: string;
  status: number;
  headers: Headers;
  contentType: string;
  body: string;
  bytes: number;
  redirects: string[];
  truncated: boolean;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

const agents = new WeakMap<Policy, Agent>();

/** One undici Agent per Policy, with a dialer that enforces the policy on resolved IPs. */
export function policyAgent(policy: Policy): Agent {
  let a = agents.get(policy);
  if (a) return a;
  const lookup = (hostname: string, options: dns.LookupOptions, callback: LookupCb) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const list = addresses as unknown as LookupAddress[];
      // The port-specific trust rule was already enforced by policy.assertUrl() for this hop;
      // here we only need to know whether the host is trusted at all.
      const trusted = policy.allowPrivateNetwork || policy.isTrustedHostAnyPort(hostname);
      if (!trusted) {
        for (const addr of list) {
          if (!isPublicIp(addr.address)) {
            const e = new PolicyViolationError('ssrf', hostname, `${hostname} resolved to non-public address ${addr.address} at connect time`);
            return callback(e as unknown as NodeJS.ErrnoException, []);
          }
        }
      }
      if (options.all) callback(null, list);
      else callback(null, list[0]!.address, list[0]!.family);
    });
  };
  a = new Agent({ connect: { lookup: lookup as never }, connections: 16 });
  agents.set(policy, a);
  return a;
}

function decode(buf: Uint8Array, contentType: string): string {
  const m = /charset\s*=\s*"?([\w-]+)/i.exec(contentType);
  let label = m?.[1]?.toLowerCase() ?? 'utf-8';
  if (!m) {
    // Sniff <meta charset> in the first KB.
    const head = new TextDecoder('latin1').decode(buf.subarray(0, 1024));
    const mm = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
    if (mm?.[1]) label = mm[1].toLowerCase();
  }
  try {
    return new TextDecoder(label).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export async function safeFetch(url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const { policy } = opts;
  const maxRedirects = opts.maxRedirects ?? 10;
  const maxBytes = opts.maxBytes ?? 15 * 1024 * 1024;
  const timeoutMs = effectiveTimeout(opts.timeoutMs);
  const redirects: string[] = [];
  const dispatcher = policyAgent(policy);
  let current: string;
  try {
    current = new URL(url).href; // normalise (e.g. add the trailing "/" to bare origins)
  } catch {
    throw new PolicyViolationError('invalid-url', url, `not a valid absolute URL: ${url}`);
  }
  let kind = opts.kind ?? 'navigation';
  const deadline = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; ; hop++) {
    await policy.assertUrl(current, kind);
    const headers: Record<string, string> = {
      'user-agent': honestUserAgent(opts.userAgent),
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
      'accept-language': 'en;q=0.9,*;q=0.5',
      ...opts.headers,
      ...signatureHeaders(policy, 'GET', current), // Web Bot Auth, when an identity is attached
    };
    if (opts.cookieJar) {
      const c = await opts.cookieJar.getCookieString(current);
      if (c) headers.cookie = c;
    }
    let res;
    try {
      res = await fetch(current, { redirect: 'manual', headers, dispatcher, signal: deadline });
    } catch (err) {
      const cause = (err as { cause?: unknown }).cause;
      if (cause instanceof PolicyViolationError) throw cause;
      if (err instanceof PolicyViolationError) throw err;
      throw new NavigationError(current, `fetch failed for ${current}: ${(cause as Error)?.message ?? (err as Error).message}`, { cause: err });
    }
    if (opts.cookieJar) {
      for (const sc of res.headers.getSetCookie()) {
        await opts.cookieJar.setCookie(sc, current, { ignoreError: true });
      }
    }
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      if (hop >= maxRedirects) throw new NavigationError(url, `too many redirects (>${maxRedirects})`);
      redirects.push(current);
      const from = current;
      current = new URL(loc, current).href;
      kind = 'navigation';
      if (opts.onRedirect) await opts.onRedirect(current, from);
      continue;
    }
    const contentType = res.headers.get('content-type') ?? '';
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let truncated = false;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (bytes + value.byteLength > maxBytes) {
          chunks.push(value.subarray(0, maxBytes - bytes));
          bytes = maxBytes;
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        bytes += value.byteLength;
      }
    }
    const buf = new Uint8Array(bytes);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
    return {
      url,
      finalUrl: current,
      status: res.status,
      headers: res.headers as unknown as Headers,
      contentType,
      body: decode(buf, contentType),
      bytes,
      redirects,
      truncated,
    };
  }
}
