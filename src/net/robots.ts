/**
 * robots.txt support (RFC 9309): user-agent groups, Allow/Disallow with `*` and `$`,
 * longest-match precedence (Allow wins ties), Crawl-delay. We match our product token
 * `und-agentic-browser`, falling back to the `*` group.
 *
 * Fetch outcomes per RFC 9309: 2xx → parse; 4xx → no restrictions; 5xx or network
 * error → assume complete disallow.
 */
import type { Policy } from '../policy/policy.js';
import { PRODUCT_TOKEN } from '../version.js';
import { safeFetch } from './http.js';

interface Rule {
  allow: boolean;
  pattern: string;
  re: RegExp;
}

function compile(pattern: string): RegExp {
  let src = '';
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  for (const ch of body) {
    if (ch === '*') src += '.*';
    else src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + src + (anchored ? '$' : ''));
}

function normalisePath(p: string): string {
  // Compare percent-encoded forms consistently.
  try {
    return encodeURI(decodeURI(p));
  } catch {
    return p;
  }
}

export class RobotsTxt {
  readonly rules: Rule[];
  readonly crawlDelaySec: number | undefined;
  /** Set when the file could not be fetched and we assume full disallow. */
  readonly disallowAll: boolean;

  constructor(rules: Rule[], crawlDelaySec?: number, disallowAll = false) {
    this.rules = rules;
    this.crawlDelaySec = crawlDelaySec;
    this.disallowAll = disallowAll;
  }

  static allowAll(): RobotsTxt {
    return new RobotsTxt([]);
  }

  static parse(text: string, token: string = PRODUCT_TOKEN): RobotsTxt {
    type Group = { agents: string[]; rules: Rule[]; delay?: number };
    const groups: Group[] = [];
    let cur: Group | undefined;
    let lastWasAgent = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const i = line.indexOf(':');
      if (i < 0) continue;
      const key = line.slice(0, i).trim().toLowerCase();
      const value = line.slice(i + 1).trim();
      if (key === 'user-agent') {
        if (!cur || !lastWasAgent) {
          cur = { agents: [], rules: [] };
          groups.push(cur);
        }
        cur.agents.push(value.toLowerCase());
        lastWasAgent = true;
        continue;
      }
      lastWasAgent = false;
      if (!cur) continue;
      if (key === 'allow' || key === 'disallow') {
        if (key === 'disallow' && value === '') continue; // empty disallow = allow all
        const pattern = normalisePath(value);
        cur.rules.push({ allow: key === 'allow', pattern, re: compile(pattern) });
      } else if (key === 'crawl-delay') {
        const d = parseFloat(value);
        if (!Number.isNaN(d) && d >= 0) cur.delay = d;
      }
    }
    const t = token.toLowerCase();
    let matched = groups.filter((g) => g.agents.some((a) => a !== '*' && (t === a || t.startsWith(a) || t.includes(a))));
    if (!matched.length) matched = groups.filter((g) => g.agents.includes('*'));
    const rules = matched.flatMap((g) => g.rules);
    const delays = matched.map((g) => g.delay).filter((d): d is number => d !== undefined);
    return new RobotsTxt(rules, delays.length ? Math.max(...delays) : undefined);
  }

  isAllowed(url: string): boolean {
    if (this.disallowAll) return false;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    const p = normalisePath(u.pathname + u.search);
    if (p === '/robots.txt') return true;
    let best: Rule | undefined;
    for (const r of this.rules) {
      if (!r.re.test(p)) continue;
      if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow && !best.allow)) best = r;
    }
    return best ? best.allow : true;
  }
}

/** Fetches and caches robots.txt per origin. */
export class RobotsCache {
  private readonly cache = new Map<string, Promise<RobotsTxt>>();
  private readonly policy: Policy;
  private readonly userAgent: string | undefined;
  private readonly timeoutMs: number;

  constructor(policy: Policy, opts: { userAgent?: string; timeoutMs?: number } = {}) {
    this.policy = policy;
    this.userAgent = opts.userAgent;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  get(url: string): Promise<RobotsTxt> {
    const origin = new URL(url).origin;
    let p = this.cache.get(origin);
    if (!p) {
      p = this.fetch(origin);
      this.cache.set(origin, p);
    }
    return p;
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
      if (res.status >= 400 && res.status < 500) return RobotsTxt.allowAll();
      return new RobotsTxt([], undefined, true);
    } catch {
      return new RobotsTxt([], undefined, true);
    }
  }

  async isAllowed(url: string): Promise<boolean> {
    return (await this.get(url)).isAllowed(url);
  }
}
