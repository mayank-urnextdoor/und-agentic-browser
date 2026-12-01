/**
 * Engine router: start with the cheapest engine likely to work, escalate when it does
 * not, remember per domain what worked, and explain every decision.
 *
 * Escalation triggers:
 *  1. capability missing (EngineCapabilityError from the session, e.g. click on `lite`);
 *  2. render looks broken (see `assessRender`);
 *  3. the engine itself failed (crash/unavailable/protocol error) on a non-`lite` engine.
 * Policy violations never escalate: a blocked URL is blocked on every engine.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Capability, EngineCapabilities, EngineGap, GotoResult } from './engines/types.js';
import { EngineUnavailableError } from './errors.js';
import type { PageSignals } from './snapshot/types.js';

// ------------------------------------------------------------------ decisions

export interface RouterAttempt {
  engine: string;
  outcome: 'ok' | 'escalated' | 'failed' | 'unavailable';
  reason?: string;
  ms: number;
}

export interface RouterDecision {
  /** Engine that served the result. */
  engine: string;
  /** Engine tried first. */
  initial: string;
  /** Why the initial engine was chosen. */
  reason: string;
  forced: boolean;
  fromMemory: boolean;
  escalations: number;
  attempts: RouterAttempt[];
}

// ------------------------------------------------------------------ render heuristics

export interface RenderAssessment {
  broken: boolean;
  reasons: string[];
  /**
   * JS engines only: signs that content is still arriving (empty live regions / result
   * containers). The page is not broken, but the router waits briefly for it to settle.
   */
  pending: string[];
}

export interface RenderThresholds {
  /** Body text shorter than this (with scripts present) counts as near-empty. Default 80. */
  minBodyText: number;
  /** HTML smaller than this (with scripts) counts as a tiny shell. Default 600 bytes. */
  tinyHtmlBytes: number;
  /**
   * Body text at least this long is real server-rendered content: empty web components and
   * empty result containers on such a page are widgets (autocomplete popups, lazy fragments),
   * not evidence that the page failed to render. Default 1500 characters.
   */
  richBodyText?: number;
}

export const DEFAULT_THRESHOLDS: RenderThresholds = { minBodyText: 80, tinyHtmlBytes: 600, richBodyText: 1500 };

/** Pure function: does this page look like it did not render on this engine? */
export function assessRender(
  s: PageSignals & { jsErrors: number },
  g: Pick<GotoResult, 'status' | 'contentType'>,
  caps: Pick<EngineCapabilities, 'js'>,
  t: RenderThresholds = DEFAULT_THRESHOLDS,
): RenderAssessment {
  const reasons: string[] = [];
  const pending: string[] = [];
  const ct = (g.contentType ?? 'text/html').toLowerCase();
  if (!ct.includes('html') && !ct.includes('xml')) return { broken: false, reasons, pending };
  if (s.jsRequiredMessage && s.bodyTextLength < 2000) reasons.push('page says JavaScript is required');
  if (s.spaRootEmpty && s.bodyTextLength < 500) reasons.push('SPA mount point (#root/#app/...) is empty');
  if (!caps.js && s.noscriptTextLength > 0 && s.bodyTextLength < 200) reasons.push('only <noscript> content is meaningful');
  // Short text is not evidence on its own when the page clearly rendered its controls (a short
  // form or a dropdown demo); engines also measure visible text slightly differently.
  if (s.scriptCount > 0 && s.bodyTextLength < t.minBodyText && s.interactiveCount < 3) reasons.push(`near-empty body text (${s.bodyTextLength} chars) with ${s.scriptCount} script(s)`);
  if (g.status === 200 && s.htmlBytes < t.tinyHtmlBytes && s.scriptCount > 0 && s.bodyTextLength < t.minBodyText) reasons.push(`tiny HTML shell (${s.htmlBytes} bytes) that relies on scripts`);
  if (caps.js && s.jsErrors > 0 && s.bodyTextLength < t.minBodyText) reasons.push(`${s.jsErrors} JavaScript error(s) and an empty page`);
  // Empty widgets only count when the page has little else: a long server-rendered article with
  // an empty search popup or a lazy fragment (Wikipedia, GitHub) is complete as it is.
  const thin = s.bodyTextLength < (t.richBodyText ?? DEFAULT_THRESHOLDS.richBodyText!);
  if (thin && s.scriptCount > 0 && s.emptyCustomElements > 0) {
    if (caps.js) pending.push(`${s.emptyCustomElements} custom element(s) not rendered yet`);
    else reasons.push(`${s.emptyCustomElements} empty custom element(s) (web components need JavaScript)`);
  }
  if (thin && s.scriptCount > 0 && s.emptyDynamicContainers > 0) {
    if (caps.js) pending.push(`${s.emptyDynamicContainers} empty result container(s)`);
    else reasons.push(`${s.emptyDynamicContainers} script-populated container(s) are empty (feed / listbox / grid / busy)`);
  }
  return { broken: reasons.length > 0, reasons: [...new Set(reasons)], pending };
}

// ------------------------------------------------------------------ engine gaps

export type { EngineGap };

/** Extra render reasons caused by an engine's declared gaps. */
export function gapReasons(engine: string, gaps: readonly EngineGap[] | undefined, s: PageSignals): string[] {
  const out: string[] = [];
  if (gaps?.includes('iframes') && s.iframeCount > 0) out.push(`${engine} cannot read iframe content (${s.iframeCount} iframe(s))`);
  if (gaps?.includes('frameset') && (s.framesets ?? 0) > 0) out.push(`${engine} cannot read <frameset> pages`);
  return out;
}

const CAPABILITY_NAMES: ReadonlySet<string> = new Set<Capability>(['js', 'layout', 'screenshot', 'pdf', 'cdp']);

/** True for a capability name (`js`, `pdf`...), false for an engine gap (`actions`, `file-upload`...). */
export function isCapability(x: Capability | EngineGap): x is Capability {
  return CAPABILITY_NAMES.has(x);
}

// ------------------------------------------------------------------ per-route memory

export interface MemoryEntry {
  engine: string;
  reason: string;
  updatedAt: number;
  /** How many times in a row this was (re-)learned; drives the retry back-off (>= 1). */
  strikes?: number;
}

export interface MemoryLookup {
  key: string;
  entry: MemoryEntry;
  /** `fresh`: start on the remembered engine. `retry`: due for a retry on the cheapest engine. */
  state: 'fresh' | 'retry';
}

const HOUR = 3600 * 1000;

/**
 * Persistent memory of which engine worked, keyed by host + first path segment
 * (`shop.test/app`), so one SPA route does not force a heavy engine for the whole site.
 *
 * Decay: an entry is trusted for `retryAfterMs * 2^(strikes-1)` (capped at `ttlMs`); after
 * that the router retries the cheapest engine. If that renders fine the entry is dropped; if
 * it escalates again the entry is re-learned with one more strike (exponential back-off).
 * Entries older than `ttlMs` are ignored.
 */
export class RouterMemory {
  readonly file: string | undefined;
  readonly ttlMs: number;
  readonly retryAfterMs: number;
  private data: Record<string, MemoryEntry> | undefined;

  /** `file` undefined = in-memory only. */
  constructor(file?: string, ttlMs = 7 * 24 * HOUR, retryAfterMs = 6 * HOUR) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.retryAfterMs = Math.min(retryAfterMs, ttlMs);
  }

  private load(): Record<string, MemoryEntry> {
    if (this.data) return this.data;
    this.data = {};
    if (this.file && fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: number; routes?: Record<string, MemoryEntry> };
        // Version 1 (whole-host keys) is only a cache: dropped rather than migrated.
        if (parsed.version === 2 && parsed.routes) this.data = parsed.routes;
      } catch {
        // Corrupt cache: start fresh.
      }
    }
    return this.data;
  }

  private save(): void {
    if (!this.file || !this.data) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 2, routes: this.data }, null, 2));
    fs.renameSync(tmp, this.file);
  }

  /** `host/first-path-segment` for http(s) URLs (`host/` for the root). */
  static key(url: string): string | undefined {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
      const seg = u.pathname.split('/').filter(Boolean)[0] ?? '';
      return `${u.host.toLowerCase()}/${seg}`;
    } catch {
      return undefined;
    }
  }

  /** How long an entry with this many strikes is trusted before a cheaper retry. */
  trustMs(strikes = 1): number {
    return Math.min(this.ttlMs, this.retryAfterMs * 2 ** (Math.max(1, Math.min(strikes, 30)) - 1));
  }

  lookup(url: string, now = Date.now()): MemoryLookup | undefined {
    const key = RouterMemory.key(url);
    if (!key) return undefined;
    const entry = this.load()[key];
    if (!entry) return undefined;
    const age = now - entry.updatedAt;
    if (age > this.ttlMs) return undefined;
    return { key, entry, state: age > this.trustMs(entry.strikes) ? 'retry' : 'fresh' };
  }

  /** The entry to start from, if it is still trusted. */
  get(url: string, now = Date.now()): MemoryEntry | undefined {
    const l = this.lookup(url, now);
    return l?.state === 'fresh' ? l.entry : undefined;
  }

  set(url: string, engine: string, reason: string, now = Date.now()): void {
    const k = RouterMemory.key(url);
    if (!k) return;
    const prev = this.load()[k];
    // Re-learned after a retry (entry still within TTL): one more strike, longer back-off.
    const strikes = prev && prev.engine === engine && now - prev.updatedAt <= this.ttlMs ? (prev.strikes ?? 1) + 1 : 1;
    this.load()[k] = { engine, reason, updatedAt: now, strikes };
    this.save();
  }

  delete(url: string): void {
    const k = RouterMemory.key(url);
    if (!k || !(k in this.load())) return;
    this.data = Object.fromEntries(Object.entries(this.load()).filter(([key]) => key !== k));
    this.save();
  }

  entries(): Record<string, MemoryEntry> {
    return { ...this.load() };
  }
}

// ------------------------------------------------------------------ router

export interface RouterEngine {
  name: string;
  cost: number;
  capabilities: EngineCapabilities;
  /** Declared detectable gaps (see EngineGap). */
  gaps?: readonly EngineGap[];
}

export interface RouterOptions {
  /** 'auto' or a specific engine name. */
  engine?: string;
  /** Allow escalation to more capable engines. Default true. */
  escalate?: boolean;
  memory?: RouterMemory;
  thresholds?: RenderThresholds;
}

/** Per-engine render outcomes seen by one router (one count per navigation attempt). */
export interface EngineStats {
  /** Navigations judged on this engine. */
  attempts: number;
  /** Render looked fine. */
  ok: number;
  /** Render looked broken (escalated when a better engine existed). */
  broken: number;
  /** Navigations that ended on this engine after an escalation. */
  escalatedTo: number;
  /** ok / attempts. */
  successRate: number;
}

type Counters = Omit<EngineStats, 'successRate'>;

export class Router {
  readonly engines: RouterEngine[];
  readonly forced: string | undefined;
  readonly escalate: boolean;
  readonly memory: RouterMemory | undefined;
  readonly thresholds: RenderThresholds;
  private readonly counters = new Map<string, Counters>();
  /** Latest assessment per engine+URL (settle polling re-assesses), finalised lazily. */
  private readonly pending = new Map<string, { engine: string; url: string; broken: boolean }>();

  /** `engines`: the usable engines (available + configured), any order. */
  constructor(engines: RouterEngine[], opts: RouterOptions = {}) {
    this.engines = [...engines].sort((a, b) => a.cost - b.cost);
    this.forced = opts.engine && opts.engine !== 'auto' ? opts.engine : undefined;
    this.escalate = opts.escalate ?? true;
    this.memory = opts.memory;
    this.thresholds = opts.thresholds ?? DEFAULT_THRESHOLDS;
    if (this.forced && !this.engines.some((e) => e.name === this.forced)) {
      throw new EngineUnavailableError(this.forced, `engine "${this.forced}" is not available (available: ${this.engines.map((e) => e.name).join(', ') || 'none'})`);
    }
  }

  private costOf(name: string): number {
    return this.engines.find((e) => e.name === name)?.cost ?? Infinity;
  }

  /** Pick the first engine for a navigation. */
  initial(url: string): { engine: string; reason: string; forced: boolean; fromMemory: boolean } {
    this.flush();
    if (this.forced) return { engine: this.forced, reason: `engine forced to "${this.forced}"`, forced: true, fromMemory: false };
    const first = this.engines[0];
    if (!first) throw new Error('no engines available');
    const m = this.memory?.lookup(url);
    if (m && this.engines.some((e) => e.name === m.entry.engine)) {
      if (m.state === 'fresh') return { engine: m.entry.engine, reason: `remembered for ${m.key}: ${m.entry.reason}`, forced: false, fromMemory: true };
      return { engine: first.name, reason: `memory for ${m.key} (${m.entry.engine}) is due for a retry on the cheapest engine`, forced: false, fromMemory: false };
    }
    return { engine: first.name, reason: `cheapest available engine`, forced: false, fromMemory: false };
  }

  /**
   * Next engine after `current`, optionally one that has `need`: a capability (`pdf`), or no
   * declared gap of that name (`actions`, `file-upload`...).
   */
  next(current: string, need?: Capability | EngineGap): string | undefined {
    if (this.forced || !this.escalate) return undefined;
    const idx = this.engines.findIndex((e) => e.name === current);
    for (let i = idx + 1; i < this.engines.length; i++) {
      const e = this.engines[i]!;
      if (!need) return e.name;
      if (isCapability(need) ? e.capabilities[need] : !e.gaps?.includes(need)) return e.name;
    }
    return undefined;
  }

  /** Declared gaps of an engine (empty for unknown engines). */
  gapsOf(engine: string): readonly EngineGap[] {
    return this.engines.find((e) => e.name === engine)?.gaps ?? [];
  }

  assess(s: PageSignals & { jsErrors: number }, g: GotoResult, engine: string): RenderAssessment {
    const info = this.engines.find((e) => e.name === engine);
    const a = assessRender(s, g, info?.capabilities ?? { js: false }, this.thresholds);
    const ct = (g.contentType ?? 'text/html').toLowerCase();
    if (ct.includes('html') || ct.includes('xml')) {
      const extra = gapReasons(engine, info?.gaps, s);
      if (extra.length) {
        a.reasons.push(...extra);
        a.broken = true;
      }
    }
    this.pending.set(`${engine}|${g.url}`, { engine, url: g.url, broken: a.broken });
    return a;
  }

  /** Remember a render-driven escalation so the next visit starts on the right engine. */
  remember(url: string, engine: string, reason: string): void {
    this.flush();
    this.bump(engine, 'escalatedTo');
    if (this.forced) return;
    this.memory?.set(url, engine, reason);
  }

  /** Per-engine render statistics since this router was created. */
  stats(): Record<string, EngineStats> {
    this.flush();
    const out: Record<string, EngineStats> = {};
    for (const [name, c] of this.counters) out[name] = { ...c, successRate: c.attempts ? c.ok / c.attempts : 0 };
    return out;
  }

  private bump(engine: string, field: keyof Counters): void {
    const c = this.counters.get(engine) ?? { attempts: 0, ok: 0, broken: 0, escalatedTo: 0 };
    c[field]++;
    this.counters.set(engine, c);
  }

  /** Finalise pending assessments: the last one per engine+URL wins (after settling). */
  private flush(): void {
    for (const p of this.pending.values()) {
      this.bump(p.engine, 'attempts');
      this.bump(p.engine, p.broken ? 'broken' : 'ok');
      // A remembered heavier engine is no longer needed once a cheaper one rendered fine.
      if (!p.broken && !this.forced && this.memory) {
        const m = this.memory.lookup(p.url);
        if (m && this.costOf(p.engine) < this.costOf(m.entry.engine)) this.memory.delete(p.url);
      }
    }
    this.pending.clear();
  }
}
