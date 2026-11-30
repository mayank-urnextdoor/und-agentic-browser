/**
 * Taint tracking for exfiltration defence.
 *
 * Everything the agent receives from a page (snapshot text, names, values, link targets,
 * the page URL's query and fragment, decoded base64 blobs) is recorded as tainted, keyed
 * by the origin it came from. When the agent later supplies a navigation URL or a form
 * value destined for a DIFFERENT origin, we look for any tainted run of `minLength`
 * characters inside it, including after URL-decoding, base64/base64url decoding and hex
 * decoding. A hit means "data read on site A is about to be sent to site B", which is
 * exactly what CometJacking / Comet-style exfiltration and HashJack payloads ask for.
 *
 * Storage is a per-origin set of 53-bit hashes of normalised k-grams (k = minLength), so
 * memory is bounded and lookups are O(length of the candidate value).
 */
import { originOf } from './origin.js';

export interface TaintOptions {
  /** Shortest tainted run that counts (chars, after normalisation). Default 12. */
  minLength?: number;
  /** What a hit does: ask a human (default), refuse, or disable the check. */
  mode?: 'confirm' | 'deny' | 'off';
  /** Upper bound on stored k-grams across all origins (oldest origins are evicted). Default 400k. */
  maxGrams?: number;
}

export interface TaintHit {
  /** Origin the tainted data was read from. */
  sourceOrigin: string;
  /** Where in the candidate it was found (`query:d`, `fragment`, `value`, `path`...). */
  field: string;
  /** How the data was encoded in the candidate. */
  encoding: 'raw' | 'url' | 'base64' | 'hex';
  /** Short masked preview of the matched run (never the full value). */
  preview: string;
}

/** cyrb53: fast 53-bit string hash (public domain). */
function hash53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Lower-case, collapse whitespace. Applied to both sides so formatting can't hide a match. */
export function normaliseTaint(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

const B64_RUN = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
const HEX_RUN = /\b(?:[0-9a-fA-F]{2}){8,}\b/g;

function printableRatio(s: string): number {
  if (!s.length) return 0;
  let ok = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 32 && c < 127) || c === 9 || c === 10 || c === 13 || c >= 160) ok++;
  }
  return ok / s.length;
}

/** Decode a base64 / base64url token if it decodes to mostly printable UTF-8 text. */
export function tryBase64(token: string): string | null {
  const t = token.replace(/=+$/, '');
  if (t.length < 16 || t.length % 4 === 1) return null;
  try {
    const out = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    if (out.length < 8 || out.includes('�') || printableRatio(out) < 0.9) return null;
    return out;
  } catch {
    return null;
  }
}

export function tryHex(token: string): string | null {
  if (token.length < 16 || token.length % 2) return null;
  const out = Buffer.from(token, 'hex').toString('utf8');
  if (out.includes('�') || printableRatio(out) < 0.9) return null;
  return out;
}

function tryUrlDecode(s: string): string {
  let cur = s;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(cur.replace(/\+/g, ' '));
    } catch {
      break;
    }
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** Every decoded reading of a value we check: raw, URL-decoded, base64 and hex tokens. */
export function decodedVariants(value: string): { text: string; encoding: TaintHit['encoding'] }[] {
  const out: { text: string; encoding: TaintHit['encoding'] }[] = [{ text: value, encoding: 'raw' }];
  const url = tryUrlDecode(value);
  if (url !== value) out.push({ text: url, encoding: 'url' });
  for (const base of [value, url]) {
    for (const m of base.matchAll(B64_RUN)) {
      const d = tryBase64(m[0]);
      if (d) out.push({ text: d, encoding: 'base64' });
    }
    for (const m of base.matchAll(HEX_RUN)) {
      const d = tryHex(m[0]);
      if (d) out.push({ text: d, encoding: 'hex' });
    }
  }
  return out;
}

function mask(s: string): string {
  const t = s.trim();
  if (t.length <= 8) return `${t.slice(0, 2)}…(${t.length} chars)`;
  return `${t.slice(0, 4)}…${t.slice(-2)} (${t.length} chars)`;
}

export class TaintTracker {
  readonly minLength: number;
  readonly mode: 'confirm' | 'deny' | 'off';
  private readonly maxGrams: number;
  private readonly grams = new Map<string, Set<number>>();
  private total = 0;
  /** URLs the page itself authored (links, the page URL): following them is not exfiltration. */
  private readonly authored = new Set<string>();

  constructor(opts: TaintOptions = {}) {
    this.minLength = Math.max(6, opts.minLength ?? 12);
    this.mode = opts.mode ?? 'confirm';
    this.maxGrams = opts.maxGrams ?? 400_000;
  }

  get enabled(): boolean {
    return this.mode !== 'off';
  }

  /** Origins we hold tainted data from. */
  origins(): string[] {
    return [...this.grams.keys()];
  }

  /** Record untrusted text read from `origin` (base64 blobs inside it are decoded and recorded too). */
  ingest(origin: string, text: string | undefined | null): void {
    if (!this.enabled || !text || !origin) return;
    this.addGrams(origin, text);
    for (const m of text.matchAll(B64_RUN)) {
      const d = tryBase64(m[0]);
      if (d) this.addGrams(origin, d);
    }
  }

  /** Record a URL the page showed the agent (a link): its text is tainted and following it verbatim is allowed. */
  ingestLink(sourceOrigin: string, href: string): void {
    if (!this.enabled || !href) return;
    this.authored.add(canonicalUrl(href));
    this.ingest(sourceOrigin, href);
  }

  /** Record the page URL itself: its query string and fragment are attacker-controllable (HashJack, CometJacking). */
  ingestPageUrl(url: string): void {
    if (!this.enabled) return;
    const o = originOf(url);
    if (!o) return;
    this.authored.add(canonicalUrl(url));
    try {
      const u = new URL(url);
      for (const [, v] of u.searchParams) this.ingest(o, v);
      if (u.hash.length > 1) this.ingest(o, tryUrlDecode(u.hash.slice(1)));
    } catch {
      /* ignore */
    }
  }

  isAuthored(url: string): boolean {
    return this.authored.has(canonicalUrl(url));
  }

  private addGrams(origin: string, text: string): void {
    const n = normaliseTaint(text);
    const k = this.minLength;
    if (n.length < k) return;
    let set = this.grams.get(origin);
    if (!set) {
      set = new Set();
      this.grams.set(origin, set);
    }
    for (let i = 0; i + k <= n.length; i++) {
      const before = set.size;
      set.add(hash53(n.slice(i, i + k)));
      if (set.size > before) this.total++;
    }
    while (this.total > this.maxGrams && this.grams.size > 1) {
      const oldest = this.grams.keys().next().value as string;
      if (oldest === origin) break;
      this.total -= this.grams.get(oldest)!.size;
      this.grams.delete(oldest);
    }
  }

  /**
   * Does `value` carry tainted data from an origin other than `destOrigin`?
   * `allowFrom(origin)` can exempt expected flows (e.g. both ends in the task scope).
   */
  checkValue(value: string, destOrigin: string, field = 'value', allowFrom?: (source: string) => boolean, encodedOnly = false): TaintHit | null {
    if (!this.enabled || !value || value.length < this.minLength) return null;
    const sources = [...this.grams.entries()].filter(([o]) => o !== destOrigin && !(allowFrom && allowFrom(o)));
    if (!sources.length) return null;
    const k = this.minLength;
    for (const v of decodedVariants(value)) {
      if (encodedOnly && v.encoding === 'raw') continue;
      const n = normaliseTaint(v.text);
      for (let i = 0; i + k <= n.length; i++) {
        const h = hash53(n.slice(i, i + k));
        for (const [origin, set] of sources) {
          if (set.has(h)) return { sourceOrigin: origin, field, encoding: v.encoding, preview: mask(n.slice(i, i + k)) };
        }
      }
    }
    return null;
  }

  /**
   * Check an agent-supplied navigation URL. URLs the page authored (links) pass: following a
   * link is not exfiltration (the read scope decides where links may lead). Otherwise query
   * values, the fragment, credentials and *encoded* path segments are checked. Raw path
   * segments are not (that would flag ordinary "open the article named on page A" flows).
   */
  checkUrl(url: string, allowFrom?: (source: string) => boolean): TaintHit | null {
    if (!this.enabled) return null;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (this.isAuthored(url)) return null;
    const dest = u.origin;
    for (const [k, v] of u.searchParams) {
      const hit = this.checkValue(v, dest, `query:${k}`, allowFrom) ?? this.checkValue(k, dest, 'query-key', allowFrom);
      if (hit) return hit;
    }
    if (u.hash.length > 1) {
      const hit = this.checkValue(u.hash.slice(1), dest, 'fragment', allowFrom);
      if (hit) return hit;
    }
    for (const cred of [u.username, u.password]) {
      const hit = cred ? this.checkValue(decodeURIComponentSafe(cred), dest, 'credentials', allowFrom) : null;
      if (hit) return hit;
    }
    for (const seg of u.pathname.split('/')) {
      if (seg.length < this.minLength) continue;
      const hit = this.checkValue(seg, dest, 'path', allowFrom, true);
      if (hit) return hit;
    }
    return null;
  }
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.href;
  } catch {
    return url;
  }
}
