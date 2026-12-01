/**
 * Owns the browser behind one MCP session: lazy launch, tabs (one UndPage each, popups
 * included), a per-tab history for back/forward, router-decision change tracking, the
 * optional persistent profile, the per-call context the gate and confirm broker read, and
 * recovery when the browser goes away.
 *
 * Heavy modules (the browser layer, Playwright, the policy, the live view) are imported on
 * first use, so `und mcp` answers `initialize` quickly.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { UndBrowser, UndPage } from '../browser.js';
import type { Cookie, DialogDecision, PageDialog, StorageState } from '../engines/types.js';
import type { ConfirmationSummary, GateAction } from '../policy/gate.js';
import { sensitiveActionGate } from '../policy/gate.js';
import type { Policy } from '../policy/policy.js';
import type { CallContext, Elicit, TabApprovals } from './confirm.js';
import { ConfirmBroker, mcpGate } from './confirm.js';
import type { LiveHub } from '../live/hub.js';
import type { LiveServer } from '../live/server.js';
import type { ResolvedOptions } from './options.js';
import type { RefInfo } from '../snapshot/types.js';

/** Something that happened in a tab outside the current tool's own result (dialogs, popups). */
export interface TabNote {
  /** Trusted line written by this server. */
  line: string;
  /** Page-derived detail (goes inside the untrusted envelope). */
  page?: string;
}

export interface Tab {
  id: number;
  page: UndPage;
  /** URLs visited in this tab (for back/forward). */
  history: string[];
  index: number;
  /** Engine last reported to the model (decision is re-reported when it changes). */
  reportedEngine?: string;
  approvals: TabApprovals;
  /** Title and refs from the latest snapshot this server took. */
  title?: string;
  refs: Record<string, RefInfo>;
  /** Tab that opened this one (popups). */
  openerId?: number;
  /** Events to report with the next tool result. */
  notes: TabNote[];
  /** A live view hand-off started by browser_handoff and not yet awaited. */
  handoff?: Promise<{ outcome: 'done' | 'cancelled' | 'timeout' }>;
}

export class ToolError extends Error {}

/** What MCP does with each JavaScript dialog: alerts and leave-page prompts are accepted and reported; confirm / prompt wait for the model. */
export function mcpDialogDecision(d: PageDialog): DialogDecision {
  return d.type === 'alert' || d.type === 'beforeunload' ? 'accept' : 'hold';
}

export class BrowserController {
  readonly options: ResolvedOptions;
  readonly broker: ConfirmBroker;
  private browser: UndBrowser | undefined;
  private launching: Promise<UndBrowser> | undefined;
  private readonly tabs: Tab[] = [];
  private current: Tab | undefined;
  private nextTabId = 1;
  private readonly contexts = new Map<string, CallContext>();
  private policy: Policy | undefined;
  private policyLoading: Promise<Policy> | undefined;
  private hub: LiveHub | undefined;
  private liveServer: LiveServer | undefined;
  /** Called once with the live view URL (contains its access token: for the human, never the model). */
  onLiveUrl: ((url: string) => void) | undefined;
  /** Set by the tool layer for the duration of a call. */
  elicit: Elicit | null = null;
  /** Set when the browser went away; reported (once) by the next tool result. */
  private crashNote: string | undefined;
  private lock: Promise<void> = Promise.resolve();

  constructor(options: ResolvedOptions) {
    this.options = options;
    this.broker = new ConfirmBroker(options.confirmTokenTtlMs);
    this.hub = options.liveShared?.hub;
    this.liveServer = options.liveShared?.server;
  }

  /** Live view hub (`--live`); created with the policy for a session-owned live view. */
  get liveHub(): LiveHub | undefined {
    return this.hub;
  }

  /** True when hand-offs (and, without elicitation, confirmations) go to the live view (`--live`). */
  get liveEnabled(): boolean {
    return this.options.live !== undefined || this.options.liveShared !== undefined;
  }

  /** Live view server, once it runs. */
  get live(): LiveServer | undefined {
    return this.liveServer;
  }

  private lastOpened = 0;

  /**
   * With `--live-open`: open the live view in the user's default browser (a hand-off or an
   * approval is waiting and nobody has it open). At most every 30 s.
   */
  openLiveView(): void {
    const url = this.liveServer?.url;
    if (!url || !this.options.live?.open || Date.now() - this.lastOpened < 30_000) return;
    this.lastOpened = Date.now();
    void import('node:child_process').then(({ spawn }) => {
      // The URL is ours (loopback origin + base64url token): nothing in it needs shell quoting.
      const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
      try {
        const p = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore', windowsHide: true });
        p.on('error', () => undefined);
        p.unref();
      } catch {
        /* no browser to open: the URL is in the log and the file */
      }
    });
  }

  /** Serialise tool calls: one browser, one action at a time. */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** The session's Policy (created on first use, with the live view's audit tail when --live). */
  private async ensurePolicy(): Promise<Policy> {
    if (this.policy) return this.policy;
    this.policyLoading ??= (async () => {
      const [{ Policy: PolicyClass }, { JsonlAuditLog }] = await Promise.all([import('../policy/policy.js'), import('../policy/audit.js')]);
      if (!this.hub && this.options.live) {
        const { LiveHub: Hub } = await import('../live/hub.js');
        this.hub = new Hub({ confirmTimeoutMs: this.options.elicitationTimeoutMs });
      }
      const options = this.options;
      const fileAudit = options.auditLog ? new JsonlAuditLog(options.auditLog) : undefined;
      // With a live view, the audit tail there shows the same (hash-chained) entries.
      const audit = this.hub ? this.hub.policyOptions({ audit: fileAudit }).audit : fileAudit;
      this.policy = new PolicyClass({
        allowPrivateNetwork: options.allowPrivateNetwork,
        hintStyle: options.hintStyle,
        allowedOrigins: options.allowedOrigins.length ? options.allowedOrigins : undefined,
        allowedWriteOrigins: options.allowedWriteOrigins.length ? options.allowedWriteOrigins : undefined,
        blockedHosts: options.blockedHosts.length ? options.blockedHosts : undefined,
        audit,
        scope: options.scope,
        sensitive: options.sensitive || undefined,
        sensitiveOrigins: options.sensitiveOrigins.length ? options.sensitiveOrigins : undefined,
        // One gate verdict per action: MCP categories first, the library default as fallback.
        gate: mcpGate({
          context: (id) => this.contexts.get(id),
          tabApprovals: (id) => this.tabs.find((t) => t.page.id === id)?.approvals,
          fallback: sensitiveActionGate(),
        }),
        // The Policy asks once per action/request with every reason combined; the broker
        // answers with one elicitation (or live view approval) or one single-use token bound to that exact action.
        confirm: (action: GateAction, reason: string, summary: ConfirmationSummary) => {
          const ctx = this.contexts.get(action.sessionId);
          if (!ctx) return Promise.resolve(false); // nothing the user asked for is running: refuse
          // Server-authored probes never get here: they run on the page directly
          // (UndPage.probe), so nothing is ever approved without the human.
          // Automatic approvals ('auto') never pre-approve what the action then sends: the
          // login form's own POST is let through by isLoginContinuationRequest, nothing else.
          if (this.isApprovedLoginContinuation(action, summary, ctx)) return Promise.resolve('auto' as const);
          if (this.isLoginContinuationRequest(action, summary, ctx)) return Promise.resolve('auto' as const);
          return this.broker.confirm(ctx, action, reason, this.elicit, summary);
        },
      });
      return this.policy;
    })();
    try {
      return await this.policyLoading;
    } catch (err) {
      this.policyLoading = undefined;
      throw err;
    }
  }

  async getBrowser(): Promise<UndBrowser> {
    if (this.browser) return this.browser;
    this.launching ??= this.launch().then(
      (b) => {
        this.browser = b;
        this.launching = undefined;
        return b;
      },
      (err: unknown) => {
        this.launching = undefined;
        throw err;
      },
    );
    return this.launching;
  }

  private async launch(): Promise<UndBrowser> {
    const policy = await this.ensurePolicy();
    const { createBrowser } = await import('../browser.js');
    const o = this.options;
    const b = await createBrowser({
      engine: o.engine,
      escalate: o.escalate,
      headless: !o.headed,
      policy,
      timeoutMs: o.timeoutMs,
      cdpEndpoint: o.cdpEndpoint,
      memory: o.memory,
      cacheDir: o.cacheDir,
    });
    if (this.hub) {
      try {
        if (!this.options.liveShared && !this.liveServer) {
          const { LiveServer: Server } = await import('../live/server.js');
          this.liveServer = new Server(this.hub, { port: this.options.live?.port ?? 0 });
          await this.liveServer.start();
          this.onLiveUrl?.(this.liveServer.url);
        }
        this.hub.attach(b);
      } catch (err) {
        await b.close().catch(() => undefined);
        throw err;
      }
    }
    return b;
  }

  get isLaunched(): boolean {
    return this.browser !== undefined;
  }

  listTabs(): readonly Tab[] {
    return this.tabs;
  }

  get currentTab(): Tab | undefined {
    return this.current;
  }

  /** Current tab, creating the first one on demand. */
  async tab(): Promise<Tab> {
    return this.current ?? this.newTab();
  }

  /** Current tab that has navigated somewhere. */
  activeTab(): Tab {
    const t = this.current;
    if (!t || !t.page.url()) throw new ToolError('No page is open. Call browser_navigate with a URL first.');
    return t;
  }

  async newTab(seed?: StorageState): Promise<Tab> {
    const browser = await this.getBrowser();
    const storageState = seed ?? this.loadProfile();
    // All tabs of one MCP session share one browser context per engine (cookies, localStorage).
    const page = await browser.newPage({ contextGroup: 'mcp-tabs', ...(storageState ? { storageState } : {}) });
    const tab = this.addTab(page);
    this.current = tab;
    return tab;
  }

  private addTab(page: UndPage, opener?: Tab): Tab {
    const tab: Tab = { id: this.nextTabId++, page, history: [], index: -1, approvals: { secretOrigins: new Set() }, refs: {}, notes: [], openerId: opener?.id };
    page.dialogPolicy = mcpDialogDecision;
    page.events.on('dialog', (e) => {
      if (e.decision === 'hold') return; // reported by the tool that sees it open
      const what = e.type === 'alert' ? 'an alert' : e.type === 'beforeunload' ? 'a "leave this page?" prompt' : `a ${e.type}`;
      tab.notes.push({ line: `The page showed ${what}; it was ${e.decision === 'accept' ? 'accepted' : 'dismissed'} automatically.`, page: `${e.type} ${JSON.stringify(e.message)}` });
    });
    // Popups (target=_blank, window.open) become tabs of their own; the opener reports them.
    page.events.on('popup', (p) => {
      const t = this.addTab(p, tab);
      this.noteUrl(t);
      tab.notes.push({
        line: `The page opened a new tab: tab ${t.id} (popup; the current tab is still ${this.current?.id ?? tab.id}). Switch with browser_tabs {"action":"select","id":${t.id}}.`,
        page: `opened tab ${t.id}: ${p.url() || 'about:blank'}`,
      });
    });
    this.tabs.push(tab);
    return tab;
  }

  selectTab(id: number): Tab {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) throw new ToolError(`No tab with id ${id}. Use browser_tabs with action "list".`);
    this.current = t;
    return t;
  }

  /** Remove a tab this call just opened and could not load (its id is reused, so a confirmed retry matches). */
  async discardNewTab(tab: Tab, previous: Tab | undefined): Promise<void> {
    await this.closeTab(tab.id).catch(() => undefined);
    if (tab.id === this.nextTabId - 1) this.nextTabId--;
    if (previous && this.tabs.includes(previous)) this.current = previous;
  }

  async closeTab(id: number): Promise<void> {
    const i = this.tabs.findIndex((x) => x.id === id);
    if (i < 0) throw new ToolError(`No tab with id ${id}. Use browser_tabs with action "list".`);
    const [t] = this.tabs.splice(i, 1);
    if (t!.page.alive()) await this.saveProfile(t!).catch(() => undefined);
    await t!.page.close();
    if (this.current === t) this.current = this.tabs[Math.min(i, this.tabs.length - 1)];
  }

  /** Record the page's current URL in the tab history (after navigations and actions). */
  noteUrl(tab: Tab, opts: { replace?: boolean } = {}): void {
    const url = tab.page.url();
    if (!url) return;
    if (opts.replace && tab.index >= 0) {
      tab.history[tab.index] = url;
      return;
    }
    if (tab.history[tab.index] === url) return;
    tab.history = tab.history.slice(0, tab.index + 1);
    tab.history.push(url);
    if (tab.history.length > 50) tab.history.shift();
    tab.index = tab.history.length - 1;
  }

  /** Notes collected for the tab since the last result (dialogs handled automatically, popups). */
  takeNotes(tab: Tab): TabNote[] {
    return tab.notes.splice(0);
  }

  // ---------------------------------------------------------------- browser gone

  /** Tabs whose engine page is gone (browser crashed or closed, page closed itself, renderer crash). */
  deadTabs(): Tab[] {
    return this.tabs.filter((t) => t.page.engine !== undefined && !t.page.alive());
  }

  /**
   * Drop tabs whose page is gone so the next call starts clean (the engine relaunches a
   * crashed browser by itself). Returns the note for the model, or undefined if all is well.
   */
  async recover(): Promise<string | undefined> {
    const dead = this.deadTabs();
    if (!dead.length) return undefined;
    for (const t of dead) await this.closeTab(t.id).catch(() => undefined);
    if (!this.tabs.length) {
      return 'The browser closed or crashed, and its tabs are gone. It starts again on the next call: open the page again with browser_navigate.';
    }
    return `Tab${dead.length > 1 ? 's' : ''} ${dead.map((t) => t.id).join(', ')} closed (the page closed itself, or the browser crashed). Current tab: ${this.current?.id ?? '-'}.`;
  }

  // ---------------------------------------------------------------- call context

  /**
   * The human approved typing a secret on this origin; submitting that same form back to the
   * same origin is the continuation they approved, so the Rule of Two (whose only sensitive
   * reason is that very secret entry) does not ask a second time. Anything else (another
   * origin, declared sensitive origins, taint, scope) still asks.
   */
  private isApprovedLoginContinuation(action: GateAction, summary: ConfirmationSummary, ctx: CallContext): boolean {
    if (summary.rules.length !== 1 || summary.rules[0] !== 'rule-of-two') return false;
    if (action.kind !== 'click' && action.kind !== 'press') return false;
    const t = action.target;
    if (!t?.submits || !t.form || !(t.form.hasPassword || t.form.hasOtp)) return false;
    let page: string;
    let dest: string;
    try {
      page = new URL(action.pageUrl).origin;
      dest = new URL(t.form.action).origin;
    } catch {
      return false;
    }
    if (page !== dest) return false;
    const tab = this.tabs.find((x) => x.page.id === action.sessionId);
    if (!tab?.approvals.secretOrigins.has(page) && !ctx.secretOrigins.has(page)) return false;
    const reasons = this.policy!.status().ruleOfTwo.sensitiveReasons;
    if (reasons.length !== 1 || reasons[0] !== 'secret entered in this session') return false;
    ctx.loginSubmit = { url: t.form.action, method: (t.form.method || 'get').toUpperCase() };
    return true;
  }

  /** The submission request of a login form whose submit was just let through as a continuation (same call, same URL, Rule of Two only). */
  private isLoginContinuationRequest(action: GateAction, summary: ConfirmationSummary, ctx: CallContext): boolean {
    const sub = ctx.loginSubmit;
    if (!sub || action.kind !== 'request' || !action.url) return false;
    if (summary.rules.length !== 1 || summary.rules[0] !== 'rule-of-two') return false;
    const strip = (u: string) => {
      try {
        const x = new URL(u);
        x.hash = '';
        return x.href;
      } catch {
        return '';
      }
    };
    if ((action.method ?? '').toUpperCase() !== sub.method || strip(action.url) !== strip(sub.url) || !strip(sub.url)) return false;
    ctx.loginSubmit = undefined; // one request
    return true;
  }

  /** Safety status of this server's policy (Rule of Two, scope, taint, decisions). */
  safetyStatus() {
    return this.policy?.status();
  }

  beginCall(tab: Tab, ctx: Omit<CallContext, 'approved' | 'secretOrigins' | 'tabId'>): CallContext {
    // A retried call with a confirm_token must reach the broker again even if the network
    // layer just refused the same request while the token was being issued.
    if (ctx.token) this.policy?.resetRejections();
    const full: CallContext = { ...ctx, tabId: tab.id, approved: new Set(), secretOrigins: new Set() };
    this.contexts.set(tab.page.id, full);
    return full;
  }

  endCall(tab: Tab, ctx: CallContext): void {
    for (const o of ctx.secretOrigins) tab.approvals.secretOrigins.add(o);
    if (this.contexts.get(tab.page.id) === ctx) this.contexts.delete(tab.page.id);
  }


  /**
   * Make sure the tab is on an engine that can act: JavaScript, and not a read-tier engine
   * (Obscura / Lightpanda) in auto mode. Moves the page (re-loading the URL, carrying cookies
   * and refs) when needed; errors clearly when no such engine exists.
   */
  async ensureJs(tab: Tab, why: string): Promise<void> {
    const current = tab.page.engine;
    if (!current) throw new ToolError('No page is open. Call browser_navigate with a URL first.');
    const browser = await this.getBrowser();
    await tab.page.prepareToAct(why);
    if (tab.page.can('js')) return;
    const router = browser.router;
    const js = browser.engineInfo().filter((e) => e.available && e.capabilities.js);
    if (router.forced) throw new ToolError(`${why} needs a JavaScript engine, but the engine is forced to "${router.forced}" (--engine). Restart without --engine, or switch this tab with browser_engine {"engine":"${js[0]?.name ?? 'chromium'}"}.`);
    if (!router.escalate && js.length) throw new ToolError(`${why} needs a JavaScript engine, but the page is on "${current}" and automatic engine switching is off (--no-escalate). Switch this tab with browser_engine {"engine":"${js[0]!.name}"} and try again.`);
    throw new ToolError(`${why} needs a JavaScript engine, but the page is on "${current}" and no JavaScript engine is available. Install Chromium with: npx playwright-core install chromium`);
  }

  // ---------------------------------------------------------------- profile

  private get profileFile(): string | undefined {
    return this.options.profileDir ? path.join(this.options.profileDir, 'storage-state.json') : undefined;
  }

  loadProfile(): StorageState | undefined {
    const f = this.profileFile;
    if (!f || !fs.existsSync(f)) return undefined;
    try {
      const s = JSON.parse(fs.readFileSync(f, 'utf8')) as StorageState;
      if (!Array.isArray(s.cookies)) return undefined;
      return { cookies: s.cookies, origins: Array.isArray(s.origins) ? s.origins : [] };
    } catch {
      return undefined;
    }
  }

  /**
   * Merge this tab's storage state (cookies and localStorage) into the profile file
   * (persistent profiles only). The file holds login state: it is written owner-only (0600,
   * directory 0700; on Windows it inherits the directory's ACL, see docs/mcp.md).
   */
  async saveProfile(tab: Tab): Promise<void> {
    const f = this.profileFile;
    if (!f || !tab.page.engine || !tab.page.alive()) return;
    const state = await tab.page.storageState();
    const prev = this.loadProfile();
    const key = (c: Cookie) => `${c.name}\u0000${c.domain}\u0000${c.path}`;
    const merged = new Map<string, Cookie>();
    for (const c of prev?.cookies ?? []) merged.set(key(c), c);
    for (const c of state.cookies) merged.set(key(c), c);
    const now = Date.now() / 1000;
    const cookies = [...merged.values()].filter((c) => c.expires === -1 || c.expires > now);
    const origins = new Map<string, StorageState['origins'][number]>();
    for (const o of prev?.origins ?? []) origins.set(o.origin, o);
    for (const o of state.origins) origins.set(o.origin, o);
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ cookies, origins: [...origins.values()] }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, f);
    try {
      fs.chmodSync(f, 0o600);
    } catch {
      /* not supported on this file system */
    }
  }

  async closeBrowser(opts: { save?: boolean } = {}): Promise<void> {
    if (opts.save !== false) for (const t of this.tabs) await this.saveProfile(t).catch(() => undefined);
    this.tabs.length = 0;
    this.current = undefined;
    const b = this.browser ?? (this.launching ? await this.launching.catch(() => undefined) : undefined);
    this.browser = undefined;
    if (b && this.hub) this.hub.detach(b);
    if (b) await b.close().catch(() => undefined);
    // A shared live view belongs to its owner (the command); a session's own one closes here.
    if (this.liveServer && !this.options.liveShared) {
      await this.liveServer.close().catch(() => undefined);
      this.liveServer = undefined;
    }
  }
}
