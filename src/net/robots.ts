/**
 * robots.txt (RFC 9309, https://www.rfc-editor.org/rfc/rfc9309) plus AI preference signals.
 *
 * Enforced (it is a standard):
 * - Groups: one or more consecutive `user-agent` lines followed by rules. Groups that
 *   name the same agent are merged. Our product token `und-agentic-browser` is matched
 *   case-insensitively and exactly (RFC 9309 §2.2.1); otherwise the `*` group applies.
 * - `allow` / `disallow` with `*` wildcards and a trailing `$` end anchor; the longest
 *   matching pattern (in octets) wins and `allow` wins ties (§2.2.2). An empty
 *   `disallow` matches nothing. `/robots.txt` is always allowed.
 * - Paths are compared after percent-encoding normalisation (unreserved characters
 *   decoded, hex digits upper-cased, other non-ASCII percent-encoded).
 * - Fetch outcomes (§2.3.1): 2xx parse; 3xx followed (up to 5 hops); 4xx (except 429)
 *   "unavailable" = no restrictions; 429, 5xx and network errors "unreachable" =
 *   complete disallow. Results are cached for at most 24 h (§2.4); unreachable results
 *   for 10 minutes so a transient error does not block a crawl forever.
 * - `crawl-delay` is not part of RFC 9309 but widely used; `und scrape` honours it.
 *
 * Parsed and exposed, NOT enforced (drafts / vendor conventions, see docs/identity.md):
 * - `Content-Usage` (IETF AIPREF, draft-ietf-aipref-attach-05 + draft-ietf-aipref-vocab-08):
 *   `Content-Usage: [path] train-ai=n, search=y`.
 * - `Content-Signal` (Cloudflare's contentsignals.org convention):
 *   `Content-Signal: search=yes, ai-input=no, ai-train=no`.
 */
import type { Policy } from '../policy/policy.js';
import { PRODUCT_TOKEN } from '../version.js';
import { safeFetch } from './http.js';

export interface RobotsRule {
  allow: boolean;
  pattern: string;
  re: RegExp;
}

/** A `Content-Usage` rule: optional path pattern plus a preference dictionary (`train-ai` → `n`). */
export interface ContentUsageRule {
  pattern: string;
  re: RegExp;
  prefs: Record<string, string>;
}

/** Effective AI-usage preferences for one URL. Informational only; see module comment. */
export interface AiPreferences {
  /** IETF AIPREF vocabulary (`train-ai`, `ai-use`, `search`) → `y` / `n`. Empty if none declared. */
  contentUsage: Record<string, string>;
  /** Cloudflare Content-Signal (`search`, `ai-input`, `ai-train`) → `yes` / `no`. Empty if none declared. */
  contentSignal: Record<string, string>;
}

const UNRESERVED = /[A-Za-z0-9\-._~]/;
const HEX2 = /^[0-9a-fA-F]{2}$/;

/** RFC 3986 percent-encoding normalisation for robots matching. Keeps `*` and `$` literal. */
export function normaliseRobotsPath(p: string): string {
  let out = '';
  const bytes = Buffer.from(p, 'utf8');
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    const hex = i + 2 < bytes.length ? String.fromCharCode(bytes[i + 1]!, bytes[i + 2]!) : '';
    if (b === 0x25 /* % */ && HEX2.test(hex)) {
      const ch = String.fromCharCode(parseInt(hex, 16));
      out += UNRESERVED.test(ch) ? ch : `%${hex.toUpperCase()}`;
      i += 2;
    } else if (b < 0x21 || b > 0x7e) {
      out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function compile(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  let src = '';
  for (const ch of body) src += ch === '*' ? '.*' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + src + (anchored ? '$' : ''), 's');
}

/** Parse a comma-separated `key=value` list (structured-field dictionary of tokens, leniently). */
export function parsePreferenceList(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(',')) {
    const m = /^\s*([a-z*][a-z0-9_\-.*]*)\s*(?:=\s*"?([A-Za-z0-9_\-.*:/]+)"?)?\s*(?:;.*)?$/i.exec(part);
    if (!m) continue;
    out[m[1]!.toLowerCase()] = (m[2] ?? '?1').toLowerCase();
  }
  return out;
}

/** "Most restrictive wins" combination (draft-ietf-aipref-vocab §5). */
function combinePrefs(into: Record<string, string>, add: Record<string, string>): void {
  for (const [k, v] of Object.entries(add)) {
    if (into[k] === undefined || v === 'n' || v === 'no') into[k] = v;
  }
}

interface Group {
  agents: string[];
  rules: RobotsRule[];
  usage: ContentUsageRule[];
  signal: Record<string, string>;
  delay?: number;
}

const GROUP_MEMBER_KEYS = new Set(['allow', 'disallow', 'crawl-delay', 'content-usage', 'content-signal']);

export class RobotsTxt {
  readonly rules: RobotsRule[];
  readonly crawlDelaySec: number | undefined;
  /** Set when the file could not be fetched and we assume full disallow. */
  readonly disallowAll: boolean;
  readonly contentUsage: ContentUsageRule[];
  readonly contentSignal: Record<string, string>;
  /** The group that applied: our product token, `*`, or null when no group matched. */
  readonly matchedAgent: string | null;
  readonly sitemaps: string[];
  /** Why robots.txt could not be used, when `disallowAll` comes from a failed fetch (HTTP 503, network error, policy). */
  readonly unavailableReason: string | undefined;

  constructor(
    rules: RobotsRule[],
    crawlDelaySec?: number,
    disallowAll = false,
    extra: { contentUsage?: ContentUsageRule[]; contentSignal?: Record<string, string>; matchedAgent?: string | null; sitemaps?: string[]; unavailableReason?: string } = {},
  ) {
    this.unavailableReason = extra.unavailableReason;
    this.rules = rules;
    this.crawlDelaySec = crawlDelaySec;
    this.disallowAll = disallowAll;
    this.contentUsage = extra.contentUsage ?? [];
    this.contentSignal = extra.contentSignal ?? {};
    this.matchedAgent = extra.matchedAgent ?? null;
    this.sitemaps = extra.sitemaps ?? [];
  }

  static allowAll(): RobotsTxt {
    return new RobotsTxt([]);
  }

  static disallowEverything(reason?: string): RobotsTxt {
    return new RobotsTxt([], undefined, true, reason ? { unavailableReason: reason } : {});
  }

  static parse(text: string, token: string = PRODUCT_TOKEN): RobotsTxt {
    const groups: Group[] = [];
    const sitemaps: string[] = [];
    let cur: Group | undefined;
    let inAgentRun = false;
    for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const i = line.indexOf(':');
      if (i < 0) continue;
      const key = line.slice(0, i).trim().toLowerCase();
      const value = line.slice(i + 1).trim();
      if (key === 'user-agent') {
        if (!cur || !inAgentRun) {
          cur = { agents: [], rules: [], usage: [], signal: {} };
          groups.push(cur);
        }
        // Only the product-token part counts ("FooBot/1.2 (+info)" → "foobot").
        const agent = value === '*' ? '*' : (/^[A-Za-z_-]+/.exec(value)?.[0] ?? '').toLowerCase();
        if (agent) cur.agents.push(agent);
        inAgentRun = true;
        continue;
      }
      if (key === 'sitemap') {
        if (value) sitemaps.push(value);
        continue; // not a group member (RFC 9309 §2.2.4)
      }
      if (!GROUP_MEMBER_KEYS.has(key)) continue; // unknown records are ignored
      inAgentRun = false;
      if (!cur) continue; // rules before any user-agent line belong to no group
      if (key === 'allow' || key === 'disallow') {
        if (value === '') continue; // empty rule matches nothing
        const pattern = normaliseRobotsPath(value);
        cur.rules.push({ allow: key === 'allow', pattern, re: compile(pattern) });
      } else if (key === 'crawl-delay') {
        const d = Number(value);
        if (Number.isFinite(d) && d >= 0) cur.delay = Math.max(cur.delay ?? 0, d);
      } else if (key === 'content-usage') {
        // content-usage = [path-pattern 1*WS] usage-pref
        const m = /^(\/\S*)\s+(.+)$/.exec(value);
        const pattern = normaliseRobotsPath(m ? m[1]! : '/');
        const prefs = parsePreferenceList(m ? m[2]! : value);
        if (Object.keys(prefs).length) cur.usage.push({ pattern, re: compile(pattern), prefs });
      } else {
        combinePrefs(cur.signal, parsePreferenceList(value));
      }
    }
    const t = token.toLowerCase();
    let matchedAgent: string | null = t;
    let matched = groups.filter((g) => g.agents.includes(t));
    if (!matched.length) {
      matched = groups.filter((g) => g.agents.includes('*'));
      matchedAgent = matched.length ? '*' : null;
    }
    const delays = matched.map((g) => g.delay).filter((d): d is number => d !== undefined);
    const signal: Record<string, string> = {};
    for (const g of matched) combinePrefs(signal, g.signal);
    return new RobotsTxt(matched.flatMap((g) => g.rules), delays.length ? Math.max(...delays) : undefined, false, {
      contentUsage: matched.flatMap((g) => g.usage),
      contentSignal: signal,
      matchedAgent,
      sitemaps,
    });
  }

  private static pathOf(url: string): string | undefined {
    try {
      const u = new URL(url);
      return normaliseRobotsPath((u.pathname || '/') + u.search);
    } catch {
      return undefined;
    }
  }

  /** The rule that decides `url` (longest match in octets, allow wins ties), if any. */
  matchingRule(url: string): RobotsRule | undefined {
    const p = RobotsTxt.pathOf(url);
    if (p === undefined) return undefined;
    let best: RobotsRule | undefined;
    let bestLen = -1;
    for (const r of this.rules) {
      if (!r.re.test(p)) continue;
      const len = Buffer.byteLength(r.pattern);
      if (len > bestLen || (len === bestLen && r.allow && !best!.allow)) {
        best = r;
        bestLen = len;
      }
    }
    return best;
  }

  isAllowed(url: string): boolean {
    if (this.disallowAll) return false;
    const p = RobotsTxt.pathOf(url);
    if (p === undefined) return false;
    if (p === '/robots.txt') return true;
    const best = this.matchingRule(url);
    return best ? best.allow : true;
  }

  /**
   * AI preferences that apply to `url`: the Content-Usage rules with the longest matching
   * path (ties combined, most restrictive wins), plus the group's Content-Signal.
   * Informational: nothing in this library enforces them.
   */
  aiPreferences(url: string): AiPreferences {
    const p = RobotsTxt.pathOf(url) ?? '/';
    let bestLen = -1;
    let usage: Record<string, string> = {};
    for (const r of this.contentUsage) {
      if (!r.re.test(p)) continue;
      const len = Buffer.byteLength(r.pattern);
      if (len > bestLen) {
        bestLen = len;
        usage = { ...r.prefs };
      } else if (len === bestLen) combinePrefs(usage, r.prefs);
    }
    return { contentUsage: usage, contentSignal: { ...this.contentSignal } };
  }
}

interface CacheEntry {
  at: number;
  ttlMs: number;
  value: Promise<RobotsTxt>;
}

/** Fetches and caches robots.txt per origin (24 h max, 10 min for unreachable results). */
export class RobotsCache {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly policy: Policy;
  private readonly userAgent: string | undefined;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly errorTtlMs: number;
  private readonly now: () => number;

  constructor(policy: Policy, opts: { userAgent?: string; timeoutMs?: number; ttlMs?: number; errorTtlMs?: number; now?: () => number } = {}) {
    this.policy = policy;
    this.userAgent = opts.userAgent;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.ttlMs = opts.ttlMs ?? 24 * 3600_000;
    this.errorTtlMs = opts.errorTtlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  get(url: string): Promise<RobotsTxt> {
    const origin = new URL(url).origin;
    const hit = this.cache.get(origin);
    if (hit && this.now() - hit.at < hit.ttlMs) return hit.value;
    const entry: CacheEntry = { at: this.now(), ttlMs: this.ttlMs, value: undefined as unknown as Promise<RobotsTxt> };
    entry.value = this.fetch(origin).then((r) => {
      if (r.disallowAll) entry.ttlMs = this.errorTtlMs;
      return r;
    });
    this.cache.set(origin, entry);
    return entry.value;
  }

  private async fetch(origin: string): Promise<RobotsTxt> {
    try {
      const res = await safeFetch(`${origin}/robots.txt`, {
        policy: this.policy,
        userAgent: this.userAgent,
        timeoutMs: this.timeoutMs,
        maxBytes: 512 * 1024,
        maxRedirects: 5,
      });
      if (res.status >= 200 && res.status < 300) return RobotsTxt.parse(res.body);
      if (res.status === 429) return RobotsTxt.disallowEverything('robots.txt answered HTTP 429');
      if (res.status >= 400 && res.status < 500) return RobotsTxt.allowAll();
      return RobotsTxt.disallowEverything(`robots.txt answered HTTP ${res.status}`);
    } catch (err) {
      return RobotsTxt.disallowEverything(`robots.txt could not be fetched: ${(err as Error).message}`);
    }
  }

  async isAllowed(url: string): Promise<boolean> {
    return (await this.get(url)).isAllowed(url);
  }
}
