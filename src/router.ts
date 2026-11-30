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
import type { Capability, EngineCapabilities, GotoResult } from './engines/types.js';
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
}

export const DEFAULT_THRESHOLDS: RenderThresholds = { minBodyText: 80, tinyHtmlBytes: 600 };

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
  if (s.scriptCount > 0 && s.bodyTextLength < t.minBodyText) reasons.push(`near-empty body text (${s.bodyTextLength} chars) with ${s.scriptCount} script(s)`);
  if (g.status === 200 && s.htmlBytes < t.tinyHtmlBytes && s.scriptCount > 0 && s.bodyTextLength < t.minBodyText) reasons.push(`tiny HTML shell (${s.htmlBytes} bytes) that relies on scripts`);
  if (caps.js && s.jsErrors > 0 && s.bodyTextLength < t.minBodyText) reasons.push(`${s.jsErrors} JavaScript error(s) and an empty page`);
  if (s.scriptCount > 0 && s.emptyCustomElements > 0) {
    if (caps.js) pending.push(`${s.emptyCustomElements} custom element(s) not rendered yet`);
    else reasons.push(`${s.emptyCustomElements} empty custom element(s) (web components need JavaScript)`);
  }
  if (s.scriptCount > 0 && s.emptyDynamicContainers > 0) {
    if (caps.js) pending.push(`${s.emptyDynamicContainers} empty live/result container(s)`);
    else reasons.push(`${s.emptyDynamicContainers} script-populated container(s) are empty (aria-live / listbox / feed)`);
  }
  return { broken: reasons.length > 0, reasons: [...new Set(reasons)], pending };
}

// ------------------------------------------------------------------ per-domain memory

export interface MemoryEntry {
  engine: string;
  reason: string;
  updatedAt: number;
}

/** Persistent per-domain memory of which engine worked (JSON file, TTL). */
export class RouterMemory {
  readonly file: string | undefined;
  readonly ttlMs: number;
  private data: Record<string, MemoryEntry> | undefined;

  /** `file` undefined = in-memory only. */
  constructor(file?: string, ttlMs = 7 * 24 * 3600 * 1000) {
    this.file = file;
    this.ttlMs = ttlMs;
  }

  private load(): Record<string, MemoryEntry> {
    if (this.data) return this.data;
    this.data = {};
    if (this.file && fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: number; domains?: Record<string, MemoryEntry> };
        if (parsed.version === 1 && parsed.domains) this.data = parsed.domains;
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
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, domains: this.data }, null, 2));
    fs.renameSync(tmp, this.file);
  }

  static key(url: string): string | undefined {
    try {
      const u = new URL(url);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.toLowerCase() : undefined;
    } catch {
      return undefined;
    }
  }

  get(url: string, now = Date.now()): MemoryEntry | undefined {
    const k = RouterMemory.key(url);
    if (!k) return undefined;
    const e = this.load()[k];
    if (!e) return undefined;
    if (now - e.updatedAt > this.ttlMs) return undefined;
    return e;
  }

  set(url: string, engine: string, reason: string, now = Date.now()): void {
    const k = RouterMemory.key(url);
    if (!k) return;
    this.load()[k] = { engine, reason, updatedAt: now };
    this.save();
  }

  delete(url: string): void {
    const k = RouterMemory.key(url);
    if (!k) return;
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
}

export interface RouterOptions {
  /** 'auto' or a specific engine name. */
  engine?: string;
  /** Allow escalation to more capable engines. Default true. */
  escalate?: boolean;
  memory?: RouterMemory;
  thresholds?: RenderThresholds;
}

export class Router {
  readonly engines: RouterEngine[];
  readonly forced: string | undefined;
  readonly escalate: boolean;
  readonly memory: RouterMemory | undefined;
  readonly thresholds: RenderThresholds;

  /** `engines`: the usable engines (available + configured), any order. */
  constructor(engines: RouterEngine[], opts: RouterOptions = {}) {
    this.engines = [...engines].sort((a, b) => a.cost - b.cost);
    this.forced = opts.engine && opts.engine !== 'auto' ? opts.engine : undefined;
    this.escalate = opts.escalate ?? true;
    this.memory = opts.memory;
    this.thresholds = opts.thresholds ?? DEFAULT_THRESHOLDS;
    if (this.forced && !this.engines.some((e) => e.name === this.forced)) {
      throw new Error(`engine "${this.forced}" is not available (available: ${this.engines.map((e) => e.name).join(', ') || 'none'})`);
    }
  }

  /** Pick the first engine for a navigation. */
  initial(url: string): { engine: string; reason: string; forced: boolean; fromMemory: boolean } {
    if (this.forced) return { engine: this.forced, reason: `engine forced to "${this.forced}"`, forced: true, fromMemory: false };
    const m = this.memory?.get(url);
    if (m && this.engines.some((e) => e.name === m.engine)) {
      return { engine: m.engine, reason: `remembered for ${RouterMemory.key(url)}: ${m.reason}`, forced: false, fromMemory: true };
    }
    const first = this.engines[0];
    if (!first) throw new Error('no engines available');
    return { engine: first.name, reason: `cheapest available engine`, forced: false, fromMemory: false };
  }

  /** Next engine after `current` (optionally one that has `capability`). */
  next(current: string, capability?: Capability): string | undefined {
    if (this.forced || !this.escalate) return undefined;
    const idx = this.engines.findIndex((e) => e.name === current);
    for (let i = idx + 1; i < this.engines.length; i++) {
      const e = this.engines[i]!;
      if (!capability || e.capabilities[capability]) return e.name;
    }
    return undefined;
  }

  assess(s: PageSignals & { jsErrors: number }, g: GotoResult, engine: string): RenderAssessment {
    const caps = this.engines.find((e) => e.name === engine)?.capabilities ?? { js: false };
    return assessRender(s, g, caps, this.thresholds);
  }

  /** Remember a render-driven escalation so the next visit starts on the right engine. */
  remember(url: string, engine: string, reason: string): void {
    if (this.forced) return;
    this.memory?.set(url, engine, reason);
  }
}
