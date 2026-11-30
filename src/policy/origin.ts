/**
 * Origin pattern matching shared by allowlists, task scopes, secret bindings and
 * sensitive-origin lists.
 *
 * Patterns: `https://a.com`, `a.com`, `*.a.com`, `https://*.a.com`, `http://localhost:3000`, `*`.
 * A pattern without a scheme matches any scheme; a pattern without a port matches any port.
 */

export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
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
