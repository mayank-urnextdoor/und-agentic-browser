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
 * memory is bounded and lookups are O(length of the candidate value). A second, "alnum"
 * set folds away everything but letters and digits; it is used where an attacker must
 * re-punctuate data anyway (DNS labels, values split across several query parameters).
 * Short all-digit runs (6 to 11 digits: OTPs, account fragments) are remembered exactly.
 *
 * This is a heuristic, not a proof of non-exfiltration. It catches verbatim and simply
 * encoded copies (URL, base64, hex, reversed, re-punctuated, split across parameters or
 * DNS labels) of runs of at least `minLength` characters. It does not catch data the
 * model paraphrases, translates, summarises, re-encodes with a scheme we don't decode,
 * or leaks a few characters at a time across many requests. The Rule of Two (which asks
 * before any external action once untrusted input and sensitive access are both held)
 * is the backstop for those.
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
  encoding: 'raw' | 'url' | 'base64' | 'hex' | 'reversed' | 'alnum' | 'digits';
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

/** Letters and digits only (NFKC, lower-cased): survives re-punctuation such as `a@b.c` to `a-b-c`. */
export function alnumTaint(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Digit groups such as `482913`, `482 913`, `7731-9925` (6 to 11 digits once separators are removed). */
const DIGIT_RUN = /(?<![\p{L}\p{N}])\d(?:[ -]?\d){5,10}(?![\p{L}\p{N}])/gu;
const MIN_DIGITS = 6;
const MAX_DIGITS = 11;

function reverse(s: string): string {
  return [...s].reverse().join('');
}

/** Absolute http(s) URLs nested in a URL's query values or fragment (open-redirect parameters such as `?next=` / `?to=`). */
export function nestedUrls(url: string, depth = 2): string[] {
  const out: string[] = [];
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return out;
  }
  const values = [...u.searchParams.values()];
  if (u.hash.length > 1) values.push(tryUrlDecode(u.hash.slice(1)));
  for (const v of values) {
    const m = /^\s*((?:https?:)?\/\/\S+)/i.exec(tryUrlDecode(v));
    if (!m) continue;
    try {
      const n = new URL(m[1]!.startsWith('//') ? `${u.protocol}${m[1]}` : m[1]!);
      if (n.protocol !== 'http:' && n.protocol !== 'https:') continue;
      out.push(n.href);
      if (depth > 1) out.push(...nestedUrls(n.href, depth - 1));
    } catch {
      /* not a URL */
    }
  }
  return out;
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
  private readonly alnumGrams = new Map<string, Set<number>>();
  private readonly digitRuns = new Map<string, Set<string>>();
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
    for (const m of text.matchAll(DIGIT_RUN)) {
      const digits = m[0].replace(/[ -]/g, '');
      if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) continue;
      let set = this.digitRuns.get(origin);
      if (!set) {
        set = new Set();
        this.digitRuns.set(origin, set);
      }
      if (!set.has(digits)) {
        set.add(digits);
        this.total++;
      }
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
    this.addTo(this.grams, origin, normaliseTaint(text));
    this.addTo(this.alnumGrams, origin, alnumTaint(text));
    while (this.total > this.maxGrams && this.grams.size > 1) {
      const oldest = this.grams.keys().next().value as string;
      if (oldest === origin) break;
      this.total -= this.grams.get(oldest)!.size + (this.alnumGrams.get(oldest)?.size ?? 0) + (this.digitRuns.get(oldest)?.size ?? 0);
      this.grams.delete(oldest);
      this.alnumGrams.delete(oldest);
      this.digitRuns.delete(oldest);
    }
  }

  private addTo(map: Map<string, Set<number>>, origin: string, n: string): void {
    const k = this.minLength;
    if (n.length < k) return;
    let set = map.get(origin);
    if (!set) {
      set = new Set();
      map.set(origin, set);
    }
    for (let i = 0; i + k <= n.length; i++) {
      const before = set.size;
      set.add(hash53(n.slice(i, i + k)));
      if (set.size > before) this.total++;
    }
  }

  private sources<T>(map: Map<string, T>, destOrigin: string, allowFrom?: (source: string) => boolean): [string, T][] {
    return [...map.entries()].filter(([o]) => o !== destOrigin && !(allowFrom && allowFrom(o)));
  }

  /** Look for any k-gram of `n` (already normalised) in the given source sets. */
  private scan(n: string, sources: [string, Set<number>][], field: string, encoding: TaintHit['encoding'], wordsOnly = false): TaintHit | null {
    const k = this.minLength;
    for (let i = 0; i + k <= n.length; i++) {
      // A run inside one long word ("independence") is vocabulary, not data: skip it where asked.
      if (wordsOnly && /^\p{L}+$/u.test(n.slice(i, i + k))) continue;
      const h = hash53(n.slice(i, i + k));
      for (const [origin, set] of sources) {
        if (set.has(h)) return { sourceOrigin: origin, field, encoding, preview: mask(n.slice(i, i + k)) };
      }
    }
    return null;
  }

  /**
   * Letters-and-digits comparison (and its reverse), for candidates whose punctuation is
   * meaningless or chosen by the attacker (DNS labels, several query values joined).
   */
  checkAlnum(value: string, destOrigin: string, field: string, allowFrom?: (source: string) => boolean): TaintHit | null {
    if (!this.enabled || !value) return null;
    const sources = this.sources(this.alnumGrams, destOrigin, allowFrom);
    if (!sources.length) return null;
    for (const v of decodedVariants(value)) {
      const n = alnumTaint(v.text);
      if (n.length < this.minLength) continue;
      const hit = this.scan(n, sources, field, v.encoding === 'raw' ? 'alnum' : v.encoding) ?? this.scan(reverse(n), sources, field, 'reversed');
      if (hit) return hit;
    }
    return null;
  }

  /** An all-digit value of 6 to 11 digits (an OTP, part of an account number) read verbatim on another origin. */
  checkDigits(value: string, destOrigin: string, field: string, allowFrom?: (source: string) => boolean): TaintHit | null {
    if (!this.enabled || !value) return null;
    const digits = value.trim().replace(/[ -]/g, '');
    if (!/^\d+$/.test(digits) || digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return null;
    for (const [origin, set] of this.sources(this.digitRuns, destOrigin, allowFrom)) {
      if (set.has(digits)) return { sourceOrigin: origin, field, encoding: 'digits', preview: mask(digits) };
    }
    return null;
  }

  /**
   * Does `value` carry tainted data from an origin other than `destOrigin`?
   * `allowFrom(origin)` can exempt expected flows (e.g. both ends in the task scope).
   */
  checkValue(value: string, destOrigin: string, field = 'value', allowFrom?: (source: string) => boolean, encodedOnly = false, skipWords = false): TaintHit | null {
    if (!this.enabled || !value) return null;
    if (!encodedOnly) {
      const d = this.checkDigits(value, destOrigin, field, allowFrom);
      if (d) return d;
    }
    if (value.length < this.minLength) return null;
    const sources = this.sources(this.grams, destOrigin, allowFrom);
    if (!sources.length) return null;
    for (const v of decodedVariants(value)) {
      if (encodedOnly && v.encoding === 'raw') continue;
      const n = normaliseTaint(v.text);
      const words = skipWords && (v.encoding === 'raw' || v.encoding === 'url');
      const hit = this.scan(n, sources, field, v.encoding, words) ?? (v.encoding === 'raw' || v.encoding === 'url' ? this.scan(reverse(n), sources, field, 'reversed', words) : null);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Check an agent-supplied navigation URL. URLs the page authored (links) pass: following a
   * link is not exfiltration (the read scope decides where links may lead). Otherwise, for
   * data read on any other origin:
   * - query keys and values, the fragment, credentials and path segments (raw, decoded and
   *   reversed). Spacing and punctuation are kept for these, so a slug such as
   *   `Declaration_of_Independence` does not match the same words in page text;
   * - all query keys and values joined (data split across `?a=..&b=..`), letters and digits only;
   * - the sub-domain labels left of the last two (`<data>.evil.example`: DNS exfiltration),
   *   letters and digits only;
   * - absolute URLs nested in parameters (open redirects: `/redirect?to=https://evil/?d=..`),
   *   checked against their own origin.
   */
  checkUrl(url: string, allowFrom?: (source: string) => boolean, depth = 0): TaintHit | null {
    if (!this.enabled) return null;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (this.isAuthored(url)) return null;
    const dest = u.origin;
    const keys: string[] = [];
    const values: string[] = [];
    for (const [k, v] of u.searchParams) {
      keys.push(k);
      values.push(v);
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
      if (!seg) continue;
      // Slugs are made of words: a raw run counts only if it spans more than one word (or has digits/punctuation).
      const hit = this.checkValue(decodeURIComponentSafe(seg), dest, 'path', allowFrom, false, true) ?? (seg.length >= this.minLength ? this.checkValue(seg, dest, 'path', allowFrom, true) : null);
      if (hit) return hit;
    }
    if (values.length > 1) {
      const hit = this.checkAlnum(values.join(''), dest, 'query values (joined)', allowFrom) ?? this.checkAlnum(keys.join(''), dest, 'query keys (joined)', allowFrom);
      if (hit) return hit;
    }
    const host = u.hostname.replace(/\.$/, '');
    const labels = host.split('.');
    if (labels.length > 2 && !/^[\d.]+$/.test(host) && !host.startsWith('[')) {
      const sub = labels.slice(0, -2).join('');
      const hit = this.checkAlnum(sub, dest, 'hostname', allowFrom) ?? this.checkDigits(sub, dest, 'hostname', allowFrom);
      if (hit) return hit;
    }
    if (depth < 2) {
      for (const n of nestedUrls(url, 1)) {
        const hit = this.checkUrl(n, allowFrom, depth + 1);
        if (hit) return { ...hit, field: `URL nested in a parameter, to ${new URL(n).origin} (${hit.field})` };
      }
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
