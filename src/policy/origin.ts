/**
 * Origin pattern matching shared by allowlists, task scopes, secret bindings and
 * sensitive-origin lists.
 *
 * Patterns: `https://a.com`, `a.com`, `*.a.com`, `https://*.a.com`, `http://localhost:3000`, `*`.
 * A pattern without a scheme matches any scheme; a pattern without a port matches any port.
 *
 * Host names are compared in canonical form on both sides (`canonicalHost`): lowercase,
 * IDNA (punycode) for Unicode names, and without the root dot, so `evil.example.` matches
 * `evil.example`, and `bücher.example` matches what URLs carry (`xn--bcher-kva.example`).
 */
import { domainToASCII } from 'node:url';

/**
 * Canonical form of a host name for comparisons: lowercase, punycode (IDNA), one trailing
 * dot (the DNS root: `localhost.` is `localhost`) removed. IP literals are kept as given
 * (lowercased). A `*.` wildcard prefix is kept.
 */
export function canonicalHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (!h || h === '*') return h;
  const wild = h.startsWith('*.');
  if (wild) h = h.slice(2);
  if (h.endsWith('.') && !h.endsWith('..')) h = h.slice(0, -1);
  if (!h.startsWith('[') && !h.includes(':')) {
    const ascii = domainToASCII(h);
    if (ascii) h = ascii.toLowerCase();
  }
  return wild ? `*.${h}` : h;
}

export function hostMatches(pattern: string, host: string): boolean {
  const p = canonicalHost(pattern);
  const h = canonicalHost(host);
  if (p === '*') return true;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

export function splitHostPort(s: string): [string, string | undefined] {
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    const host = s.slice(0, end + 1);
    const rest = s.slice(end + 1);
    return [host, rest.startsWith(':') ? rest.slice(1) : undefined];
  }
  const i = s.lastIndexOf(':');
  if (i > 0 && /^\d+$/.test(s.slice(i + 1))) return [s.slice(0, i), s.slice(i + 1)];
  return [s, undefined];
}

export function effectivePort(u: URL): string {
  if (u.port) return u.port;
  if (u.protocol === 'https:' || u.protocol === 'wss:') return '443';
  if (u.protocol === 'http:' || u.protocol === 'ws:') return '80';
  return '';
}

/** Match an origin pattern (`https://a.com`, `a.com`, `*.a.com`, `https://*.a.com`, `http://localhost:3000`). */
export function originMatches(pattern: string, url: URL): boolean {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(pattern.trim());
  if (m) {
    const scheme = m[1]!.toLowerCase() + ':';
    if (scheme !== url.protocol) return false;
    const hostPart = m[2]!.replace(/\/.*$/, '');
    const [h, port] = splitHostPort(hostPart);
    if (port && port !== effectivePort(url)) return false;
    return hostMatches(h, url.hostname);
  }
  const [h, port] = splitHostPort(pattern.trim());
  if (port && port !== effectivePort(url)) return false;
  return hostMatches(h, url.hostname);
}

/** True if `url` matches any of `patterns`. Unparseable URLs never match. */
export function matchesAnyOrigin(patterns: readonly string[] | undefined, url: string | URL): boolean {
  if (!patterns || !patterns.length) return false;
  let u: URL;
  try {
    u = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return false;
  }
  return patterns.some((p) => originMatches(p, u));
}

/** `https://a.com:8443` for http(s)/ws(s) URLs; '' for anything else or unparseable input. */
export function originOf(url: string | undefined): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') return u.origin;
    return '';
  } catch {
    return '';
  }
}

/**
 * A pre-approval origin in exact form: scheme, host and port all fixed (`https://app.example.com`
 * -> `https://app.example.com:443`), so it never widens to another scheme or port. A
 * scheme-less entry is read as https (with a `note` saying so). `*.` host wildcards are kept.
 * Throws for anything that is not an http(s) origin.
 */
export function exactOrigin(pattern: string): { origin: string; note?: string } {
  const raw = pattern.trim();
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(raw);
  const scheme = (m ? m[1]! : 'https').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') throw new Error(`"${raw}" is not an http(s) origin`);
  const hostPart = (m ? m[2]! : raw).replace(/[/?#].*$/, '');
  const [host, port] = splitHostPort(hostPart);
  if (!host || /[\s@]/.test(host)) throw new Error(`"${raw}" is not an origin (expected e.g. https://app.example.com)`);
  const p = port ?? (scheme === 'https' ? '443' : '80');
  const origin = `${scheme}://${canonicalHost(host)}:${p}`;
  return m ? { origin } : { origin, note: `"${raw}" has no scheme: treated as ${origin} (give the full origin, e.g. http://${host}:8080, for another scheme or port)` };
}
