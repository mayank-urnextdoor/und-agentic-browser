/**
 * Library entry point: `createBrowser()` → `browser.newPage()` → `page.goto()` /
 * `page.snapshot()` / `page.click('e12')`.
 *
 * An UndPage is engine-agnostic: it holds one live engine Session at a time and moves
 * to a more capable engine when the router says so, carrying cookies over and re-binding
 * the agent's refs so they keep working after the switch.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readEnvConfig } from './config.js';
import { EngineCapabilityError, EngineUnavailableError, PolicyViolationError, UndError } from './errors.js';
import { detectEngines, getEngineFactory } from './engines/registry.js';
import type { EngineInfo } from './engines/registry.js';
import type {
  ActionOptions,
  Capability,
  Cookie,
  ElementTarget,
  Engine,
  EngineConfig,
  GotoOptions,
  GotoResult,
  PdfOptions,
  ScreenshotOptions,
  ScrollOptions,
  Session,
  StorageState,
} from './engines/types.js';
import type { ActionKind, GateAction } from './policy/gate.js';
import { JsonlAuditLog } from './policy/audit.js';
import type { PolicyOptions } from './policy/policy.js';
import { Policy } from './policy/policy.js';
import type { RouterAttempt, RouterDecision } from './router.js';
import { Router, RouterMemory } from './router.js';
import type { LinkInfo, RefInfo, Snapshot, SnapshotOptions } from './snapshot/types.js';

export interface BrowserOptions {
  /** 'auto' (default) or an engine name: 'lite' | 'cdp' | 'chromium' | custom. */
  engine?: string;
  /** Allow automatic escalation to more capable engines. Default true. */
  escalate?: boolean;
  /** Policy instance or options. Default: SSRF protection on, everything else open. */
  policy?: Policy | PolicyOptions;
  /** Per-domain router memory: true (default, file in cacheDir), false, or a file path. */
  memory?: boolean | string;
  memoryTtlMs?: number;
  cacheDir?: string;
  headless?: boolean;
  chromiumExecutable?: string;
  cdpEndpoint?: string;
  /** Default timeout for navigation and actions (ms). Default 30000. */
  timeoutMs?: number;
  viewport?: { width: number; height: number };
  /** Override the User-Agent. Default: honest product token (see version.ts). */
  userAgent?: string;
  /** Write a JSONL audit log here (ignored if the policy already has an audit sink). */
  auditLog?: string;
  /**
   * JS engines: if the page looks empty/broken right after load, keep re-checking for up
   * to this long (ms) before escalating or returning. Default 3000.
   */
  settleMs?: number;
}

export interface NavigationResult extends GotoResult {
  engine: string;
  decision: RouterDecision;
}

export interface PageOptions {
  policy?: Policy | PolicyOptions;
  storageState?: StorageState;
}

function toPolicy(p: Policy | PolicyOptions | undefined, defaults: PolicyOptions): Policy {
  if (p instanceof Policy) return p;
  return new Policy({ ...defaults, ...p });
}

export class UndBrowser {
  readonly options: BrowserOptions;
  readonly router: Router;
  private readonly engineConfig: EngineConfig;
  private readonly engines = new Map<string, Engine>();
  private readonly pages = new Set<UndPage>();
  private readonly defaultPolicy: Policy;
  private readonly available: EngineInfo[];

  /** Use `createBrowser()`. */
  constructor(options: BrowserOptions, available: EngineInfo[], router: Router, engineConfig: EngineConfig, policy: Policy) {
    this.options = options;
    this.available = available;
    this.router = router;
    this.engineConfig = engineConfig;
    this.defaultPolicy = policy;
  }

  /** Engines detected at startup (with availability details). */
  engineInfo(): EngineInfo[] {
    return this.available.map((e) => ({ ...e }));
  }

  /** Lazily create (and launch) an engine instance. */
  async engine(name: string): Promise<Engine> {
    let e = this.engines.get(name);
    if (!e) {
      const f = getEngineFactory(name);
      if (!f) throw new EngineUnavailableError(name, `unknown engine "${name}"`);
      e = f.create(this.engineConfig);
      this.engines.set(name, e);
    }
    await e.launch({ headless: this.engineConfig.headless });
    return e;
  }

  async newPage(opts: PageOptions = {}): Promise<UndPage> {
    const policy = opts.policy ? toPolicy(opts.policy, this.defaultPolicy.options) : this.defaultPolicy;
    const page = new UndPage(this, policy, opts.storageState);
    this.pages.add(page);
    return page;
  }

  /** @internal */
  forget(page: UndPage): void {
    this.pages.delete(page);
  }

  async close(): Promise<void> {
    await Promise.all([...this.pages].map((p) => p.close()));
    await Promise.all([...this.engines.values()].map((e) => e.close()));
    this.engines.clear();
  }
}

export async function createBrowser(options: BrowserOptions = {}): Promise<UndBrowser> {
  const env = readEnvConfig();
  const engineConfig: EngineConfig = {
    headless: options.headless ?? env.headless,
    chromiumExecutable: options.chromiumExecutable ?? env.chromiumExecutable,
    cdpEndpoint: options.cdpEndpoint ?? env.cdpEndpoint,
  };
  const available = await detectEngines(engineConfig);
  const usable = available.filter((e) => e.available);
  const cacheDir = options.cacheDir ?? env.cacheDir;
  let memory: RouterMemory | undefined;
  if (options.memory !== false) {
    const file = typeof options.memory === 'string' ? options.memory : path.join(cacheDir, 'router-memory.json');
    memory = new RouterMemory(file, options.memoryTtlMs);
  }
  const engine = options.engine ?? env.engine ?? 'auto';
  const router = new Router(usable, { engine, escalate: options.escalate, memory });
  const auditFile = options.auditLog ?? env.auditLog;
  const policyDefaults: PolicyOptions = { allowPrivateNetwork: env.allowPrivateNetwork };
  if (auditFile) policyDefaults.audit = new JsonlAuditLog(auditFile);
  const policy = toPolicy(options.policy, policyDefaults);
  return new UndBrowser({ ...options, engine }, available, router, engineConfig, policy);
}

/** An engine-agnostic page. All actions go through the policy (gate + audit). */
export class UndPage {
  readonly id = randomUUID().slice(0, 8);
  readonly policy: Policy;
  private readonly browser: UndBrowser;
  private session: Session | undefined;
  private refs: Record<string, RefInfo> = {};
  private initialStorage: StorageState | undefined;
  private _lastDecision: RouterDecision | undefined;
  private lastGoto: GotoOptions = {};
  private closed = false;

  /** Use `browser.newPage()`. */
  constructor(browser: UndBrowser, policy: Policy, storageState?: StorageState) {
    this.browser = browser;
    this.policy = policy;
    this.initialStorage = storageState;
  }

  /** Router decision for the latest navigation (or escalation). */
  get lastDecision(): RouterDecision | undefined {
    return this._lastDecision;
  }

  /** Name of the engine currently serving this page. */
  get engine(): string | undefined {
    return this.session?.engine;
  }

  url(): string {
    return this.session?.url() ?? '';
  }

  private get timeoutMs(): number {
    return this.browser.options.timeoutMs ?? 30_000;
  }

  private async openSession(engineName: string): Promise<Session> {
    const engine = await this.browser.engine(engineName);
    const carried = this.session ? await this.session.storageState().catch(() => undefined) : this.initialStorage;
    const s = await engine.newSession({
      policy: this.policy,
      id: this.id,
      timeoutMs: this.timeoutMs,
      viewport: this.browser.options.viewport,
      userAgent: this.browser.options.userAgent,
      storageState: carried && carried.cookies.length ? { cookies: carried.cookies, origins: [] } : undefined,
    });
    return s;
  }

  private async switchTo(s: Session): Promise<void> {
    const old = this.session;
    this.session = s;
    if (old && old !== s) await old.close().catch(() => undefined);
  }

  async goto(url: string, opts: GotoOptions = {}): Promise<NavigationResult> {
    this.assertOpen();
    const pageUrl = this.url();
    await this.policy.authorize({ kind: 'goto', sessionId: this.id, pageUrl, url });
    await this.policy.assertUrl(url, 'navigation').catch(async (err: unknown) => {
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'denied', url, reason: (err as Error).message });
      throw err;
    });
    const router = this.browser.router;
    const init = router.initial(url);
    const decision: RouterDecision = { engine: init.engine, initial: init.engine, reason: init.reason, forced: init.forced, fromMemory: init.fromMemory, escalations: 0, attempts: [] };
    this._lastDecision = decision;
    this.lastGoto = opts;
    let engineName: string | undefined = init.engine;
    let lastErr: unknown;
    let renderEscalation: string | undefined;
    let fallback: { result: GotoResult; engine: string } | undefined;

    while (engineName) {
      const t0 = Date.now();
      const attempt: RouterAttempt = { engine: engineName, outcome: 'ok', ms: 0 };
      decision.attempts.push(attempt);
      let session: Session;
      try {
        session = this.session?.engine === engineName ? this.session : await this.openSession(engineName);
      } catch (err) {
        attempt.outcome = 'unavailable';
        attempt.reason = (err as Error).message;
        attempt.ms = Date.now() - t0;
        lastErr = err;
        engineName = router.next(engineName);
        if (engineName) decision.escalations++;
        continue;
      }
      let result: GotoResult;
      try {
        result = await session.goto(url, opts);
      } catch (err) {
        attempt.ms = Date.now() - t0;
        attempt.outcome = 'failed';
        attempt.reason = (err as Error).message;
        if (session !== this.session) await session.close().catch(() => undefined);
        lastErr = err;
        // Policy violations and plain network failures on `lite` will not improve elsewhere.
        if (err instanceof PolicyViolationError || engineName === 'lite') break;
        engineName = router.next(engineName);
        if (engineName) decision.escalations++;
        continue;
      }
      await this.switchTo(session);
      this.refs = {};
      const next = router.next(engineName);
      if (next || session.capabilities.js) {
        let a = router.assess(await session.signals(), result, engineName);
        // JS engines: content may still be hydrating after `load` (timers, deferred
        // renders). Poll briefly before calling the render broken.
        if ((a.broken || a.pending.length) && session.capabilities.js) {
          const settle = this.browser.options.settleMs ?? 3000;
          const t1 = Date.now();
          // Broken-looking pages get the full settle time; merely "pending" ones half of it.
          while ((a.broken && Date.now() - t1 < settle) || (!a.broken && a.pending.length && Date.now() - t1 < settle / 2)) {
            await new Promise((r) => setTimeout(r, 250));
            a = router.assess(await session.signals(), result, engineName);
          }
        }
        if (a.broken && next) {
          attempt.outcome = 'escalated';
          attempt.reason = a.reasons.join('; ');
          attempt.ms = Date.now() - t0;
          fallback = { result, engine: engineName };
          renderEscalation = `${engineName} render looked broken: ${attempt.reason}`;
          decision.escalations++;
          engineName = next;
          continue;
        }
      }
      attempt.ms = Date.now() - t0;
      decision.engine = engineName;
      if (renderEscalation && decision.escalations > 0) router.remember(url, engineName, renderEscalation);
      if (decision.escalations > 0) decision.reason = `${decision.reason}; escalated to ${engineName}${renderEscalation ? ` (${renderEscalation})` : ''}`;
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'ok', engine: engineName, url: result.finalUrl, durationMs: Date.now() - t0 });
      return { ...result, engine: engineName, decision };
    }
    // A cheaper engine loaded the page but looked broken, and nothing better worked:
    // return its result rather than failing (the decision explains what happened).
    if (fallback && this.session?.engine === fallback.engine) {
      decision.engine = fallback.engine;
      decision.reason = `${decision.reason}; escalation failed, kept ${fallback.engine} result`;
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'ok', engine: fallback.engine, url: fallback.result.finalUrl, reason: 'escalation failed' });
      return { ...fallback.result, engine: fallback.engine, decision };
    }
    await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'error', url, error: (lastErr as Error)?.message });
    if (lastErr) throw lastErr;
    throw new UndError('NO_ENGINE', `no engine could load ${url}`);
  }

  private assertOpen(): void {
    if (this.closed) throw new UndError('PAGE_CLOSED', 'page is closed');
  }

  private requireSession(): Session {
    this.assertOpen();
    if (!this.session) throw new UndError('NO_PAGE', 'call goto() before using the page');
    return this.session;
  }

  /**
   * Run an operation; if the current engine lacks a capability, move to the cheapest engine
   * that has it (re-navigating to the current URL, carrying cookies and refs) and retry once.
   */
  private async withEscalation<T>(op: string, fn: (s: Session) => Promise<T>): Promise<T> {
    const s = this.requireSession();
    try {
      return await fn(s);
    } catch (err) {
      if (!(err instanceof EngineCapabilityError)) throw err;
      const target = this.browser.router.next(s.engine, err.capability);
      if (!target) throw err;
      await this.escalateTo(target, `${op} requires capability "${err.capability}" which ${s.engine} lacks`);
      return fn(this.requireSession());
    }
  }

  private async escalateTo(engineName: string, reason: string): Promise<void> {
    const from = this.requireSession();
    const url = from.url();
    const t0 = Date.now();
    const s = await this.openSession(engineName);
    try {
      await s.goto(url, this.lastGoto);
    } catch (err) {
      await s.close().catch(() => undefined);
      throw err;
    }
    await this.switchTo(s);
    // Only main-document refs can be re-located structurally; frame refs (f1e3) are re-issued.
    const refList = Object.values(this.refs).filter((r) => /^e\d+$/.test(r.ref));
    if (refList.length) await s.adoptRefs(refList);
    const d = this._lastDecision;
    if (d) {
      d.attempts.push({ engine: engineName, outcome: 'ok', reason, ms: Date.now() - t0 });
      d.escalations++;
      d.engine = engineName;
    }
    await this.policy.audit({ action: 'escalate', sessionId: this.id, outcome: 'ok', engine: engineName, url, reason, durationMs: Date.now() - t0 });
  }

  private async targetInfo(target: ElementTarget | undefined): Promise<{ ref?: string; selector?: string; info?: RefInfo }> {
    if (target === undefined) return {};
    if (typeof target !== 'string') return { selector: target.selector };
    const info = this.refs[target] ?? (await this.session?.describe(target).catch(() => null)) ?? undefined;
    return { ref: target, info };
  }

  /** Gate + audit wrapper for actions. */
  private async act<T>(kind: ActionKind, target: ElementTarget | undefined, extra: Partial<GateAction>, fn: (s: Session) => Promise<T>): Promise<T> {
    const s = this.requireSession();
    const t = await this.targetInfo(target);
    const action: GateAction = { kind, sessionId: this.id, pageUrl: s.url(), engine: s.engine, ...extra };
    if (t.ref) action.ref = t.ref;
    if (t.selector) action.selector = t.selector;
    if (t.info) action.target = t.info;
    await this.policy.authorize(action);
    const t0 = Date.now();
    const auditTarget = t.info ? { role: t.info.role, name: t.info.name, secret: t.info.secret } : undefined;
    try {
      const out = await this.withEscalation(kind, fn);
      await this.policy.audit({ action: kind, sessionId: this.id, outcome: 'ok', engine: this.engine, url: this.url(), ref: t.ref, selector: t.selector, target: auditTarget, valueLength: extra.valueLength, durationMs: Date.now() - t0 });
      return out;
    } catch (err) {
      await this.policy.audit({ action: kind, sessionId: this.id, outcome: 'error', engine: this.engine, url: this.url(), ref: t.ref, selector: t.selector, target: auditTarget, valueLength: extra.valueLength, error: (err as Error).message, durationMs: Date.now() - t0 });
      throw err;
    }
  }

  // ---------------------------------------------------------------- reading

  async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    const snap = await this.requireSession().snapshot(opts);
    this.refs = snap.refs;
    return snap;
  }
  async markdown(): Promise<string> {
    return this.requireSession().markdown();
  }
  async links(): Promise<LinkInfo[]> {
    return this.requireSession().links();
  }
  async text(): Promise<string> {
    return this.requireSession().text();
  }
  async content(): Promise<string> {
    return this.requireSession().content();
  }

  // ---------------------------------------------------------------- actions

  async evaluate<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T> {
    return this.act('evaluate', undefined, {}, (s) => s.evaluate<T>(fn, arg));
  }
  async click(target: ElementTarget, opts?: ActionOptions): Promise<void> {
    return this.act('click', target, {}, (s) => s.click(target, opts));
  }
  async fill(target: ElementTarget, value: string, opts?: ActionOptions): Promise<void> {
    return this.act('fill', target, { valueLength: value.length }, (s) => s.fill(target, value, opts));
  }
  async type(target: ElementTarget, text: string, opts?: ActionOptions): Promise<void> {
    return this.act('type', target, { valueLength: text.length }, (s) => s.type(target, text, opts));
  }
  async press(key: string, target?: ElementTarget, opts?: ActionOptions): Promise<void> {
    return this.act('press', target, { key }, (s) => s.press(key, target, opts));
  }
  async select(target: ElementTarget, values: string | string[], opts?: ActionOptions): Promise<string[]> {
    return this.act('select', target, {}, (s) => s.select(target, values, opts));
  }
  async scroll(opts: ScrollOptions = {}): Promise<void> {
    return this.act('scroll', opts.target, {}, (s) => s.scroll(opts));
  }
  async screenshot(opts: ScreenshotOptions = {}): Promise<Buffer> {
    return this.act('screenshot', opts.target, {}, (s) => s.screenshot(opts));
  }
  async pdf(opts: PdfOptions = {}): Promise<Buffer> {
    return this.act('pdf', undefined, {}, (s) => s.pdf(opts));
  }

  // ---------------------------------------------------------------- state

  async cookies(urls?: string[]): Promise<Cookie[]> {
    return this.requireSession().cookies(urls);
  }
  async setCookies(cookies: Cookie[]): Promise<void> {
    return this.act('setCookies', undefined, {}, (s) => s.setCookies(cookies));
  }
  async storageState(): Promise<StorageState> {
    return this.requireSession().storageState();
  }

  /** Force a move to a specific engine now (keeps URL, cookies and refs). */
  async useEngine(engineName: string, reason = 'requested by caller'): Promise<void> {
    if (this.session?.engine === engineName) return;
    if (!this.session) {
      this.session = await this.openSession(engineName);
      return;
    }
    await this.escalateTo(engineName, reason);
  }

  /** Capability check for the current engine. */
  can(capability: Capability): boolean {
    return this.session ? this.session.capabilities[capability] : false;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.session?.close().catch(() => undefined);
    this.session = undefined;
    this.browser.forget(this);
  }
}
