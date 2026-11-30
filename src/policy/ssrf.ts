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

/**
 * True only for publicly routable (global unicast) addresses. Unparseable input is not public.
 *
 * IPv4: ipaddr.js range `unicast` (excludes private, loopback, link-local, CGNAT, reserved,
 * benchmarking, multicast, broadcast, unspecified).
 * IPv6: only global unicast `2000::/3` in the `unicast` range. That excludes the deprecated
 * IPv4-compatible block `::/96` (`::7f00:1` reaches 127.0.0.1 on some stacks), `::/8`
 * generally, unique-local, link-local, documentation, 6to4 and Teredo (both tunnel to an
 * embedded IPv4 address). IPv4-mapped (`::ffff:a.b.c.d`) and NAT64 well-known-prefix
 * (`64:ff9b::a.b.c.d`) addresses are judged by the IPv4 address they embed.
 */
export function isPublicIp(ip: string): boolean {
  const bare = stripBrackets(ip);
  if (!ipaddr.isValid(bare)) return false;
  const addr = ipaddr.parse(bare);
  if (addr.kind() === 'ipv4') return addr.range() === 'unicast';
  const v6 = addr as ipaddr.IPv6;
  if (v6.isIPv4MappedAddress()) return v6.toIPv4Address().range() === 'unicast';
  const parts = v6.parts;
  if (parts[0] === 0x64 && parts[1] === 0xff9b && parts.slice(2, 6).every((p) => p === 0)) {
    // NAT64 well-known prefix 64:ff9b::/96 (DNS64 networks): the embedded IPv4 address decides.
    const v4 = new ipaddr.IPv4([parts[6]! >> 8, parts[6]! & 0xff, parts[7]! >> 8, parts[7]! & 0xff]);
    return v4.range() === 'unicast';
  }
  if (v6.range() !== 'unicast') return false;
  return (parts[0]! & 0xe000) === 0x2000; // global unicast 2000::/3 only
}

export function isIpLiteral(host: string): boolean {
  return ipaddr.isValid(stripBrackets(host));
}
