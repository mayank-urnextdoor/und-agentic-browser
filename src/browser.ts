/**
 * Library entry point: `createBrowser()` → `browser.newPage()` → `page.goto()` /
 * `page.snapshot()` / `page.click('e12')`.
 *
 * An UndPage is engine-agnostic: it holds one live engine Session at a time and moves
 * to a more capable engine when the router says so, carrying cookies over and re-binding
 * the agent's refs so they keep working after the switch.
 *
 * Safety wiring (engine-agnostic): every action is authorised by the Policy with live
 * context about its target; everything read from a page marks the session as having seen
 * untrusted input and feeds the taint tracker; `secret:name` values are resolved from the
 * local vault after the policy checked the page origin; and every output handed back to the
 * agent is scrubbed of secret values.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readEnvConfig } from './config.js';
import { ActionError, ConfirmationRequiredError, EngineCapabilityError, EngineUnavailableError, EvaluationError, NavigationError, NetworkError, PolicyViolationError, UndError } from './errors.js';
import { detectEngines, getEngineFactory } from './engines/registry.js';
import type { EngineInfo } from './engines/registry.js';
import type {
  ActionOptions,
  Capability,
  Cookie,
  DialogDecision,
  DialogHandler,
  ElementTarget,
  Engine,
  EngineConfig,
  GotoOptions,
  GotoResult,
  PageDialog,
  PdfOptions,
  PopupHandle,
  ScreenshotOptions,
  ScrollOptions,
  Session,
  StorageState,
  UploadFile,
} from './engines/types.js';
import type { ActionKind, ActionTarget, GateAction } from './policy/gate.js';
import { matchesAnyOrigin, originOf } from './policy/origin.js';
import { redactDeep } from './policy/redact.js';
import type { SafetyStatus } from './policy/risk.js';
import { parseSecretRef, SECRET_MASK } from './policy/secrets.js';
import { JsonlAuditLog } from './policy/audit.js';
import type { PolicyOptions } from './policy/policy.js';
import { Policy } from './policy/policy.js';
import type { RouterAttempt, RouterDecision } from './router.js';
import { Router, RouterMemory } from './router.js';
import { suggest } from './suggest.js';
import type { LinkInfo, RefInfo, Snapshot, SnapshotOptions } from './snapshot/types.js';

/** Built-in engine names; registered custom engines are accepted too (any string). */
export type EngineName = 'auto' | 'lite' | 'obscura' | 'lightpanda' | 'cdp' | 'chromium';

/**
 * Options for `createBrowser`. The browser owns engine processes (Chromium, Obscura,
 * Lightpanda) and connection pools: always `await browser.close()` when done (in a
 * `finally`), or the Node process will not exit.
 */
export interface BrowserOptions {
  /**
   * 'auto' (default) or an engine name. An unknown name throws EngineUnavailableError
   * (`known: false`, with `suggestions`); a known engine that is not usable here (Chromium not
   * installed, no CDP endpoint) throws EngineUnavailableError saying why.
   */
  engine?: EngineName | (string & {});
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
  /**
   * Stop escalating once a navigation has spent this long (ms) and an earlier engine already
   * loaded the page: its result is kept (the decision says so). Default 20000.
   */
  escalationBudgetMs?: number;
  /** Engines to leave out of routing for this browser (in addition to UND_DISABLE_ENGINES). */
  disableEngines?: string[];
}

/**
 * Operations that act on a page. In auto mode they never run on a read-tier engine (declared
 * gap `actions`, e.g. Obscura): the page moves to an engine that can act first.
 */
const ACTING_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>(['click', 'fill', 'type', 'press', 'select', 'hover', 'upload', 'evaluate']);
/** A prompt() that asks for a credential: its answer is treated like typing into a password field. */
const SECRET_PROMPT_RE = /\b(pass(?:word|code|phrase)?|pin|otp|one[- ]time|verification code|security code|2fa|mfa|cvv|cvc|secret|api[- ]?key|token)\b/i;

export interface NavigationResult extends GotoResult {
  engine: string;
  decision: RouterDecision;
}

export interface PageOptions {
  policy?: Policy | PolicyOptions;
  storageState?: StorageState;
  /**
   * Pages with the same group share one browser context per engine (cookies, localStorage,
   * cache), like tabs of one browser window. They must use the same Policy. Default: each page
   * gets its own isolated context.
   */
  contextGroup?: string;
}

// ---------------------------------------------------------------- events and hooks
// Observation points for the live view and the recorder (src/live, src/record). They are
// additive: nothing here changes how actions are authorised or executed.

/** Result of an action as seen by observers. `denied`: policy/gate refused; `rejected`: a human (or no handler) did not confirm. */
export type PageActionOutcome = 'ok' | 'error' | 'denied' | 'rejected';

export interface PageActionEvent {
  seq: number;
  ts: string;
  pageId: string;
  kind: ActionKind;
  /** Page URL when the action started. */
  pageUrl: string;
  /** Page URL after the action (requested URL for `goto`). */
  url: string;
  engine?: string;
  ref?: string;
  selector?: string;
  target?: RefInfo;
  key?: string;
  valueLength?: number;
  /**
   * Value passed to fill/type. Only present when the target is a known, non-secret field:
   * values for secret fields (password, OTP, card) and unknown targets are never emitted.
   */
  value?: string;
  /** Values passed to select. */
  values?: string[];
  scroll?: Omit<ScrollOptions, 'target'>;
  outcome: PageActionOutcome;
  error?: string;
  durationMs: number;
}

export interface PageNavigateEvent {
  ts: string;
  pageId: string;
  url: string;
  finalUrl: string;
  status: number | null;
  engine: string;
  decision: RouterDecision;
}

export interface PageHandoffEvent {
  ts: string;
  pageId: string;
  id: string;
  phase: 'start' | 'end';
  reason: string;
  outcome?: HandoffResult['outcome'];
}

/** A JavaScript dialog the page opened and what happened to it (`hold`: left open for `handleDialog`). */
export interface PageDialogEvent extends PageDialog {
  ts: string;
  pageId: string;
  decision: DialogDecision;
}

export interface PageEventMap {
  action: [PageActionEvent];
  navigate: [PageNavigateEvent];
  snapshot: [Snapshot];
  handoff: [PageHandoffEvent];
  engine: [{ ts: string; pageId: string; engine: string; reason: string }];
  /** A JavaScript dialog opened (see `UndPage.dialogPolicy`). */
  dialog: [PageDialogEvent];
  /**
   * The page opened a popup (target=_blank, window.open) and it is now an UndPage of its own.
   * Popups are only adopted while something listens to this event; otherwise they stay unmanaged.
   */
  popup: [UndPage];
  close: [];
}

/** Passed to `onBeforeAction` hooks, after authorisation and right before the engine acts. */
export interface ActionHookContext {
  page: UndPage;
  kind: ActionKind;
  ref?: string;
  selector?: string;
  info?: RefInfo;
  /** The engine session about to run the action. Read-only use (no navigation, no input). */
  session: Session;
}
export type ActionHook = (ctx: ActionHookContext) => void | Promise<void>;

export interface HandoffRequest {
  id: string;
  page: UndPage;
  reason: string;
  url: string;
  engine?: string;
  /** Give up after this long (ms); handlers then resolve `{ outcome: 'timeout' }`. */
  timeoutMs?: number;
}
export interface HandoffResult {
  outcome: 'done' | 'cancelled' | 'timeout';
}
/**
 * Lets a human take over the page (CAPTCHA, MFA/OTP, logins, consent). The live view
 * implements this; it resolves when the human presses Done.
 */
export type HandoffHandler = (req: HandoffRequest) => Promise<HandoffResult>;

export interface HandoffOptions {
  timeoutMs?: number;
  /** Snapshot taken for the agent after the human is done. Default `{ mode: 'interactive' }`. */
  snapshot?: SnapshotOptions;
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
  /** Emits `page` for every page created (live view / recorder attach here). */
  readonly events = new EventEmitter<{ page: [UndPage] }>();
  /** Default hand-off handler for pages of this browser (see `UndPage.handoff`). */
  handoffHandler: HandoffHandler | undefined;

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
    const page = new UndPage(this, policy, opts.storageState, opts.contextGroup);
    this.register(page);
    return page;
  }

  /** @internal */
  register(page: UndPage): void {
    this.pages.add(page);
    try {
      this.events.emit('page', page);
    } catch {
      /* observers never break the caller */
    }
  }

  /** Pages that are currently open. */
  openPages(): UndPage[] {
    return [...this.pages];
  }

  /** @internal */
  forget(page: UndPage): void {
    this.pages.delete(page);
  }

  /**
   * Close every page and stop every engine this browser started (browser processes,
   * managed Obscura / Lightpanda processes, proxies). Required: until it runs, child
   * processes and sockets keep the Node process alive.
   */
  async close(): Promise<void> {
    await Promise.all([...this.pages].map((p) => p.close()));
    await Promise.all([...this.engines.values()].map((e) => e.close()));
    this.engines.clear();
  }
}

/**
 * Create a browser. Call `browser.close()` when done (engines run child processes that keep
 * Node alive otherwise):
 *
 *   const browser = await createBrowser();
 *   try { ... } finally { await browser.close(); }
 */
export async function createBrowser(options: BrowserOptions = {}): Promise<UndBrowser> {
  const env = readEnvConfig();
  const engineConfig: EngineConfig = {
    headless: options.headless ?? env.headless,
    chromiumExecutable: options.chromiumExecutable ?? env.chromiumExecutable,
    cdpEndpoint: options.cdpEndpoint ?? env.cdpEndpoint,
  };
  const detected = await detectEngines(engineConfig);
  const engine = options.engine ?? env.engine ?? 'auto';
  // A visible (headed) browser is for a human to watch and take over: read-tier engines
  // (gap `actions`, e.g. Obscura) have no window, so auto mode leaves them out.
  const headedAuto = engineConfig.headless === false && engine === 'auto';
  const off = new Set(options.disableEngines ?? []);
  const available = detected.map((e) => {
    if (!e.available) return e;
    if (off.has(e.name)) return { ...e, available: false, detail: 'disabled for this browser (disableEngines)' };
    if (headedAuto && e.gaps?.includes('actions')) return { ...e, available: false, detail: 'headless only: not used for a headed browser in auto mode' };
    return e;
  });
  const usable = available.filter((e) => e.available);
  if (engine !== 'auto' && !usable.some((e) => e.name === engine)) {
    const info = available.find((e) => e.name === engine);
    if (!info) {
      const names = ['auto', ...available.map((e) => e.name)];
      const near = suggest(engine, names);
      throw new EngineUnavailableError(engine, `unknown engine "${engine}"${near.length ? ` (did you mean "${near[0]}"?)` : ''}; known engines: ${names.join(', ')}`, { known: false, suggestions: near });
    }
    throw new EngineUnavailableError(engine, `engine "${engine}" is not available: ${info.detail}`);
  }
  const cacheDir = options.cacheDir ?? env.cacheDir;
  let memory: RouterMemory | undefined;
  if (options.memory !== false) {
    const file = typeof options.memory === 'string' ? options.memory : path.join(cacheDir, 'router-memory.json');
    memory = new RouterMemory(file, options.memoryTtlMs);
  }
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
  /** Document the cached `refs` describe (URL without fragment at snapshot time). */
  private refsDoc = '';
  private initialStorage: StorageState | undefined;
  private _lastDecision: RouterDecision | undefined;
  private lastGoto: GotoOptions = {};
  private closed = false;
  private seq = 0;
  private readonly hooks = new Set<ActionHook>();
  private handoffWait: Promise<void> | undefined;
  /** Observe actions, navigations, snapshots and hand-offs (live view, recorder). */
  readonly events = new EventEmitter<PageEventMap>();
  /** Hand-off handler for this page (falls back to the browser's). */
  handoffHandler: HandoffHandler | undefined;
  /**
   * What to do with JavaScript dialogs (browser engines): `accept`, `dismiss` or `hold` (left
   * open until `handleDialog`; the action that opened it returns at once). Default: dismiss.
   */
  dialogPolicy: DialogHandler | undefined;
  private readonly popupJobs = new Set<Promise<void>>();

  /** Use `browser.newPage()`. */
  private readonly contextGroup: string | undefined;

  constructor(browser: UndBrowser, policy: Policy, storageState?: StorageState, contextGroup?: string) {
    this.browser = browser;
    this.policy = policy;
    this.initialStorage = storageState;
    this.contextGroup = contextGroup;
  }

  /** Router decision for the latest navigation (or escalation). */
  get lastDecision(): RouterDecision | undefined {
    return this._lastDecision;
  }

  /** Name of the engine currently serving this page. */
  get engine(): string | undefined {
    return this.session?.engine;
  }

  /** Current URL, with registered secret values scrubbed (a GET form can put them in the query). */
  url(): string {
    return this.policy.safety.secrets.scrub(this.session?.url() ?? '');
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
      // Cookies and localStorage both move with the page (escalation, engine switch, first session).
      storageState: carried && (carried.cookies.length || carried.origins.length) ? carried : undefined,
      contextGroup: this.contextGroup,
    });
    this.bindSession(s);
    return s;
  }

  /** Route the session's dialogs and popups through this page. */
  private bindSession(s: Session): void {
    s.setDialogHandler?.((d) => this.onDialog(d));
    s.setPopupHandler?.((p) => this.onPopup(p));
  }

  private onDialog(d: PageDialog): DialogDecision {
    let decision: DialogDecision;
    try {
      decision = this.dialogPolicy?.(d) ?? 'dismiss';
    } catch {
      decision = 'dismiss';
    }
    this.emit('dialog', { ...d, ts: new Date().toISOString(), pageId: this.id, decision });
    return decision;
  }

  private onPopup(h: PopupHandle): void {
    if (this.closed || !this.events.listenerCount('popup')) return;
    const job: Promise<void> = this.adoptPopup(h)
      .then(
        (p) => this.emit('popup', p),
        () => undefined,
      )
      .finally(() => this.popupJobs.delete(job));
    this.popupJobs.add(job);
  }

  private async adoptPopup(h: PopupHandle): Promise<UndPage> {
    const page = new UndPage(this.browser, this.policy, undefined, this.contextGroup);
    const s = await h.adopt({ id: page.id });
    page.session = s;
    page.bindSession(s);
    const url = s.url();
    page._lastDecision = { engine: s.engine, initial: s.engine, reason: `popup opened by page ${this.id}`, forced: false, fromMemory: false, escalations: 0, attempts: [{ engine: s.engine, outcome: 'ok', ms: 0 }] };
    this.browser.register(page);
    await this.policy.audit({ action: 'goto', sessionId: page.id, outcome: 'ok', engine: s.engine, url, reason: `popup opened by page ${this.id}` });
    if (/^https?:/i.test(url)) this.policy.safety.taint.ingestPageUrl(url);
    return page;
  }

  /** Wait (at most `ms`) until popups this page just opened are adopted and announced. */
  async popupsSettled(ms = 3000): Promise<void> {
    if (!this.popupJobs.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all([...this.popupJobs]), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** The JavaScript dialog held open on this page (see `dialogPolicy`), if any. */
  dialog(): PageDialog | undefined {
    return this.session?.openDialog?.();
  }

  /**
   * Answer the held dialog. Accepting goes through the gate like a click on the dialog's OK
   * button (its message is the button's label), so a confirm() that looks like a payment or
   * an irreversible action needs confirmation. Dismissing is never gated.
   */
  async handleDialog(accept: boolean, promptText?: string, opts?: ActionOptions): Promise<PageDialog> {
    const s = this.requireSession();
    const d = s.openDialog?.();
    if (!d || !s.answerDialog) throw new UndError('NO_DIALOG', 'no JavaScript dialog is open on this page');
    if (!accept) {
      await s.answerDialog(false, undefined, opts);
      await this.policy.audit({ action: 'click', sessionId: this.id, outcome: 'ok', engine: s.engine, url: this.url(), reason: `dismissed a ${d.type} dialog` });
      return d;
    }
    // A prompt() answer is text typed into the page (its script reads it): it is checked like
    // `type` into a field, so taint (data read elsewhere), the Rule of Two, secret-field and
    // value checks all apply. The value is masked in confirmation summaries.
    if (promptText !== undefined && d.type === 'prompt') {
      const field: ActionTarget = { ref: 'dialog', role: 'textbox', tag: 'dialog', name: `prompt: ${d.message}`.slice(0, 300), inDialog: true, secret: SECRET_PROMPT_RE.test(d.message) || undefined };
      const typed: GateAction = { kind: 'type', sessionId: this.id, pageUrl: this.policy.safety.secrets.scrub(s.url()), engine: s.engine, ref: 'dialog', target: field, valueLength: promptText.length };
      if (this.handoffWait) await this.handoffWait;
      await this.refreshSensitive();
      await this.policy.authorize(typed, { value: promptText });
      if (field.secret && promptText) {
        this.policy.safety.secrets.add(promptText);
        this.policy.safety.noteSensitive('secret entered in this session');
      }
    }
    const target: ActionTarget = { ref: 'dialog', role: 'button', tag: 'dialog', name: `OK (${d.type}): ${d.message}`.slice(0, 300), inDialog: true };
    await this.act('click', undefined, { target }, (s2) => s2.answerDialog!(true, promptText, opts));
    return d;
  }

  /** Documents the main frame has loaded (undefined on engines that do not count them). */
  documentCount(): number | undefined {
    return this.session?.documentCount?.();
  }

  /** False once the engine page is gone (browser crashed or closed, page closed itself). */
  alive(): boolean {
    return !this.closed && (this.session?.alive?.() ?? true);
  }

  private async switchTo(s: Session): Promise<void> {
    const old = this.session;
    this.session = s;
    if (old && old !== s) await old.close().catch(() => undefined);
  }

  async goto(url: string, opts: GotoOptions = {}): Promise<NavigationResult> {
    this.assertOpen();
    if (this.handoffWait) await this.handoffWait;
    const pageUrl = this.url();
    await this.refreshSensitive();
    const started = Date.now();
    const report = (outcome: PageActionOutcome, err?: unknown) =>
      this.emitAction({ kind: 'goto', pageUrl, url, engine: this.engine, outcome, error: err ? (err as Error).message : undefined, durationMs: Date.now() - started });
    try {
      await this.policy.authorize({ kind: 'goto', sessionId: this.id, pageUrl, url, destination: url });
      await this.policy.assertUrl(url, 'navigation').catch(async (err: unknown) => {
        // A name that does not resolve is a network failure, not a policy decision.
        if (err instanceof NetworkError) await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'error', url, error: err.message });
        else await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'denied', url, reason: (err as Error).message });
        throw err;
      });
    } catch (err) {
      report(err instanceof ConfirmationRequiredError ? 'rejected' : err instanceof NetworkError ? 'error' : 'denied', err);
      throw err;
    }
    try {
      const nav = this.scrub(await this.navigate(url, opts));
      report('ok');
      this.emit('navigate', { ts: new Date().toISOString(), pageId: this.id, url: nav.url, finalUrl: nav.finalUrl, status: nav.status, engine: nav.engine, decision: nav.decision });
      return nav;
    } catch (err) {
      report(err instanceof PolicyViolationError ? 'denied' : 'error', err);
      throw err;
    }
  }

  /**
   * Back (-1) / forward (+1) through the engine's real history, where it has one (browser
   * engines): bfcache, scroll and form state come back like in a browser. Gated like `goto`
   * (the target entry is authorised before the move). Resolves undefined when the engine has
   * no history or no entry in that direction (the caller can fall back to `goto`).
   */
  async goHistory(delta: -1 | 1): Promise<NavigationResult | undefined> {
    this.assertOpen();
    if (this.handoffWait) await this.handoffWait;
    const s = this.requireSession();
    if (!s.historyEntries || !s.goHistory) return undefined;
    const h = await s.historyEntries().catch(() => undefined);
    const url = h?.entries[h.index + delta];
    if (!url || !/^https?:/i.test(url)) return undefined;
    const pageUrl = this.url();
    await this.refreshSensitive();
    const started = Date.now();
    const report = (outcome: PageActionOutcome, err?: unknown) =>
      this.emitAction({ kind: 'goto', pageUrl, url, engine: s.engine, outcome, error: err ? (err as Error).message : undefined, durationMs: Date.now() - started });
    try {
      await this.policy.authorize({ kind: 'goto', sessionId: this.id, pageUrl, url, destination: url });
      await this.policy.assertUrl(url, 'navigation');
    } catch (err) {
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'denied', url, reason: (err as Error).message });
      report(err instanceof ConfirmationRequiredError ? 'rejected' : 'denied', err);
      throw err;
    }
    let result: GotoResult | null;
    try {
      result = await s.goHistory(delta, this.lastGoto);
    } catch (err) {
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: err instanceof PolicyViolationError ? 'blocked' : 'error', url, error: (err as Error).message });
      report(err instanceof PolicyViolationError ? 'denied' : 'error', err);
      throw err;
    }
    if (!result) return undefined;
    this.refs = {};
    const decision: RouterDecision = {
      engine: s.engine,
      initial: s.engine,
      reason: `${delta < 0 ? 'back' : 'forward'} in ${s.engine}'s own history`,
      forced: false,
      fromMemory: false,
      escalations: 0,
      attempts: [{ engine: s.engine, outcome: 'ok', ms: Date.now() - started }],
    };
    this._lastDecision = decision;
    await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'ok', engine: s.engine, url: result.finalUrl, reason: decision.reason, durationMs: Date.now() - started });
    this.policy.safety.taint.ingestPageUrl(result.finalUrl);
    report('ok');
    this.emit('navigate', { ts: new Date().toISOString(), pageId: this.id, url: result.url, finalUrl: result.finalUrl, status: result.status, engine: s.engine, decision });
    return { ...result, engine: s.engine, decision };
  }

  /**
   * Reload the current document (browser engines; a page that came from a POST is fetched
   * again with GET). Gated like `goto`. Engines without a reload re-load the URL.
   */
  async reload(opts: GotoOptions = {}): Promise<NavigationResult> {
    this.assertOpen();
    if (this.handoffWait) await this.handoffWait;
    const s = this.requireSession();
    const url = this.url();
    if (!s.reload || !/^https?:/i.test(url)) return this.goto(url, opts);
    await this.refreshSensitive();
    const started = Date.now();
    const report = (outcome: PageActionOutcome, err?: unknown) =>
      this.emitAction({ kind: 'goto', pageUrl: url, url, engine: s.engine, outcome, error: err ? (err as Error).message : undefined, durationMs: Date.now() - started });
    try {
      await this.policy.authorize({ kind: 'goto', sessionId: this.id, pageUrl: url, url, destination: url });
      await this.policy.assertUrl(url, 'navigation');
    } catch (err) {
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'denied', url, reason: (err as Error).message });
      report(err instanceof ConfirmationRequiredError ? 'rejected' : 'denied', err);
      throw err;
    }
    let result: GotoResult;
    try {
      result = this.scrub(await s.reload({ ...this.lastGoto, ...opts }));
    } catch (err) {
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: err instanceof PolicyViolationError ? 'blocked' : 'error', url, error: (err as Error).message });
      report(err instanceof PolicyViolationError ? 'denied' : 'error', err);
      throw err;
    }
    this.refs = {};
    const decision: RouterDecision = { engine: s.engine, initial: s.engine, reason: `reload in ${s.engine}`, forced: false, fromMemory: false, escalations: 0, attempts: [{ engine: s.engine, outcome: 'ok', ms: Date.now() - started }] };
    this._lastDecision = decision;
    await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'ok', engine: s.engine, url: result.finalUrl, reason: decision.reason, durationMs: Date.now() - started });
    this.policy.safety.taint.ingestPageUrl(result.finalUrl);
    report('ok');
    this.emit('navigate', { ts: new Date().toISOString(), pageId: this.id, url: result.url, finalUrl: result.finalUrl, status: result.status, engine: s.engine, decision });
    return { ...result, engine: s.engine, decision };
  }

  private async navigate(url: string, opts: GotoOptions): Promise<NavigationResult> {
    const router = this.browser.router;
    const init = router.initial(url);
    const decision: RouterDecision = { engine: init.engine, initial: init.engine, reason: init.reason, forced: init.forced, fromMemory: init.fromMemory, escalations: 0, attempts: [] };
    this._lastDecision = decision;
    this.lastGoto = opts;
    let engineName: string | undefined = init.engine;
    let lastErr: unknown;
    let renderEscalation: string | undefined;
    let fallback: { result: GotoResult; engine: string } | undefined;
    const navStart = Date.now();
    const budget = this.browser.options.escalationBudgetMs ?? 20_000;
    let overBudget = false;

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
      } catch (e) {
        const err = this.networkCause(e, url);
        attempt.ms = Date.now() - t0;
        attempt.outcome = 'failed';
        attempt.reason = (err as Error).message;
        if (session !== this.session) await session.close().catch(() => undefined);
        lastErr = err;
        // Policy violations and network failures (DNS, refused) will not improve elsewhere.
        if (err instanceof PolicyViolationError || err instanceof NetworkError || engineName === 'lite') break;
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
        if (a.broken && next && Date.now() - navStart >= budget) {
          // Out of time: keep this engine's result rather than starting yet another engine.
          overBudget = true;
          attempt.reason = `${a.reasons.join('; ')} (not escalated: escalation budget of ${budget} ms used up)`;
        } else if (a.broken && next) {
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
      if (renderEscalation && decision.escalations > 0 && !overBudget) router.remember(url, engineName, renderEscalation);
      if (decision.escalations > 0) decision.reason = `${decision.reason}; escalated to ${engineName}${renderEscalation ? ` (${renderEscalation})` : ''}`;
      if (overBudget) decision.reason = `${decision.reason}; kept ${engineName} result: escalation budget (${budget} ms) used up`;
      await this.policy.audit({ action: 'goto', sessionId: this.id, outcome: 'ok', engine: engineName, url: result.finalUrl, durationMs: Date.now() - t0 });
      this.policy.safety.taint.ingestPageUrl(result.finalUrl);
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

  /**
   * A browser engine behind the pinning proxy only sees "tunnel connection failed" / "empty
   * response" when a host does not resolve or refuses the connection; the proxy recorded the
   * real cause on the policy. Report it as a NetworkError naming that cause.
   */
  private networkCause(err: unknown, url: string): unknown {
    if (!(err instanceof NavigationError) || err instanceof NetworkError) return err;
    const n = this.policy.recentNetworkError(err.url) ?? this.policy.recentNetworkError(url);
    if (!n) return err;
    return new NetworkError(err.url, `navigation to ${err.url} failed: net::${n.code} (${n.reason})`, { cause: err });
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

  /**
   * Make sure the current engine can act on the page: in auto mode, a page on an engine
   * without JavaScript or on a read-tier engine (declared gap `actions`) moves to the cheapest
   * engine that can act, re-loading the URL and carrying cookies and refs over. A forced engine
   * is left alone (actions then run on it, or fail with a clear error). Returns the engine the
   * page moved to, if it moved.
   */
  async prepareToAct(reason: string): Promise<string | undefined> {
    const s = this.requireSession();
    const router = this.browser.router;
    if (s.capabilities.js && !router.gapsOf(s.engine).includes('actions')) return undefined;
    let target: string | undefined = s.engine;
    do {
      target = router.next(target, 'actions');
    } while (target && !router.engines.find((e) => e.name === target)?.capabilities.js);
    if (!target) return undefined;
    const why = s.capabilities.js ? `${reason}: ${s.engine} is a read-only engine in auto mode (declared gap "actions")` : `${reason} requires capability "js" which ${s.engine} lacks`;
    await this.escalateTo(target, why);
    return target;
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
    this.emit('engine', { ts: new Date().toISOString(), pageId: this.id, engine: engineName, reason });
  }

  /**
   * What an action targets. The live DOM (re-described right now, with form context) wins
   * over the last snapshot, so a page cannot swap an element between snapshot and action
   * to get a different gate decision.
   */
  private async targetInfo(target: ElementTarget | undefined): Promise<{ ref?: string; selector?: string; info?: ActionTarget }> {
    if (target === undefined) return {};
    if (typeof target !== 'string') return { selector: target.selector };
    const live = ((await this.session?.describe(target).catch(() => null)) ?? undefined) as ActionTarget | undefined;
    // The snapshot's cached RefInfo is a fallback (engines cannot describe every ref live, e.g.
    // some frame refs), and only for the document it was taken on: refs restart at e1 on every
    // document, so after a navigation "e5" is a different element.
    const cached = !live && this.refsDoc === docKey(this.session?.url() ?? '') ? (this.refs[target] as ActionTarget | undefined) : undefined;
    return { ref: target, info: live ?? cached };
  }

  /** Rule of Two property B: logged-in cookies on a declared sensitive origin. */
  private async refreshSensitive(): Promise<void> {
    const list = this.policy.options.sensitiveOrigins;
    if (!list?.length || !this.session) return;
    const cookies = await this.session.cookies().catch(() => []);
    for (const c of cookies) {
      const host = c.domain.replace(/^\./, '');
      if (matchesAnyOrigin(list, `https://${host}/`) || matchesAnyOrigin(list, `http://${host}/`)) {
        this.policy.safety.noteSensitive(`logged-in cookies for ${host}`);
      }
    }
  }

  private emit<K extends keyof PageEventMap>(event: K, ...args: PageEventMap[K]): void {
    try {
      (this.events.emit as (e: K, ...a: PageEventMap[K]) => boolean)(event, ...args);
    } catch {
      /* observers never break the agent */
    }
  }

  private emitAction(e: Omit<PageActionEvent, 'seq' | 'ts' | 'pageId'>): void {
    if (!this.events.listenerCount('action')) return;
    const clean = Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Omit<PageActionEvent, 'seq' | 'ts' | 'pageId'>;
    this.emit('action', { seq: ++this.seq, ts: new Date().toISOString(), pageId: this.id, ...clean });
  }

  /** Register a hook that runs right before element actions (used by the recorder). Returns an unsubscribe function. */
  onBeforeAction(hook: ActionHook): () => void {
    this.hooks.add(hook);
    return () => this.hooks.delete(hook);
  }

  /** @internal The engine session currently serving this page (live view screencast and input). */
  activeSession(): Session | undefined {
    return this.session;
  }

  /** True while a human hand-off is in progress (agent actions wait for it). */
  get handoffActive(): boolean {
    return this.handoffWait !== undefined;
  }

  /**
   * Pause the agent and hand the page to a human (CAPTCHA, MFA/OTP, login, consent).
   * Resolves when the human is done, with a fresh snapshot of whatever page they left.
   * Requires a hand-off handler (e.g. a live view). CAPTCHAs are never solved automatically.
   */
  async handoff(reason: string, opts: HandoffOptions = {}): Promise<HandoffResult & { snapshot: Snapshot }> {
    const s = this.requireSession();
    const handler = this.handoffHandler ?? this.browser.handoffHandler;
    if (!handler) throw new UndError('NO_HANDOFF_HANDLER', 'no human hand-off handler is attached to this page (start a live view)');
    if (this.handoffWait) throw new UndError('HANDOFF_ACTIVE', 'a hand-off is already in progress on this page');
    const id = randomUUID().slice(0, 8);
    let release!: () => void;
    this.handoffWait = new Promise<void>((r) => (release = r));
    this.emit('handoff', { ts: new Date().toISOString(), pageId: this.id, id, phase: 'start', reason });
    let result: HandoffResult = { outcome: 'cancelled' };
    try {
      result = await handler({ id, page: this, reason, url: s.url(), engine: s.engine, timeoutMs: opts.timeoutMs });
    } finally {
      this.handoffWait = undefined;
      release();
      this.emit('handoff', { ts: new Date().toISOString(), pageId: this.id, id, phase: 'end', reason, outcome: result.outcome });
    }
    // The human may have navigated: give the agent a fresh view (and fresh refs).
    const snapshot = await this.snapshot(opts.snapshot ?? { mode: 'interactive' });
    return { ...result, snapshot };
  }

  private async runHooks(kind: ActionKind, t: { ref?: string; selector?: string; info?: RefInfo }, session: Session): Promise<void> {
    for (const h of this.hooks) {
      try {
        await h({ page: this, kind, ref: t.ref, selector: t.selector, info: t.info, session });
      } catch {
        /* hooks are observers */
      }
    }
  }

  /** Content from the current page reached the agent: Rule of Two property A + taint. */
  private noteRead(text: string | undefined, links: (string | undefined)[] = []): void {
    const url = this.url();
    const origin = originOf(url);
    if (!origin) return;
    const safety = this.policy.safety;
    safety.noteUntrusted(url);
    safety.taint.ingestPageUrl(url);
    if (text) safety.taint.ingest(origin, text);
    for (const l of links) if (l) safety.taint.ingestLink(origin, l);
  }

  /** Scrub secret values (vault secrets, values typed into secret fields) from anything returned to the agent. */
  private scrub<T>(v: T): T {
    return this.policy.safety.secrets.scrubDeep(v);
  }

  private secretValue(name: string): string {
    const e = this.policy.vault.get(name);
    if (!e) throw new PolicyViolationError('secret-missing', name, `no secret named "${name}" in the vault`);
    return e.value;
  }

  /** Current Rule-of-Two, scope, taint and secret status (for MCP tools and UIs). */
  safetyStatus(): SafetyStatus {
    return this.policy.status();
  }

  /** The GateAction for an action as the gate sees it (live target, form context, destination). */
  private async gateAction(kind: ActionKind, target: ElementTarget | undefined, extra: Partial<GateAction>): Promise<{ t: { ref?: string; selector?: string; info?: ActionTarget }; action: GateAction }> {
    if (this.handoffWait) await this.handoffWait;
    this.requireSession();
    // Read-tier engines never act in auto mode: move first, so the gate sees the live target on the acting engine.
    if (ACTING_KINDS.has(kind) && this.session!.capabilities.js) await this.prepareToAct(kind);
    const s = this.requireSession();
    const t = await this.targetInfo(target);
    const action: GateAction = { kind, sessionId: this.id, pageUrl: this.policy.safety.secrets.scrub(s.url()), engine: s.engine, ...extra };
    if (t.ref) action.ref = t.ref;
    if (t.selector) action.selector = t.selector;
    if (t.info) action.target = t.info;
    if (kind === 'press' && extra.key && /^(Enter|NumpadEnter)$/.test(extra.key) && action.target?.implicitSubmit) action.target = { ...action.target, submits: true };
    const tt = action.target;
    if (!action.destination && tt) action.destination = tt.submits && tt.form ? tt.form.action : tt.role === 'link' ? tt.href : undefined;
    return { t, action };
  }

  /**
   * Run the policy and gate (and any confirmation they need) for a fill, click or select
   * without performing it, so a batch (a form fill) can be checked before anything changes.
   * Throws exactly like the action would. A confirm handler that remembers approvals within
   * one call (the MCP broker does) then lets the same action through without asking again.
   */
  async authorizeOnly(kind: 'fill' | 'click' | 'select', target: ElementTarget, value?: string): Promise<void> {
    const extra: Partial<GateAction> = {};
    const secretRef = kind === 'fill' && value !== undefined ? parseSecretRef(value) : undefined;
    if (secretRef) {
      extra.secretRef = secretRef;
      extra.valueLength = this.policy.vault.get(secretRef)?.value.length;
    } else if (kind === 'fill' && value !== undefined) extra.valueLength = value.length;
    const { action } = await this.gateAction(kind, target, extra);
    await this.refreshSensitive();
    await this.policy.authorize(action, { value: kind === 'fill' ? value : undefined });
  }

  /** Gate + audit wrapper for actions. */
  private async act<T>(
    kind: ActionKind,
    target: ElementTarget | undefined,
    extra: Partial<GateAction>,
    fn: (s: Session) => Promise<T>,
    observed: Pick<PageActionEvent, 'value' | 'values' | 'scroll'> = {},
  ): Promise<T> {
    const { t, action } = await this.gateAction(kind, target, extra);
    const t0 = Date.now();
    // Values are only ever observed for known, non-secret targets.
    const safeValue = t.info && !t.info.secret ? observed.value : undefined;
    const report = (outcome: PageActionOutcome, err?: unknown) =>
      this.emitAction({
        kind,
        pageUrl: action.pageUrl,
        url: this.url(),
        engine: this.engine,
        ref: t.ref,
        selector: t.selector,
        target: t.info,
        key: extra.key,
        valueLength: extra.valueLength,
        value: safeValue,
        values: observed.values,
        scroll: observed.scroll,
        outcome,
        error: err ? (err as Error).message : undefined,
        durationMs: Date.now() - t0,
      });
    try {
      await this.refreshSensitive();
      await this.policy.authorize(action, { value: observed.value });
    } catch (err) {
      report(err instanceof ConfirmationRequiredError ? 'rejected' : 'denied', err);
      throw err;
    }
    if ((kind === 'fill' || kind === 'type') && (action.secretRef || action.target?.secret)) {
      if (observed.value && !action.secretRef) this.policy.safety.secrets.add(observed.value);
      this.policy.safety.noteSensitive('secret entered in this session');
    }
    const auditTarget = t.info ? { role: t.info.role, name: t.info.name, secret: t.info.secret } : undefined;
    const run = this.hooks.size && target !== undefined ? (s2: Session) => this.runHooks(kind, t, s2).then(() => fn(s2)) : fn;
    const docBefore = docKey(this.session?.url() ?? '');
    try {
      const out = await this.withEscalation(kind, run);
      // An action that navigated (link, form, script) leaves a new document: its refs are new.
      if (docKey(this.session?.url() ?? '') !== docBefore) this.refs = {};
      await this.policy.audit({ action: kind, sessionId: this.id, outcome: 'ok', engine: this.engine, url: this.url(), ref: t.ref, selector: t.selector, target: auditTarget, valueLength: extra.valueLength, secretRef: extra.secretRef, durationMs: Date.now() - t0 });
      report('ok');
      return out;
    } catch (err) {
      if (docKey(this.session?.url() ?? '') !== docBefore) this.refs = {};
      await this.policy.audit({ action: kind, sessionId: this.id, outcome: err instanceof PolicyViolationError ? 'blocked' : 'error', engine: this.engine, url: this.url(), ref: t.ref, selector: t.selector, target: auditTarget, valueLength: extra.valueLength, secretRef: extra.secretRef, rules: err instanceof PolicyViolationError ? [err.rule] : undefined, error: (err as Error).message, durationMs: Date.now() - t0 });
      if (err instanceof Error) err.message = this.policy.safety.secrets.scrub(err.message);
      const wrapped = wrapEngineError(kind, err);
      report('error', wrapped);
      throw wrapped;
    }
  }

  // ---------------------------------------------------------------- reading

  async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    const session = this.requireSession();
    const snap = countVaultScrubs(await session.snapshot(opts), (s) => this.scrub(s));
    this.refs = snap.refs;
    this.refsDoc = docKey(session.url());
    this.noteRead(snap.text, Object.values(snap.refs).map((r) => r.href));
    this.emit('snapshot', snap);
    return snap;
  }
  async markdown(): Promise<string> {
    const md = this.scrub(await this.requireSession().markdown());
    this.noteRead(md);
    return md;
  }
  async links(): Promise<LinkInfo[]> {
    const links = this.scrub(await this.requireSession().links());
    this.noteRead(links.map((l) => l.text).join('\n'), links.map((l) => l.href));
    return links;
  }
  async text(): Promise<string> {
    const t = this.scrub(await this.requireSession().text());
    this.noteRead(t);
    return t;
  }
  async content(): Promise<string> {
    const html = this.scrub(await this.requireSession().content());
    this.noteRead(html);
    return html;
  }

  // ---------------------------------------------------------------- actions

  /** Run JavaScript in the page. Results are redacted (cards, OTPs, secret values) and count as untrusted input. */
  async evaluate<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T> {
    const out = this.scrub(redactDeep(await this.act('evaluate', undefined, {}, (s) => s.evaluate<T>(fn, arg))));
    let text: string | undefined;
    try {
      text = typeof out === 'string' ? out : JSON.stringify(out)?.slice(0, 200_000);
    } catch {
      text = undefined;
    }
    this.noteRead(text);
    return out;
  }
  /**
   * Run a function (source of `(el, arg) => ...`) with the element for `target` (`el` is
   * null without a target). The engine resolves the ref itself, so the page never sees the
   * ref table. Gated and redacted like `evaluate`. JS engines only.
   */
  async evaluateOn<T = unknown>(program: { ref?: ElementTarget; fn: string; arg?: unknown }): Promise<T> {
    const { ref, fn, arg } = program;
    if (ref === undefined) return this.evaluate<T>(`(${fn})(null, ${JSON.stringify(arg ?? null)})`);
    const out = this.scrub(
      redactDeep(
        await this.act('evaluate', ref, {}, (s) => {
          if (!s.evaluateOn) throw new UndError('UNSUPPORTED', `engine "${s.engine}" cannot run page functions on elements`);
          return s.evaluateOn<T>(ref, fn, arg);
        }),
      ),
    );
    let text: string | undefined;
    try {
      text = typeof out === 'string' ? out : JSON.stringify(out)?.slice(0, 200_000);
    } catch {
      text = undefined;
    }
    this.noteRead(text);
    return out;
  }
  /**
   * @internal Server-authored read-only probe (MCP: what a click would do, a checkbox's state,
   * the DOM size while lazy content loads). Runs on the engine directly: it never goes
   * through `Policy.authorize`, so it is never "approved", writes no `confirmed` audit entry
   * and never pre-approves an origin for the agent's next action. Requests the page makes
   * while it runs are still checked by the network layer (evaluate window). Agent code uses
   * `evaluate` / `evaluateOn`, which are gated.
   */
  async probe<T = unknown>(program: { ref?: ElementTarget; fn: string; arg?: unknown }): Promise<T> {
    const { ref, fn, arg } = program;
    // Same engine placement and target resolution as a gated action, without the gate.
    await this.gateAction('evaluate', ref, {});
    const s = this.requireSession();
    const out =
      ref === undefined
        ? await s.evaluate<T>(`(${fn})(null, ${JSON.stringify(arg ?? null)})`)
        : await (() => {
            if (!s.evaluateOn) throw new UndError('UNSUPPORTED', `engine "${s.engine}" cannot run page functions on elements`);
            return s.evaluateOn<T>(ref, fn, arg);
          })();
    return this.scrub(redactDeep(out));
  }
  async click(target: ElementTarget, opts?: ActionOptions): Promise<void> {
    return this.act('click', target, {}, (s) => s.click(target, opts));
  }
  /** Move the pointer over an element with real input events (hover menus, tooltips, CSS :hover). Works inside iframes. */
  async hover(target: ElementTarget, opts?: ActionOptions): Promise<void> {
    return this.act('hover', target, {}, (s) => {
      if (!s.hover) throw new EngineCapabilityError(s.engine, 'hover', 'js');
      return s.hover(target, opts);
    });
  }
  /**
   * Attach files to a file input (`target`: the input, its label, or a container holding one;
   * iframes included). Uploads always go through the gate (the default gate asks for
   * confirmation). Does not submit the form. Returns the number of files attached.
   */
  async upload(target: ElementTarget, files: UploadFile[], opts?: ActionOptions): Promise<number> {
    return this.act('upload', target, {}, (s) => {
      if (!s.upload) throw new EngineCapabilityError(s.engine, 'upload', 'js');
      return s.upload(target, files, opts);
    });
  }
  /**
   * Fill a field. `value` may be a vault reference (`secret:name`): the real value is
   * substituted after the policy checked that this page's origin may receive that secret,
   * and it never appears in snapshots, results, errors or the audit log.
   */
  async fill(target: ElementTarget, value: string, opts?: ActionOptions): Promise<void> {
    const ref = parseSecretRef(value);
    if (ref) {
      return this.act('fill', target, { secretRef: ref, valueLength: this.policy.vault.get(ref)?.value.length }, (s) => {
        const v = this.secretValue(ref);
        this.policy.safety.secrets.add(v);
        return s.fill(target, v, opts).then(() => maskSecretFilled(s, target));
      }, { value });
    }
    return this.act('fill', target, { valueLength: value.length }, (s) => s.fill(target, value, opts), { value });
  }
  /** Type text key by key. Accepts `secret:name` like `fill`. */
  async type(target: ElementTarget, text: string, opts?: ActionOptions): Promise<void> {
    const ref = parseSecretRef(text);
    if (ref) {
      return this.act('type', target, { secretRef: ref, valueLength: this.policy.vault.get(ref)?.value.length }, (s) => {
        const v = this.secretValue(ref);
        this.policy.safety.secrets.add(v);
        return s.type(target, v, opts).then(() => maskSecretFilled(s, target));
      }, { value: text });
    }
    return this.act('type', target, { valueLength: text.length }, (s) => s.type(target, text, opts), { value: text });
  }
  async press(key: string, target?: ElementTarget, opts?: ActionOptions): Promise<void> {
    return this.act('press', target, { key }, (s) => s.press(key, target, opts));
  }
  async select(target: ElementTarget, values: string | string[], opts?: ActionOptions): Promise<string[]> {
    return this.act('select', target, {}, (s) => s.select(target, values, opts), { values: Array.isArray(values) ? values : [values] });
  }
  async scroll(opts: ScrollOptions = {}): Promise<void> {
    const { target: _target, ...scroll } = opts;
    return this.act('scroll', opts.target, {}, (s) => s.scroll(opts), { scroll });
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
    this.emit('close');
    this.events.removeAllListeners();
  }
}

/**
 * Scrub vault secrets from a snapshot and add the values that removed to its "N secret-looking
 * value(s) were redacted" warning (the renderer counts its own redactions and the fields the
 * page agent masked; vault values are only known here).
 */
function countVaultScrubs(raw: Snapshot, scrub: (s: Snapshot) => Snapshot): Snapshot {
  const masks = (t: string) => t.split(SECRET_MASK).length - 1;
  const before = masks(raw.text);
  const snap = scrub(raw);
  const added = masks(snap.text) - before;
  if (added <= 0) return snap;
  const w = snap.warnings.find((x) => x.kind === 'redacted');
  const n = (w ? parseInt(w.message, 10) || 0 : 0) + added;
  const message = `${n} secret-looking value(s) were redacted`;
  if (w) {
    snap.text = snap.text.replace(`# - [redacted] ${w.message}`, `# - [redacted] ${message}`);
    w.message = message;
  } else {
    snap.warnings.push({ kind: 'redacted', message });
    snap.text += `${snap.text.includes('\n# Warnings:\n') ? '' : '\n# Warnings:'}\n# - [redacted] ${message}`;
  }
  return snap;
}

/** A document's identity for the ref cache: its URL without the fragment. */
function docKey(url: string): string {
  const i = url.indexOf('#');
  return i < 0 ? url : url.slice(0, i);
}

/**
 * Errors from the engine layer (Playwright, CDP) become UndError subclasses with a code, the
 * original kept as `cause`: ActionError (`ACTION_FAILED` / `ACTION_TIMEOUT`) or, for
 * `evaluate`, EvaluationError (`EVALUATION_FAILED`). Errors that are already ours pass through.
 */
function wrapEngineError(kind: ActionKind, err: unknown): unknown {
  if (err instanceof UndError || !(err instanceof Error)) return err;
  const message = err.message;
  if (kind === 'evaluate') return new EvaluationError(`evaluate failed: ${message}`, { cause: err });
  const timeout = err.name === 'TimeoutError' || /Timeout \d+ms exceeded/.test(err.message);
  return new ActionError(kind, `${kind} failed: ${message}`, { cause: err, code: timeout ? 'ACTION_TIMEOUT' : 'ACTION_FAILED' });
}

/**
 * A vault secret typed into a field that is not a password field (the human approved
 * `secret-target`) would otherwise be readable in screenshots, PDFs and the live view's
 * screencast. Render it as discs (`-webkit-text-security`) and tag it for screenshot masks.
 * Engines without element evaluation (lite) have no pixels to protect.
 */
async function maskSecretFilled(s: Session, target: ElementTarget): Promise<void> {
  if (!s.evaluateOn) return;
  await s
    .evaluateOn(target, "(el) => { el.setAttribute('data-und-secret-filled', ''); el.style.setProperty('-webkit-text-security', 'disc', 'important'); }")
    .catch(() => undefined);
}
