/**
 * SSRF protection primitives: classify IP addresses and resolve hostnames.
 * The `lite` engine re-checks at connect time (see `net/http.ts`), which also defeats
 * DNS rebinding for that engine; browser engines check each request via interception.
 */
import dns from 'node:dns';
import ipaddr from 'ipaddr.js';

export type Resolver = (hostname: string) => Promise<string[]>;

export const systemResolver: Resolver = async (hostname) => {
  const res = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return res.map((r) => r.address);
};

export function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** Returns the ipaddr.js range name ("unicast" means globally routable). */
export function ipRange(ip: string): string {
  let addr: ipaddr.IPv4 | ipaddr.IPv6 = ipaddr.parse(stripBrackets(ip));
  if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).isIPv4MappedAddress()) {
    addr = (addr as ipaddr.IPv6).toIPv4Address();
  }
  return addr.range();
}

/** True only for publicly routable unicast addresses. Unparseable input is not public. */
export function isPublicIp(ip: string): boolean {
  const bare = stripBrackets(ip);
  if (!ipaddr.isValid(bare)) return false;
  return ipRange(bare) === 'unicast';
}

export function isIpLiteral(host: string): boolean {
  return ipaddr.isValid(stripBrackets(host));
}
