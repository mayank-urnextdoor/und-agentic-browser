/**
 * Owns the browser behind one MCP session: lazy launch, tabs (one UndPage each), a
 * per-tab history for back/forward, router-decision change tracking, the optional
 * persistent profile, and the per-call context the gate and confirm broker read.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createBrowser } from '../browser.js';
import type { UndBrowser, UndPage } from '../browser.js';
import type { Cookie, StorageState } from '../engines/types.js';
import { JsonlAuditLog } from '../policy/audit.js';
import type { ConfirmationSummary, GateAction } from '../policy/gate.js';
import { sensitiveActionGate } from '../policy/gate.js';
import { Policy } from '../policy/policy.js';
import type { CallContext, Elicit, TabApprovals } from './confirm.js';
import { ConfirmBroker, mcpGate } from './confirm.js';
import { LiveHub } from '../live/hub.js';
import { LiveServer } from '../live/server.js';
import type { ResolvedOptions } from './options.js';
import type { RefInfo } from '../snapshot/types.js';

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
}

export class ToolError extends Error {}

export class BrowserController {
  readonly options: ResolvedOptions;
  readonly broker: ConfirmBroker;
  private browser: UndBrowser | undefined;
  private launching: Promise<UndBrowser> | undefined;
  private readonly tabs: Tab[] = [];
  private current: Tab | undefined;
  private nextTabId = 1;
  private readonly contexts = new Map<string, CallContext>();
  private readonly policy: Policy;
  /** Live view (`--live`): watch the pages, audit tail, human hand-off. Confirmations stay in MCP. */
  readonly liveHub: LiveHub | undefined;
  private liveServer: LiveServer | undefined;
  /** Called once with the live view URL (contains its access token: for the human, never the model). */
  onLiveUrl: ((url: string) => void) | undefined;
  /** Set by the tool layer for the duration of a call. */
  elicit: Elicit | null = null;
  private lock: Promise<void> = Promise.resolve();

  constructor(options: ResolvedOptions) {
    this.options = options;
    this.broker = new ConfirmBroker(options.confirmTokenTtlMs);
    this.liveHub = options.liveShared?.hub ?? (options.live ? new LiveHub({}) : undefined);
    this.liveServer = options.liveShared?.server;
    const fileAudit = options.auditLog ? new JsonlAuditLog(options.auditLog) : undefined;
    // With a live view, the audit tail there shows the same (hash-chained) entries.
    const audit = this.liveHub ? this.liveHub.policyOptions({ audit: fileAudit }).audit : fileAudit;
    this.policy = new Policy({
      allowPrivateNetwork: options.allowPrivateNetwork,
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
      // answers with one elicitation or one single-use token bound to that exact action.
      confirm: (action: GateAction, reason: string, summary: ConfirmationSummary) => {
        const ctx = this.contexts.get(action.sessionId);
        if (!ctx) return Promise.resolve(false); // nothing the user asked for is running: refuse
        // Server-authored read-only probes (internal) are not agent actions.
        if (ctx.internal && action.kind === 'evaluate') return Promise.resolve(true);
        if (this.isApprovedLoginContinuation(action, summary, ctx)) return Promise.resolve(true);
        return this.broker.confirm(ctx, action, reason, this.elicit, summary);
      },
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

  async getBrowser(): Promise<UndBrowser> {
    if (this.browser) return this.browser;
    if (!this.launching) {
      const o = this.options;
      this.launching = createBrowser({
        engine: o.engine,
        escalate: o.escalate,
        headless: !o.headed,
        policy: this.policy,
        timeoutMs: o.timeoutMs,
        cdpEndpoint: o.cdpEndpoint,
        memory: o.memory,
        cacheDir: o.cacheDir,
      }).then(
        async (b) => {
          if (this.liveHub) {
            try {
              if (!this.options.liveShared) {
                this.liveServer ??= new LiveServer(this.liveHub, { port: this.options.live?.port ?? 0 });
                await this.liveServer.start();
                this.onLiveUrl?.(this.liveServer.url);
              }
              this.liveHub.attach(b);
            } catch (err) {
              await b.close().catch(() => undefined);
              throw err;
            }
          }
          this.browser = b;
          this.launching = undefined;
          return b;
        },
        (err: unknown) => {
          this.launching = undefined;
          throw err;
        },
      );
    }
    return this.launching;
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
    const tab: Tab = { id: this.nextTabId++, page, history: [], index: -1, approvals: { secretOrigins: new Set() }, refs: {} };
    this.tabs.push(tab);
    this.current = tab;
    return tab;
  }

  selectTab(id: number): Tab {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) throw new ToolError(`No tab with id ${id}. Use browser_tabs with action "list".`);
    this.current = t;
    return t;
  }

  async closeTab(id: number): Promise<void> {
    const i = this.tabs.findIndex((x) => x.id === id);
    if (i < 0) throw new ToolError(`No tab with id ${id}. Use browser_tabs with action "list".`);
    const [t] = this.tabs.splice(i, 1);
    await this.saveProfile(t!).catch(() => undefined);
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
    const reasons = this.policy.status().ruleOfTwo.sensitiveReasons;
    return reasons.length === 1 && reasons[0] === 'secret entered in this session';
  }

  /** Safety status of this server's policy (Rule of Two, scope, taint, decisions). */
  safetyStatus() {
    return this.policy.status();
  }

  beginCall(tab: Tab, ctx: Omit<CallContext, 'approved' | 'secretOrigins' | 'tabId'>): CallContext {
    // A retried call with a confirm_token must reach the broker again even if the network
    // layer just refused the same request while the token was being issued.
    if (ctx.token) this.policy.resetRejections();
    const full: CallContext = { ...ctx, tabId: tab.id, approved: new Set(), secretOrigins: new Set() };
    this.contexts.set(tab.page.id, full);
    return full;
  }

  endCall(tab: Tab, ctx: CallContext): void {
    for (const o of ctx.secretOrigins) tab.approvals.secretOrigins.add(o);
    if (this.contexts.get(tab.page.id) === ctx) this.contexts.delete(tab.page.id);
  }

  /** Run `fn` with the gate bypassed (internal probes). */
  async internal<T>(tab: Tab, fn: () => Promise<T>): Promise<T> {
    const ctx = this.contexts.get(tab.page.id);
    const prev = ctx?.internal;
    if (ctx) ctx.internal = true;
    else this.contexts.set(tab.page.id, { tool: 'internal', tabId: tab.id, callFp: '', internal: true, approved: new Set(), secretOrigins: new Set() });
    try {
      return await fn();
    } finally {
      if (ctx) ctx.internal = prev;
      else this.contexts.delete(tab.page.id);
    }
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
    const forced = browser.router.forced ? ` The engine is forced to "${browser.router.forced}" (--engine); restart without it or use browser_engine to switch.` : '';
    throw new ToolError(`${why} needs a JavaScript engine, but the page is on "${current}" and no JS engine is available.${forced} Install Chromium with: npx playwright-core install chromium`);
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
    if (!f || !tab.page.engine) return;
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

  async closeBrowser(): Promise<void> {
    for (const t of this.tabs) await this.saveProfile(t).catch(() => undefined);
    this.tabs.length = 0;
    this.current = undefined;
    const b = this.browser ?? (this.launching ? await this.launching.catch(() => undefined) : undefined);
    this.browser = undefined;
    if (b && this.options.liveShared) this.liveHub?.detach(b);
    if (b) await b.close();
    // A shared live view belongs to its owner (the HTTP server); a session's own one closes here.
    if (this.liveServer && !this.options.liveShared) {
      await this.liveServer.close().catch(() => undefined);
      this.liveServer = undefined;
    }
  }

  /** True when hand-offs go to the live view (`--live`). */
  get liveEnabled(): boolean {
    return this.liveHub !== undefined;
  }
}
