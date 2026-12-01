/**
 * Playwright-backed engines.
 *
 * - `chromium`: launches a local Chromium through playwright-core (full compatibility).
 * - `cdp` (see cdp.ts): connects to any CDP endpoint with `chromium.connectOverCDP`
 *   and reuses the same session implementation.
 *
 * Policy enforcement happens at three layers, so neither the model nor page JavaScript can
 * route around it:
 *
 * 1. **Sockets** (launched Chromium): the context uses a local DNS-pinning proxy
 *    (`net/pinning-proxy.ts`). Every connection, including sub-resource redirect hops,
 *    WebSockets and Playwright's own `route.fetch`, is resolved once, checked, and connected
 *    to the checked address. DNS rebinding cannot swap the address after the check.
 * 2. **Requests**: every request is intercepted. URLs are checked (scheme, blocklist, SSRF,
 *    task read scope), then `Policy.authorizeRequest` applies the write scope, cross-origin
 *    form POSTs, the Rule of Two and taint. Document requests are fetched hop by hop so each
 *    redirect target is checked before it is requested.
 * 3. **Actions**: the snapshot agent runs in a CDP isolated world (its own JS globals, so
 *    page monkeypatching of prototypes / getComputedStyle / the ref table has no effect).
 *    Actions mark the exact element from that world and act on it through Playwright
 *    locators, which resolve in Playwright's utility world.
 *
 * Also: page clipboard writes are blocked by default (AI-ClickFix traps), downloads are off
 * unless `policy.downloads.dir` is set (then each one needs confirmation), and secret fields
 * are masked in screenshots and hidden in PDFs.
 *
 * Identity: requests carry Web Bot Auth signature headers when a signer is attached to the
 * policy (`identity/registry.ts`), and the User-Agent always ends with our honest token.
 *
 * Managed CDP engines (obscura, lightpanda; see managed.ts) reuse this session through
 * `PlaywrightQuirks`: they are not Chromium, so the pinning proxy is not used for them (their
 * own private-network block plus our pre/post URL checks cover SSRF), documents may use the
 * `continue` mode, and the isolated world falls back to the main world if the engine does
 * not implement `Page.createIsolatedWorld`.
 */
import { effectiveTimeout } from '../config.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, CDPSession, Dialog, Download, Frame, JSHandle, Locator, Page, Request, Response, Route } from 'playwright-core';
import { chromium } from 'playwright-core';
import { EngineCapabilityError, EngineUnavailableError, NavigationError, PolicyViolationError, StaleRefError, UndError } from '../errors.js';
import { signatureHeaders } from '../identity/registry.js';
import { honestUserAgent as withUndToken } from '../identity/user-agent.js';
import { scrubbedBrowserEnv } from '../net/browser-env.js';
import { PinningProxy } from '../net/pinning-proxy.js';
import type { Policy } from '../policy/policy.js';
import { redactDeep, redactHtml } from '../policy/redact.js';
import type { AgentCommand } from '../snapshot/page-agent.js';
import { agentElementFunction, agentExpression, PAGE_AGENT_SOURCE } from '../snapshot/page-agent.js';
import type { RawNode, RawSnapshot, RefInfo } from '../snapshot/types.js';
import { BaseSession } from './base-session.js';
import { killPid } from './process.js';
import type {
  ActionOptions,
  Cookie,
  DialogDecision,
  DialogHandler,
  DialogType,
  ElementTarget,
  Engine,
  EngineCapabilities,
  EngineConfig,
  EngineFactory,
  EngineGap,
  EngineLaunchOptions,
  GotoOptions,
  GotoResult,
  PageDialog,
  PdfOptions,
  PopupHandle,
  ScreenshotOptions,
  ScrollOptions,
  Session,
  SessionOptions,
  StorageState,
  UploadFile,
} from './types.js';

export const CHROMIUM_CAPABILITIES: EngineCapabilities = { js: true, layout: true, screenshot: true, pdf: true, cdp: true };

/** Isolated world name for the snapshot agent. */
const WORLD_NAME = 'und-agent';

/** Fields that are always masked in screenshots / hidden in PDFs (plus anything the agent flags as secret). */
const SECRET_CSS = 'input[type="password" i], input[autocomplete*="one-time-code" i], input[autocomplete*="cc-" i], input[autocomplete*="password" i], [data-und-secret-filled]';

/** Rules whose blocked requests are reported back to the action that caused them. */
const SURFACED_RULES = new Set(['read-scope', 'write-scope', 'cross-origin-post', 'rule-of-two', 'taint', 'confirmation-rejected', 'scheme-denied', 'ssrf', 'blocked-host', 'origin-not-allowed']);

/**
 * Runs in every frame before page scripts: page-initiated clipboard writes are refused
 * (a page that shows one command and copies another is a known agent attack).
 */
const CLIPBOARD_GUARD = `(() => {
  const deny = () => Promise.reject(new DOMException('clipboard write blocked by und-agentic-browser policy', 'NotAllowedError'));
  try {
    const c = navigator.clipboard;
    if (c) {
      for (const k of ['writeText', 'write']) Object.defineProperty(c, k, { value: deny, writable: false, configurable: false });
    }
  } catch {}
  try {
    const orig = Document.prototype.execCommand;
    Object.defineProperty(Document.prototype, 'execCommand', {
      value: function (cmd, ...rest) { if (/^(copy|cut)$/i.test(String(cmd))) return false; return orig.call(this, cmd, ...rest); },
      writable: false, configurable: false,
    });
  } catch {}
  try {
    document.addEventListener('copy', (e) => { e.stopImmediatePropagation(); e.preventDefault(); }, true);
    document.addEventListener('cut', (e) => { e.stopImmediatePropagation(); e.preventDefault(); }, true);
  } catch {}
})();`;

/** Playwright `route.abort` code for a `net::ERR_*` code the pinning proxy recorded ('failed' if none). */
export function abortCode(net: string | undefined): string {
  switch (net) {
    case 'ERR_NAME_NOT_RESOLVED':
      return 'namenotresolved';
    case 'ERR_CONNECTION_REFUSED':
      return 'connectionrefused';
    case 'ERR_CONNECTION_RESET':
      return 'connectionreset';
    case 'ERR_ADDRESS_UNREACHABLE':
      return 'addressunreachable';
    case 'ERR_CONNECTION_TIMED_OUT':
      return 'timedout';
    case 'ERR_CONNECTION_FAILED':
      return 'connectionfailed';
    default:
      return 'failed';
  }
}

/** CDP `Fetch.requestPaused` params (the fields the stray-pause handler reads). */
interface StrayPause {
  requestId: string;
  request: { url: string; method: string; headers: Record<string, string>; postData?: string };
  frameId: string;
  resourceType: string;
  responseStatusCode?: number | null;
  responseErrorReason?: string | null;
}

interface Blocked {
  url: string;
  rule: string;
  reason: string;
  /** Document request or state-changing method: reported back to the action that caused it. */
  surface: boolean;
}

interface World {
  session: CDPSession;
  contextId: number;
}

/**
 * Engine-specific deviations from Chromium behaviour (CDP engines such as Obscura).
 * All optional; the defaults are Chromium's behaviour.
 */
export interface PlaywrightQuirks {
  /**
   * How intercepted documents are policy-checked.
   * - 'fetch' (default): fetched hop by hop with `route.fetch({ maxRedirects: 0 })`.
   * - 'continue': the URL is checked and the request continued; the final URL is checked
   *   again after load. For engines where `route.fetch` cannot work (Obscura blocks other
   *   CDP commands while a navigation is paused) and redirect hops are not re-intercepted.
   *   Such engines must enforce SSRF on redirect hops themselves (see obscura.ts).
   */
  navigation?: 'fetch' | 'continue';
  /** Close the whole browser connection when the session closes (one connection per session). */
  onClose?: () => Promise<void>;
  /**
   * Check the IP address each response actually came from (CDP remoteIPAddress) against the
   * policy. For browsers whose DNS we cannot pin (a remote `cdp` endpoint): detects DNS
   * rebinding after the fact, blanks a page served from a refused address and reports it.
   */
  verifyServedAddress?: boolean;
  /** Declared engine gaps the session enforces itself (`file-upload` refuses uploads up front). */
  gaps?: readonly EngineGap[];
  /** Turn a raw engine failure during `operation` into a clear error (undefined = keep it). */
  explain?: (err: Error, operation: string) => Error | undefined;
}

/** Finds the file input for an upload target: the input, its label's control, or the only one inside. */
const FILE_INPUT_SRC = `(el) => {
  const isFile = (x) => !!x && x.tagName === 'INPUT' && (x.getAttribute('type') || '').toLowerCase() === 'file';
  let input = isFile(el) ? el : null;
  if (!input && el.tagName === 'LABEL' && isFile(el.control)) input = el.control;
  if (!input && el.querySelectorAll) { const c = el.querySelectorAll('input[type=file i]'); if (c.length === 1) input = c[0]; }
  if (!input && el.closest) { const lbl = el.closest('label'); if (lbl && isFile(lbl.control)) input = lbl.control; }
  if (!input) return 'not-file-input';
  if (input.disabled) return 'disabled';
  return input;
}`;

/**
 * One browser context and everything bound to it: the DNS-pinning proxy, the route handler
 * (dispatching each request to the session that owns its page), downloads and the clipboard
 * guard. Shared by the sessions of one context group (tabs), otherwise owned by one session.
 */
export interface SharedContext {
  context: BrowserContext;
  proxy: PinningProxy | undefined;
  policy: Policy;
  guarded: boolean;
  sessions: Set<PlaywrightSession>;
  group?: { key: string; registry: Map<string, Promise<SharedContext>> };
  dispose(): Promise<void>;
}

async function openContext(browser: Browser, ua: string, opts: SessionOptions, pinDns: boolean | undefined): Promise<SharedContext> {
  const policy = opts.policy;
  const sessions = new Set<PlaywrightSession>();
  /** The session a request or download belongs to: its page's owner, else (popups) the first. */
  const owner = (p: Page | undefined): PlaywrightSession | undefined => {
    for (const s of sessions) if (p && s.ownsPage(p)) return s;
    return sessions.values().next().value;
  };
  let proxy: PinningProxy | undefined;
  let proxyUrl: string | undefined;
  if (pinDns ?? true) {
    // Connections carry no page: a refused one is reported to every session of the context.
    proxy = new PinningProxy(policy, { onBlock: (b) => sessions.forEach((s) => s.noteBlocked(`${b.host}:${b.port}`, b.rule, b.reason, true)) });
    proxyUrl = await proxy.start();
  }
  const downloadsDir = policy.options.downloads?.dir;
  let context: BrowserContext;
  try {
    context = await browser.newContext({
      userAgent: opts.userAgent ? withUndToken(opts.userAgent) : ua,
      viewport: opts.viewport ?? { width: 1280, height: 800 },
      locale: opts.locale,
      storageState: opts.storageState,
      serviceWorkers: 'block',
      acceptDownloads: !!downloadsDir,
      proxy: proxyUrl ? { server: proxyUrl, bypass: '<-loopback>' } : undefined,
    });
  } catch (err) {
    await proxy?.close();
    throw err;
  }
  let guarded = policy.options.clipboard === 'allow';
  if (!guarded) {
    try {
      await context.addInitScript(CLIPBOARD_GUARD);
      guarded = true;
    } catch (err) {
      // Only managed non-Chromium engines may lack init scripts; never ignore it for Chromium.
      if (pinDns !== false) {
        await context.close().catch(() => undefined);
        await proxy?.close();
        throw err;
      }
    }
  }
  if (downloadsDir) {
    const attached = new WeakSet<Page>();
    const attach = (p: Page) => {
      if (attached.has(p)) return;
      attached.add(p);
      p.on('download', (d) => void owner(p)?.onDownload(d, downloadsDir));
    };
    context.on('page', attach);
  }
  await context.route('**/*', async (route: Route) => {
    let p: Page | undefined;
    try {
      p = route.request().frame().page();
    } catch {
      p = undefined;
    }
    const s = owner(p);
    if (s) return s.handleRoute(route);
    await route.abort('blockedbyclient').catch(() => undefined);
  });
  let disposing: Promise<void> | undefined;
  const shared: SharedContext = {
    context,
    proxy,
    policy,
    guarded,
    sessions,
    dispose() {
      disposing ??= (async () => {
        if (shared.group) shared.group.registry.delete(shared.group.key);
        // A crashed/disconnected browser never answers: do not wait on it.
        if (context.browser()?.isConnected() !== false) {
          // Route handlers still waiting on the network must not hold the close.
          await bounded(context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined), 1000, undefined);
          await bounded(context.close().catch(() => undefined), CONTEXT_CLOSE_MS, undefined);
        }
        await proxy?.close().catch(() => undefined);
      })();
      return disposing;
    },
  };
  return shared;
}

export interface PlaywrightSessionExtras extends PlaywrightQuirks {
  /**
   * Context groups of the engine (SessionOptions.contextGroup): sessions of one group share
   * a context. Without it every session gets its own context.
   */
  groups?: Map<string, Promise<SharedContext>>;
  /**
   * Route all traffic through the DNS-pinning proxy. Default true; pass false for browsers
   * we did not launch (remote CDP endpoints, managed non-Chromium engines).
   */
  pinDns?: boolean;
}

/** After a click / key press / select, how long a navigation may take to start (submit handlers, scripts). */
const NAV_GRACE_MS = 250;
/** Upper bound for waiting on a navigation an action started (commit + DOMContentLoaded). */
const NAV_SETTLE_MAX_MS = 15_000;
/** How long an action waits for a window it opened to show up as a popup. */
const POPUP_WAIT_MS = 5000;

/** How long a context may take to close before we stop waiting for it. */
const CONTEXT_CLOSE_MS = 2500;
/** How long a launched browser may take to exit gracefully before its process tree is killed. */
const BROWSER_CLOSE_MS = 3000;

/** Wait for `p` at most `ms`; resolves `onTimeout` (and leaves `p` running) when it takes longer. */
export function bounded<T>(p: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(onTimeout), ms);
      timer.unref();
    }),
  ]);
}

function nonce(): string {
  return crypto.randomBytes(9).toString('hex');
}

/**
 * A function object whose source is `src`. Playwright serialises page functions with
 * `String(fn)` and runs them via CDP `callFunctionOn` (not page `eval`, so page CSP does not
 * apply); a string argument would be treated as an expression and not be called.
 */
function functionFromSource(src: string): (el: unknown, arg: unknown) => unknown {
  const f = (): unknown => undefined;
  Object.defineProperty(f, 'toString', { value: () => src });
  return f;
}

export class PlaywrightSession extends BaseSession {
  readonly engine: string;
  readonly capabilities: EngineCapabilities;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private readonly proxy: PinningProxy | undefined;
  private cdp: CDPSession | undefined;
  private pageErrors = 0;
  private blocked: Blocked[] = [];
  private hops: string[] = [];
  /** Isolated worlds by CDP frame id. */
  private worlds = new Map<string, World>();
  /** CDP sessions for out-of-process iframes, by frame id. */
  private readonly oopif = new Map<string, CDPSession>();
  private mainFrameId: string | undefined;
  private readonly prefixFrame = new Map<string, string>();
  private readonly framePrefixById = new Map<string, string>();
  /** Legacy (main-world) frame bookkeeping, used only if CDP is unavailable. */
  private frameIds = new WeakMap<Frame, string>();
  private framesByPrefix = new Map<string, Frame>();
  private frameCounter = 0;
  /** Random window slot for the ref table when the agent must run in the main world. */
  private readonly agentKey = `__und_${nonce()}`;
  private activeAction: 'action' | 'evaluate' | undefined;
  private windowUntil = 0;
  private readonly quirks: PlaywrightQuirks;
  /** Whether the page clipboard guard is active (false only if a managed engine refused init scripts). */
  clipboardGuarded = false;
  private dialogHandler: DialogHandler | undefined;
  private heldDialog: { dialog: Dialog; info: PageDialog } | undefined;
  private popupHandler: ((popup: PopupHandle) => void) | undefined;
  /** The action a held dialog interrupted (it continues once the dialog is answered). */
  private interrupted: Promise<unknown> | undefined;
  /** Main-frame documents (DOMContentLoaded), document requests started / ended without a document. */
  private docSeq = 0;
  private navReqSeq = 0;
  private navEndSeq = 0;
  private navEndedAtReq = -1;
  private lastDocMethod = 'GET';
  private windowOpens = 0;
  private popupsSeen = 0;
  private crashed = false;
  private readonly wakers = new Set<() => void>();

  private readonly shared: SharedContext;

  private constructor(engine: string, caps: EngineCapabilities, context: BrowserContext, page: Page, opts: SessionOptions, proxy: PinningProxy | undefined, quirks: PlaywrightQuirks, shared: SharedContext) {
    super(opts);
    this.shared = shared;
    this.quirks = quirks;
    this.engine = engine;
    this.capabilities = caps;
    this.context = context;
    this.page = page;
    this.proxy = proxy;
    page.on('pageerror', () => {
      this.pageErrors++;
    });
    page.setDefaultTimeout(this.timeoutMs);
    page.on('dialog', (d) => this.onDialog(d));
    page.on('popup', (p) => this.onPopup(p));
    page.on('request', (r) => {
      if (!this.isMainDocument(r)) return;
      this.navReqSeq++;
      this.lastDocMethod = r.method().toUpperCase();
      this.wake();
    });
    const ended = () => {
      this.navEndSeq++;
      this.navEndedAtReq = this.navReqSeq;
      this.wake();
    };
    page.on('requestfailed', (r) => {
      if (this.isMainDocument(r)) ended();
    });
    page.on('response', (r) => {
      // 204 / 205 for a document: the browser stays on the current page (also our own refusals).
      if ((r.status() === 204 || r.status() === 205) && this.isMainDocument(r.request())) ended();
    });
    page.on('download', ended);
    page.on('domcontentloaded', () => {
      this.docSeq++;
      this.wake();
    });
    page.on('close', () => this.wake());
    page.on('crash', () => {
      this.crashed = true;
      this.wake();
    });
  }

  private isMainDocument(r: Request): boolean {
    try {
      return r.isNavigationRequest() && r.frame() === this.page.mainFrame();
    } catch {
      return false;
    }
  }

  private wake(): void {
    for (const w of [...this.wakers]) w();
  }

  /** Resolve after the next page signal (request, document, dialog, close) or `ms`. */
  private signal(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const w = () => {
        clearTimeout(timer);
        this.wakers.delete(w);
        resolve();
      };
      const timer = setTimeout(w, Math.max(0, ms));
      this.wakers.add(w);
    });
  }

  // ------------------------------------------------------------ dialogs and popups

  setDialogHandler(handler: DialogHandler | undefined): void {
    this.dialogHandler = handler;
  }

  openDialog(): PageDialog | undefined {
    return this.heldDialog ? { ...this.heldDialog.info } : undefined;
  }

  private onDialog(d: Dialog): void {
    const type = d.type() as DialogType;
    const info: PageDialog = { type, message: d.message(), url: this.page.url() };
    if (type === 'prompt') info.defaultValue = d.defaultValue();
    let decision: DialogDecision;
    try {
      decision = this.dialogHandler?.({ ...info }) ?? 'dismiss';
    } catch {
      decision = 'dismiss';
    }
    if (decision === 'hold' && !this.heldDialog) {
      this.heldDialog = { dialog: d, info };
      this.wake();
      return;
    }
    void (decision === 'accept' ? d.accept(type === 'prompt' ? info.defaultValue : undefined) : d.dismiss()).catch(() => undefined);
  }

  async answerDialog(accept: boolean, promptText?: string, opts: ActionOptions = {}): Promise<void> {
    const held = this.heldDialog;
    if (!held) throw new UndError('NO_DIALOG', 'no JavaScript dialog is open on this page');
    const mark = this.navMark();
    await this.inAction(
      'action',
      async () => {
        this.heldDialog = undefined;
        if (accept) await held.dialog.accept(held.info.type === 'prompt' ? (promptText ?? held.info.defaultValue ?? '') : undefined);
        else await held.dialog.dismiss();
        // The action the dialog interrupted continues now (a submit, a navigation, a script).
        const rest = this.interrupted;
        this.interrupted = undefined;
        if (rest) await bounded(rest, Math.min(effectiveTimeout(opts.timeoutMs, this.timeoutMs), NAV_SETTLE_MAX_MS), undefined);
        await this.settleNav(mark, opts.timeoutMs, NAV_GRACE_MS);
      },
      'dialog',
    );
  }

  setPopupHandler(handler: ((popup: PopupHandle) => void) | undefined): void {
    this.popupHandler = handler;
  }

  /**
   * Page.windowOpen fires as soon as the page starts opening a window (link target, window.open,
   * form target), long before Playwright's `popup` (which waits for the popup's first commit),
   * so an action can wait until its popup is announced.
   */
  private async watchWindowOpen(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    cdp.on('Page.windowOpen', () => {
      this.windowOpens++;
      this.wake();
    });
    cdp.on('Fetch.requestPaused', (ev: StrayPause) => void this.handleStrayPause(cdp, ev));
    await cdp.send('Page.enable').catch(() => undefined);
  }

  /**
   * A `Fetch.requestPaused` that arrived on our own CDP session (the isolated-world one), which
   * never enabled Fetch. Obscura 0.2.7 sends the pause to whichever CDP session issued the
   * command that was running when the page started the request: a page timer that fires
   * inside our `Runtime.evaluate` (the router's settle polling, a snapshot) has its fetch/XHR
   * paused here instead of on Playwright's session. Nobody answered it, so the request hung
   * forever and the page stayed on its loading state (bench search-xhr: "Searching...", no
   * results, about half of the runs). Chromium only sends Fetch events to the session that
   * enabled Fetch, so this never runs there. Same policy as `handleRoute`; requests that need
   * hop-by-hop fetching (documents on 'fetch' engines, strict subresource scope) fail closed.
   */
  private async handleStrayPause(cdp: CDPSession, ev: StrayPause): Promise<void> {
    const policy = this.policy;
    const url = ev.request.url;
    const method = ev.request.method.toUpperCase();
    const isDoc = ev.resourceType === 'Document';
    const topLevel = isDoc && (!this.mainFrameId || ev.frameId === this.mainFrameId);
    const surface = isDoc || (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS');
    const refuse = async () => {
      if (topLevel && !this.inGoto) {
        const ok = await cdp.send('Fetch.fulfillRequest', { requestId: ev.requestId, responseCode: 204, body: '' }).then(() => true, () => false);
        if (ok) return;
      }
      await cdp.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
    };
    try {
      // Response stage (never requested by Playwright's request-stage patterns): let it through.
      if (ev.responseStatusCode != null || ev.responseErrorReason != null) {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
        return;
      }
      const d = await policy.checkUrl(url, topLevel ? 'navigation' : 'request');
      if (!d.allowed) {
        this.noteBlocked(url, d.rule, d.reason, surface);
        return await refuse();
      }
      const n = await policy.authorizeRequest({
        sessionId: this.id,
        url,
        method,
        resourceType: ev.resourceType.toLowerCase(),
        document: isDoc,
        topLevel,
        pageUrl: this.page.url(),
        window: this.currentWindow(),
        engine: this.engine,
        postDataLength: ev.request.postData !== undefined ? Buffer.byteLength(ev.request.postData) : undefined,
      });
      if (!n.allowed) {
        this.noteBlocked(url, n.rule, n.reason, surface);
        return await refuse();
      }
      // Mirrors handleRoute: hop-by-hop fetching is impossible here, so whatever it would fetch fails closed.
      if (!((!isDoc && policy.scope?.subresources !== 'read') || this.quirks.navigation === 'continue')) {
        this.noteBlocked(url, 'engine', `${this.engine} paused the request outside the interception session; refused because it cannot be fetched hop by hop here`, surface);
        return await refuse();
      }
      const sig = signatureHeaders(policy, method, url);
      const params: { requestId: string; headers?: { name: string; value: string }[] } = { requestId: ev.requestId };
      if (Object.keys(sig).length) params.headers = Object.entries({ ...ev.request.headers, ...sig }).map(([name, value]) => ({ name, value }));
      await cdp.send('Fetch.continueRequest', params);
    } catch (err) {
      if (!/closed|detached|Target/i.test(String((err as Error).message))) await cdp.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'Failed' }).catch(() => undefined);
    }
  }

  private onPopup(p: Page): void {
    this.popupsSeen++;
    this.wake();
    const h = this.popupHandler;
    if (!h) return;
    try {
      h({ url: () => p.url(), adopt: (o) => PlaywrightSession.adoptPage(this, p, o.id), close: () => p.close().catch(() => undefined) });
    } catch {
      /* observers never break the page */
    }
  }

  /** Wrap a popup of `parent` (same engine, context and policy) in its own session. */
  private static async adoptPage(parent: PlaywrightSession, page: Page, id: string): Promise<PlaywrightSession> {
    const shared = parent.shared;
    const s = new PlaywrightSession(parent.engine, parent.capabilities, parent.context, page, { policy: parent.policy, id, timeoutMs: parent.timeoutMs }, parent.proxy, parent.quirks, shared);
    s.clipboardGuarded = shared.guarded;
    s.navigated = true;
    if (parent.quirks.verifyServedAddress) page.on('response', (r) => void s.checkServedAddress(r));
    shared.sessions.add(s);
    if (parent.cdp) {
      try {
        s.cdp = await parent.context.newCDPSession(page);
        await s.watchWindowOpen();
        await s.getMainFrameId();
      } catch (err) {
        shared.sessions.delete(s);
        await page.close().catch(() => undefined);
        throw new EngineUnavailableError(parent.engine, `isolated world unavailable for the popup: ${(err as Error).message.split('\n')[0]}`, { cause: err });
      }
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
    return s;
  }

  documentCount(): number {
    return this.docSeq;
  }

  alive(): boolean {
    return !this.crashed && !this.page.isClosed() && this.context.browser()?.isConnected() !== false;
  }

  // ------------------------------------------------------------ navigation an action started

  private navMark(): { doc: number; req: number; end: number } {
    return { doc: this.docSeq, req: this.navReqSeq, end: this.navEndSeq };
  }

  /**
   * After an input: if a main-frame navigation starts within `graceMs` (or already did), wait
   * until the new document fired DOMContentLoaded, or the navigation ended without one
   * (refused, 204, download, failed), bounded by the timeout. Same-document navigations
   * (hash routes, pushState) make no document request and return at once.
   */
  private async settleNav(mark: { doc: number; req: number; end: number }, timeoutMs: number | undefined, graceMs: number): Promise<void> {
    const t0 = Date.now();
    while (this.navReqSeq === mark.req && this.docSeq === mark.doc) {
      const left = graceMs - (Date.now() - t0);
      if (left <= 0 || this.heldDialog || this.page.isClosed()) break;
      await this.signal(left);
    }
    if (this.navReqSeq !== mark.req && this.docSeq === mark.doc) {
      const limit = Math.min(effectiveTimeout(timeoutMs, this.timeoutMs), NAV_SETTLE_MAX_MS);
      const t1 = Date.now();
      while (this.docSeq === mark.doc) {
        const endedLatest = this.navEndSeq !== mark.end && this.navEndedAtReq === this.navReqSeq;
        const left = limit - (Date.now() - t1);
        if (endedLatest || left <= 0 || this.heldDialog || this.page.isClosed()) break;
        await this.signal(Math.min(left, 500));
      }
    }
    if (this.docSeq !== mark.doc) this.onNavigated();
    // A window the input opened: wait (bounded) until its popup is announced to the owner.
    const t2 = Date.now();
    while (this.popupHandler && this.popupsSeen < this.windowOpens && Date.now() - t2 < POPUP_WAIT_MS && !this.heldDialog && !this.page.isClosed()) {
      await this.signal(POPUP_WAIT_MS - (Date.now() - t2));
    }
    if (this.popupsSeen < this.windowOpens) this.popupsSeen = this.windowOpens; // blocked or never committed: do not wait again
  }

  /** Resolve with `p`, or early (undefined) when a held dialog opens while it runs. */
  private raceDialog<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = () => {
        done = true;
        this.wakers.delete(check);
      };
      const check = () => {
        if (done || !this.heldDialog) return;
        finish();
        // The page is paused on the dialog; the action finishes after it is answered.
        this.interrupted = p.catch(() => undefined);
        resolve(undefined as T);
      };
      this.wakers.add(check);
      p.then(
        (v) => {
          if (done) return;
          finish();
          resolve(v);
        },
        (e: unknown) => {
          if (done) return;
          finish();
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }

  static async create(engine: string, caps: EngineCapabilities, browser: Browser, ua: string, opts: SessionOptions, extras: PlaywrightSessionExtras = {}): Promise<PlaywrightSession> {
    const policy = opts.policy;
    const { pinDns, groups, ...quirks } = extras;
    const group = opts.contextGroup !== undefined && groups ? opts.contextGroup : undefined;
    let shared: SharedContext;
    if (group !== undefined && groups) {
      let pending = groups.get(group);
      if (!pending) {
        pending = openContext(browser, ua, opts, pinDns).then((c) => {
          c.group = { key: group, registry: groups };
          return c;
        });
        groups.set(group, pending);
        pending.catch(() => groups.delete(group));
      }
      shared = await pending;
      if (shared.policy !== policy) throw new Error(`context group "${group}" is already used with a different Policy; sessions in one group must share it`);
      // Joining an existing context: its own (newer) state wins; only cookies it lacks are added.
      if (shared.sessions.size && opts.storageState?.cookies.length) {
        const key = (c: { name: string; domain?: string; path?: string }) => `${c.name}|${(c.domain ?? '').replace(/^\./, '')}|${c.path ?? '/'}`;
        const have = new Set((await shared.context.cookies()).map(key));
        const missing = opts.storageState.cookies.filter((c) => !have.has(key(c)));
        if (missing.length) await shared.context.addCookies(missing.map((c) => ({ ...c, domain: c.domain || undefined })));
      }
    } else {
      shared = await openContext(browser, ua, opts, pinDns);
    }
    let page: Page;
    try {
      page = await shared.context.newPage();
    } catch (err) {
      if (!shared.sessions.size) await shared.dispose();
      throw err;
    }
    const session = new PlaywrightSession(engine, caps, shared.context, page, opts, shared.proxy, quirks, shared);
    session.clipboardGuarded = shared.guarded;
    if (quirks.verifyServedAddress) page.on('response', (r) => void session.checkServedAddress(r));
    shared.sessions.add(session);
    try {
      session.cdp = await shared.context.newCDPSession(page);
      await session.watchWindowOpen();
      // Probe the isolated world once: engines without Page.createIsolatedWorld fall back.
      const frameId = await session.getMainFrameId();
      await session.evalIn(frameId, '1', true).catch(() => session.evalIn(frameId, '1', true));
    } catch (err) {
      if (pinDns !== false) {
        // A Chromium we launched always has isolated worlds: never silently run the snapshot
        // agent where page scripts can reach and poison it.
        shared.sessions.delete(session);
        await page.close().catch(() => undefined);
        if (!shared.sessions.size) await shared.dispose().catch(() => undefined);
        throw new EngineUnavailableError(engine, `isolated world unavailable: ${(err as Error).message.split('\n')[0]}`, { cause: err });
      }
      session.cdp = undefined; // main-world fallback (documented limitation)
      session.worlds.clear();
      session.mainFrameId = undefined;
    }
    return session;
  }

  /** True when the snapshot agent runs in an isolated world (not reachable by page scripts). */
  get isolated(): boolean {
    return this.cdp !== undefined;
  }

  /**
   * @internal DNS-rebinding check after the fact (verifyServedAddress): the browser resolved
   * the host itself, so compare the address it connected to with the policy. A refused
   * document in the main frame is replaced with about:blank so the agent never reads it.
   */
  async checkServedAddress(r: Response): Promise<{ rule: string; reason: string } | undefined> {
    const addr = await r.serverAddr().catch(() => null);
    if (!addr?.ipAddress) return undefined;
    const d = await this.policy.checkConnectTarget(addr.ipAddress, String(addr.port));
    if (d.allowed) return undefined;
    const reason = `${new URL(r.url()).host} was served from ${addr.ipAddress}: ${d.reason} (DNS rebinding?)`;
    const doc = r.request().isNavigationRequest();
    this.noteBlocked(r.url(), d.rule, reason, doc);
    if (doc && r.frame() === this.page.mainFrame() && !this.inGoto) await this.page.goto('about:blank').catch(() => undefined);
    return { rule: d.rule, reason };
  }

  /** @internal */
  ownsPage(p: Page): boolean {
    return p === this.page;
  }

  /** @internal Record a refused request or connection. */
  noteBlocked(url: string, rule: string, reason: string, surface: boolean): void {
    this.blocked.push({ url, rule, reason, surface });
    if (this.blocked.length > 200) this.blocked.shift();
  }

  private currentWindow(): 'none' | 'action' | 'evaluate' {
    if (this.activeAction) return this.activeAction;
    return Date.now() < this.windowUntil ? 'action' : 'none';
  }

  /** @internal Policy enforcement for one intercepted request of this session's page (see the module doc). */
  async handleRoute(route: Route): Promise<void> {
    const policy = this.policy;
    {
      const req = route.request();
      const url = req.url();
      const method = req.method().toUpperCase();
      let frame: Frame | undefined;
      try {
        frame = req.frame();
      } catch {
        frame = undefined;
      }
      const isDoc = req.isNavigationRequest();
      const topLevel = isDoc && !!frame && frame.parentFrame() === null;
      const pageUrl = frame ? frame.page().url() : this.page.url();
      const surface = isDoc || (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS');
      try {
        const d = await policy.checkUrl(url, topLevel ? 'navigation' : 'request');
        if (!d.allowed) {
          this.noteBlocked(url, d.rule, d.reason, surface);
          await this.refuse(route, topLevel);
          return;
        }
        const n = await policy.authorizeRequest({
          sessionId: this.id,
          url,
          method,
          resourceType: req.resourceType(),
          document: isDoc,
          topLevel,
          pageUrl,
          window: this.currentWindow(),
          engine: this.engine,
          postDataLength: req.postDataBuffer()?.length,
        });
        if (!n.allowed) {
          this.noteBlocked(url, n.rule, n.reason, surface);
          await this.refuse(route, topLevel);
          return;
        }
        // Web Bot Auth signature headers (empty unless an identity is attached to the policy).
        const sig = signatureHeaders(policy, method, url);
        const headers = Object.keys(sig).length ? { ...req.headers(), ...sig } : undefined;
        const strictSub = policy.scope?.subresources === 'read';
        if ((!isDoc && !strictSub) || this.quirks.navigation === 'continue') {
          await route.continue(headers ? { headers } : undefined);
          return;
        }
        // Documents (and all requests in strict scope mode): fetch without following
        // redirects so every hop is policy-checked before it is requested.
        const resp = await route.fetch({ maxRedirects: 0, ...(headers ? { headers } : {}) });
        const loc = resp.headers()['location'];
        if (resp.status() >= 300 && resp.status() < 400 && loc) {
          const next = new URL(loc, url).href;
          const d2 = await policy.checkUrl(next, topLevel ? 'navigation' : 'request');
          const n2 = d2.allowed
            ? await policy.authorizeRequest({
                sessionId: this.id,
                url: next,
                method: resp.status() === 307 || resp.status() === 308 ? method : 'GET',
                resourceType: req.resourceType(),
                document: isDoc,
                topLevel,
                pageUrl,
                window: this.currentWindow(),
                engine: this.engine,
              })
            : d2;
          if (!n2.allowed) {
            this.noteBlocked(next, n2.rule, n2.reason, surface);
            await this.refuse(route, topLevel);
            return;
          }
          if (topLevel && frame === this.page.mainFrame()) this.hops.push(url);
        }
        await route.fulfill({ response: resp });
      } catch (err) {
        // Route may already be handled if the page/context closed; ignore.
        if (!/closed|already handled/i.test(String((err as Error).message))) {
          try {
            // The pinning proxy recorded why the host failed: give the page Chromium's own code.
            await route.abort(abortCode(policy.recentNetworkError(url)?.code));
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  /**
   * Refuse a request. A blocked top-level navigation that the page started itself (script,
   * link, form) is answered with 204 No Content, so the browser stays on the current page
   * instead of committing an error page (the agent keeps its page and refs).
   */
  private async refuse(route: Route, topLevel: boolean): Promise<void> {
    if (topLevel && !this.inGoto) {
      try {
        await route.fulfill({ status: 204, body: '' });
        return;
      } catch (err) {
        if (/closed|already handled/i.test(String((err as Error).message))) return;
        // Engine without Fetch.fulfillRequest support: abort instead.
      }
    }
    await route.abort('blockedbyclient');
  }

  /** @internal */
  async onDownload(d: Download, dir: string): Promise<void> {
    let ok: boolean;
    try {
      ok = await this.policy.authorizeDownload(this.id, this.page.url(), d.url(), d.suggestedFilename());
    } catch {
      ok = false;
    }
    if (!ok) {
      this.noteBlocked(d.url(), 'download', 'download not confirmed', true);
      await d.cancel().catch(() => undefined);
      return;
    }
    const safe = path.basename(d.suggestedFilename()).replace(/[^\w.\- ()]/g, '_').replace(/^\.+/, '') || 'download';
    fs.mkdirSync(dir, { recursive: true });
    await d.saveAs(path.join(dir, safe)).catch(() => undefined);
    await this.policy.audit({ action: 'download', sessionId: this.id, outcome: 'ok', url: this.page.url(), destination: d.url(), reason: `saved as ${safe}` });
  }

  /**
   * Run an agent action inside an "action window": network requests it causes are treated
   * as agent-caused (confirmation instead of silent blocking), and blocked documents /
   * state-changing requests are reported back as a PolicyViolationError.
   */
  private async inAction<T>(kind: 'action' | 'evaluate', fn: () => Promise<T>, operation?: string): Promise<T> {
    const prev = this.activeAction;
    this.activeAction = kind;
    const mark = this.blocked.length;
    let out: T;
    try {
      out = await this.raceDialog(fn());
    } catch (err) {
      const clear = operation && err instanceof Error ? this.quirks.explain?.(err, operation) : undefined;
      throw clear ?? err;
    } finally {
      this.activeAction = prev;
      this.windowUntil = Date.now() + 2000;
    }
    const caused = this.blocked.slice(mark).filter((b) => b.surface && SURFACED_RULES.has(b.rule));
    if (caused.length) {
      const b = caused[0]!;
      throw new PolicyViolationError(b.rule, b.url, `the action ran, but ${caused.length} request(s) it caused were blocked: ${b.reason}`);
    }
    return out;
  }

  protected override jsErrorCount(): number {
    return this.pageErrors;
  }

  url(): string {
    const u = this.page.url();
    return u === 'about:blank' && !this.navigated ? '' : u;
  }
  private navigated = false;
  private inGoto = false;

  async goto(url: string, opts: GotoOptions = {}): Promise<GotoResult> {
    await this.policy.assertUrl(url, 'navigation');
    this.blocked = [];
    this.hops = [];
    this.pageErrors = 0;
    let resp;
    try {
      this.inGoto = true;
      resp = await this.page.goto(url, { waitUntil: opts.waitUntil ?? 'load', timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) });
    } catch (err) {
      const b = this.blocked[0];
      if (b) throw new PolicyViolationError(b.rule, b.url, b.reason);
      throw new NavigationError(url, `navigation to ${url} failed: ${(err as Error).message.split('\n')[0]}`, { cause: err });
    } finally {
      this.inGoto = false;
    }
    if (resp && this.quirks.verifyServedAddress) {
      const bad = await this.checkServedAddress(resp);
      if (bad) {
        await this.page.goto('about:blank').catch(() => undefined);
        throw new PolicyViolationError(bad.rule, url, bad.reason);
      }
    }
    if (this.quirks.navigation === 'continue') {
      // Redirect hops were not intercepted: re-check where we landed.
      const landed = this.page.url();
      const d = landed === url ? undefined : await this.policy.checkUrl(landed, 'navigation');
      if (d && !d.allowed) {
        await this.page.goto('about:blank').catch(() => undefined);
        throw new PolicyViolationError(d.rule, landed, d.reason);
      }
    }
    this.navigated = true;
    this.onNavigated();
    const redirects: string[] = [...this.hops];
    for (let r = resp?.request().redirectedFrom(); r; r = r.redirectedFrom()) if (!redirects.includes(r.url())) redirects.unshift(r.url());
    const result: GotoResult = { url, finalUrl: this.page.url(), status: resp ? resp.status() : null, redirects };
    const respHeaders = resp ? await resp.allHeaders() : {};
    if (respHeaders['content-type']) result.contentType = respHeaders['content-type'];
    if (respHeaders['retry-after']) result.retryAfter = respHeaders['retry-after'];
    return result;
  }

  async historyEntries(): Promise<{ entries: string[]; index: number } | undefined> {
    if (!this.cdp) return undefined;
    const h = (await this.cdp.send('Page.getNavigationHistory')) as { currentIndex: number; entries: { url: string }[] };
    return { entries: h.entries.map((e) => e.url), index: h.currentIndex };
  }

  async goHistory(delta: -1 | 1, opts: GotoOptions = {}): Promise<GotoResult | null> {
    const before = this.page.url();
    this.blocked = [];
    this.hops = [];
    this.pageErrors = 0;
    let resp;
    try {
      this.inGoto = true;
      const o = { waitUntil: opts.waitUntil ?? 'load', timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) } as const;
      resp = delta < 0 ? await this.page.goBack(o) : await this.page.goForward(o);
    } catch (err) {
      const b = this.blocked[0];
      if (b) throw new PolicyViolationError(b.rule, b.url, b.reason);
      throw new NavigationError(before, `history navigation failed: ${(err as Error).message.split('\n')[0]}`, { cause: err });
    } finally {
      this.inGoto = false;
    }
    const landed = this.page.url();
    if (!resp && landed === before) return null;
    // Pages restored from the back/forward cache make no request: check where we landed.
    const d = await this.policy.checkUrl(landed, 'navigation');
    if (!d.allowed) {
      await this.page.goto('about:blank').catch(() => undefined);
      throw new PolicyViolationError(d.rule, landed, d.reason);
    }
    this.onNavigated();
    const result: GotoResult = { url: landed, finalUrl: landed, status: resp ? resp.status() : null, redirects: [] };
    const ct = resp ? (await resp.allHeaders())['content-type'] : undefined;
    if (ct) result.contentType = ct;
    return result;
  }

  async reload(opts: GotoOptions = {}): Promise<GotoResult> {
    const before = this.page.url();
    // Never re-send a form: a page that came from a POST is re-loaded with a GET of its URL.
    if (this.lastDocMethod !== 'GET') return this.goto(before, opts);
    this.blocked = [];
    this.hops = [];
    this.pageErrors = 0;
    let resp;
    try {
      this.inGoto = true;
      resp = await this.page.reload({ waitUntil: opts.waitUntil ?? 'load', timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) });
    } catch (err) {
      const b = this.blocked[0];
      if (b) throw new PolicyViolationError(b.rule, b.url, b.reason);
      throw new NavigationError(before, `reload failed: ${(err as Error).message.split('\n')[0]}`, { cause: err });
    } finally {
      this.inGoto = false;
    }
    const landed = this.page.url();
    if (landed !== before) {
      const d = await this.policy.checkUrl(landed, 'navigation');
      if (!d.allowed) {
        await this.page.goto('about:blank').catch(() => undefined);
        throw new PolicyViolationError(d.rule, landed, d.reason);
      }
    }
    this.onNavigated();
    const result: GotoResult = { url: before, finalUrl: landed, status: resp ? resp.status() : null, redirects: [...this.hops] };
    const ct = resp ? (await resp.allHeaders())['content-type'] : undefined;
    if (ct) result.contentType = ct;
    return result;
  }

  // ------------------------------------------------------------ isolated worlds

  private async getMainFrameId(): Promise<string> {
    if (!this.mainFrameId) {
      const tree = (await this.cdp!.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
      this.mainFrameId = tree.frameTree.frame.id;
    }
    return this.mainFrameId;
  }

  /** Find the CDP session of an out-of-process iframe (site isolation). */
  private async oopifSession(frameId: string): Promise<CDPSession | undefined> {
    const hit = this.oopif.get(frameId);
    if (hit) return hit;
    for (const f of this.page.frames()) {
      if (f === this.page.mainFrame()) continue;
      let s: CDPSession;
      try {
        s = await this.context.newCDPSession(f);
      } catch {
        continue; // same-process frame: no separate session
      }
      try {
        const tree = (await s.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
        this.oopif.set(tree.frameTree.frame.id, s);
        if (tree.frameTree.frame.id === frameId) return s;
      } catch {
        /* ignore */
      }
    }
    return undefined;
  }

  private async world(frameId: string): Promise<World> {
    const cached = this.worlds.get(frameId);
    if (cached) return cached;
    let session = this.oopif.get(frameId) ?? this.cdp!;
    let res: { executionContextId: number };
    try {
      res = (await session.send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: false })) as { executionContextId: number };
    } catch (err) {
      const s2 = await this.oopifSession(frameId);
      if (!s2) throw err;
      session = s2;
      res = (await s2.send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: false })) as { executionContextId: number };
    }
    const w = { session, contextId: res.executionContextId };
    this.worlds.set(frameId, w);
    return w;
  }

  /** Evaluate in the isolated world of `frameId`; recreates the world once if its context died (navigation). */
  private async evalIn(frameId: string, expression: string, byValue: boolean): Promise<{ value?: unknown; objectId?: string; session: CDPSession }> {
    for (let attempt = 0; ; attempt++) {
      const w = await this.world(frameId);
      try {
        const r = (await w.session.send('Runtime.evaluate', { expression, contextId: w.contextId, returnByValue: byValue, awaitPromise: false })) as {
          result: { value?: unknown; objectId?: string; subtype?: string };
          exceptionDetails?: { text: string; exception?: { description?: string } };
        };
        if (r.exceptionDetails) throw Object.assign(new Error(`page agent failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`), { agentError: true });
        return { value: r.result.value, objectId: r.result.subtype === 'null' ? undefined : r.result.objectId, session: w.session };
      } catch (err) {
        if (attempt === 0 && !(err as { agentError?: boolean }).agentError && /Cannot find context|context was destroyed|detached|No frame/i.test((err as Error).message)) {
          this.worlds.delete(frameId);
          continue;
        }
        throw err;
      }
    }
  }

  private async agentIn<T>(frameId: string, cmd: AgentCommand): Promise<T> {
    return (await this.evalIn(frameId, agentExpression(cmd), true)).value as T;
  }

  private prefixFor(frameId: string): string {
    let p = this.framePrefixById.get(frameId);
    if (!p) {
      p = `f${++this.frameCounter}`;
      this.framePrefixById.set(frameId, p);
    }
    this.prefixFrame.set(p, frameId);
    return p;
  }

  protected async runAgent<T>(cmd: AgentCommand): Promise<T> {
    if (this.cdp) return this.agentIn<T>(await this.getMainFrameId(), cmd);
    return (await this.page.evaluate(agentExpression({ ...cmd, key: this.agentKey }))) as T;
  }

  /** Snapshot the main frame, then stitch child frames (same- and cross-origin) into their iframe nodes. */
  protected override async collectRaw(cmd: Extract<AgentCommand, { cmd: 'snapshot' }>): Promise<RawSnapshot> {
    if (!this.cdp) {
      const main = (await this.page.mainFrame().evaluate(agentExpression({ ...cmd, key: this.agentKey }))) as RawSnapshot;
      await this.attachFramesLegacy(this.page.mainFrame(), main, main.nodes, cmd, 0);
      return main;
    }
    const mainId = await this.getMainFrameId();
    const main = await this.agentIn<RawSnapshot>(mainId, cmd);
    await this.attachFrames(mainId, main, main.nodes, cmd, 0);
    return main;
  }

  private iframeHosts(nodes: RawNode[]): Map<string, RawNode> {
    const byRef = new Map<string, RawNode>();
    const index = (list: RawNode[]) => {
      for (const n of list) {
        if (n.ref && n.role === 'iframe') byRef.set(n.ref, n);
        if (n.children) index(n.children);
      }
    };
    index(nodes);
    return byRef;
  }

  private async attachFrames(frameId: string, into: RawSnapshot, nodes: RawNode[], cmd: Extract<AgentCommand, { cmd: 'snapshot' }>, depth: number): Promise<void> {
    if (depth > 3) return;
    for (const [ref, host] of this.iframeHosts(nodes)) {
      try {
        const r = await this.evalIn(frameId, agentExpression({ cmd: 'resolve', ref }), false);
        if (!r.objectId) continue;
        const desc = (await r.session.send('DOM.describeNode', { objectId: r.objectId })) as { node: { frameId?: string } };
        await r.session.send('Runtime.releaseObject', { objectId: r.objectId }).catch(() => undefined);
        const childId = desc.node.frameId;
        if (!childId) continue;
        const prefix = this.prefixFor(childId);
        const sub = (
          await this.evalIn(childId, `(${PAGE_AGENT_SOURCE})(document, Object.assign(${JSON.stringify({ ...cmd, prefix, seed: this.seedFor(prefix) })}, { baseUrl: document.URL }))`, true)
        ).value as RawSnapshot;
        host.children = [...(host.children ?? []), ...sub.nodes];
        if (!host.name && sub.title) host.name = sub.title;
        into.hiddenText.count += sub.hiddenText.count;
        into.hiddenText.samples.push(...sub.hiddenText.samples.slice(0, 5));
        await this.attachFrames(childId, into, sub.nodes, cmd, depth + 1);
      } catch {
        // Detached, not yet loaded or inaccessible frame: leave the iframe node as is.
      }
    }
  }

  private framePrefixLegacy(frame: Frame): string {
    let p = this.frameIds.get(frame);
    if (!p) {
      p = `f${++this.frameCounter}`;
      this.frameIds.set(frame, p);
      this.framesByPrefix.set(p, frame);
    }
    return p;
  }

  private async attachFramesLegacy(frame: Frame, into: RawSnapshot, nodes: RawNode[], cmd: Extract<AgentCommand, { cmd: 'snapshot' }>, depth: number): Promise<void> {
    if (depth > 3) return;
    const byRef = this.iframeHosts(nodes);
    if (!byRef.size) return;
    for (const child of frame.childFrames()) {
      try {
        const el = await child.frameElement();
        const ref = (await frame.evaluate(agentElementFunction({ cmd: 'refOf', key: this.agentKey }) as (e: unknown) => unknown, el)) as string | null;
        await el.dispose();
        const host = ref ? byRef.get(ref) : undefined;
        if (!host) continue;
        const prefix = this.framePrefixLegacy(child);
        const sub = (await child.evaluate(agentExpression({ ...cmd, prefix, seed: this.seedFor(prefix), baseUrl: child.url(), key: this.agentKey }))) as RawSnapshot;
        host.children = [...(host.children ?? []), ...sub.nodes];
        if (!host.name && sub.title) host.name = sub.title;
        into.hiddenText.count += sub.hiddenText.count;
        into.hiddenText.samples.push(...sub.hiddenText.samples.slice(0, 5));
        await this.attachFramesLegacy(child, into, sub.nodes, cmd, depth + 1);
      } catch {
        // Detached or inaccessible frame: leave the iframe node as is.
      }
    }
  }

  /** Run an agent command in the frame a ref belongs to. */
  private async agentForRef<T>(ref: string, cmd: AgentCommand): Promise<T> {
    const m = /^(f\d+)?e\d+$/.exec(ref);
    if (!m) throw new StaleRefError(ref);
    const prefix = m[1] ?? '';
    if (this.cdp) {
      const frameId = prefix ? this.prefixFrame.get(prefix) : await this.getMainFrameId();
      if (!frameId) throw new StaleRefError(ref);
      return this.agentIn<T>(frameId, cmd);
    }
    const frame = prefix ? this.framesByPrefix.get(prefix) : this.page.mainFrame();
    if (!frame || frame.isDetached()) throw new StaleRefError(ref);
    return (await frame.evaluate(agentExpression({ ...cmd, key: this.agentKey }))) as T;
  }

  override async describe(target: ElementTarget): Promise<RefInfo | null> {
    if (typeof target !== 'string') return null;
    try {
      return await this.agentForRef<RefInfo | null>(target, { cmd: 'describe', ref: target });
    } catch (err) {
      if (err instanceof StaleRefError) return null;
      throw err;
    }
  }

  /**
   * Resolve a target to a Playwright locator for exactly that element: the agent (isolated
   * world) marks it with a one-time nonce attribute; the locator matches only that nonce
   * (strict mode: a page that clones the attribute makes the action fail, not misfire).
   */
  private async locate(target: ElementTarget): Promise<{ locator: Locator; options?: string[]; done: () => Promise<void> }> {
    if (typeof target !== 'string') return { locator: this.page.locator(target.selector).first(), done: async () => undefined };
    const n = nonce();
    const r = await this.agentForRef<{ ok: boolean; options?: string[] }>(target, { cmd: 'stamp', ref: target, nonce: n });
    if (!r?.ok) throw new StaleRefError(target);
    const sel = `[data-und-act="${n}"]`;
    let frame: Frame | undefined = /^f\d+/.test(target) ? undefined : this.page.mainFrame();
    if (!frame) {
      for (const f of this.page.frames()) {
        if ((await f.locator(sel).count().catch(() => 0)) > 0) {
          frame = f;
          break;
        }
      }
    }
    const done = async () => {
      await this.agentForRef(target, { cmd: 'unmark', nonce: n }).catch(() => undefined);
    };
    if (!frame) {
      await done();
      throw new StaleRefError(target, 'element is not reachable');
    }
    return { locator: frame.locator(sel), options: r.options, done };
  }

  private async withTarget<T>(target: ElementTarget, fn: (l: Locator, options?: string[]) => Promise<T>): Promise<T> {
    const t = await this.locate(target);
    try {
      return await fn(t.locator, t.options);
    } finally {
      await t.done();
    }
  }

  async content(): Promise<string> {
    return redactHtml(await this.page.content()).text;
  }

  async evaluate<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T> {
    return this.inAction('evaluate', async () => {
      const out = typeof fn === 'string' ? await this.page.evaluate(fn) : await this.page.evaluate(fn as (a: unknown) => T, arg);
      return redactDeep(out) as T;
    });
  }

  async evaluateAgentWorld(expression: string): Promise<unknown> {
    if (this.cdp) return (await this.evalIn(await this.getMainFrameId(), expression, true)).value;
    // Main-world fallback: the agent's table lives under this session's random key.
    return this.page.evaluate(expression.replaceAll('__undAgentState', this.agentKey));
  }

  async evaluateOn<T = unknown>(target: ElementTarget, fn: string, arg?: unknown): Promise<T> {
    return this.inAction('evaluate', async () => {
      const out = await this.withTarget(target, (l) => l.evaluate(functionFromSource(fn), arg));
      return redactDeep(out) as T;
    }, 'evaluate');
  }

  async click(target: ElementTarget, opts: ActionOptions = {}): Promise<void> {
    await this.inAction('action', async () => {
      const mark = this.navMark();
      await this.withTarget(target, (l) => l.click({ timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) }));
      await this.settleNav(mark, opts.timeoutMs, NAV_GRACE_MS);
    }, 'click');
  }

  async fill(target: ElementTarget, value: string, opts: ActionOptions = {}): Promise<void> {
    await this.inAction('action', async () => {
      const mark = this.navMark();
      await this.withTarget(target, (l) => l.fill(value, { timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) }));
      await this.settleNav(mark, opts.timeoutMs, 0);
    }, 'fill');
  }

  async type(target: ElementTarget, text: string, opts: ActionOptions = {}): Promise<void> {
    await this.inAction('action', async () => {
      const mark = this.navMark();
      await this.withTarget(target, async (l) => {
        await l.focus({ timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) });
        await this.page.keyboard.type(text);
      });
      await this.settleNav(mark, opts.timeoutMs, text.includes('\n') ? NAV_GRACE_MS : 0);
    }, 'type');
  }

  async press(key: string, target?: ElementTarget, opts: ActionOptions = {}): Promise<void> {
    await this.inAction('action', async () => {
      if (target !== undefined) await this.withTarget(target, (l) => l.focus({ timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) }));
      const mark = this.navMark();
      await this.page.keyboard.press(key);
      await this.settleNav(mark, opts.timeoutMs, NAV_GRACE_MS);
    }, 'press');
  }

  async select(target: ElementTarget, values: string | string[], opts: ActionOptions = {}): Promise<string[]> {
    return this.inAction('action', async () => {
      const mark = this.navMark();
      const out = await this.withTarget(target, async (l, labels) => {
        const list = Array.isArray(values) ? values : [values];
        const known = labels ?? (await l.evaluate((s) => Array.from((s as HTMLSelectElement).options ?? [], (o) => o.label.trim())));
        // Accept either visible labels (what snapshots show) or option values.
        const wanted = list.map((v) => (known.includes(v.trim()) ? { label: v.trim() } : { value: v }));
        return l.selectOption(wanted, { timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) });
      });
      await this.settleNav(mark, opts.timeoutMs, NAV_GRACE_MS);
      return out;
    }, 'select');
  }

  async hover(target: ElementTarget, opts: ActionOptions = {}): Promise<void> {
    // Real pointer movement through Playwright (scrolls into view, waits for the element to be
    // stable and hit-testable), so JS hover handlers run and CSS :hover applies; iframes included.
    await this.inAction('action', () => this.withTarget(target, (l) => l.hover({ timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) })), 'hover');
  }

  async upload(target: ElementTarget, files: UploadFile[], opts: ActionOptions = {}): Promise<number> {
    if (this.quirks.gaps?.includes('file-upload')) {
      throw new EngineCapabilityError(this.engine, 'upload', 'file-upload', `${this.engine} cannot attach files to inputs; use --engine chromium (or auto mode)`);
    }
    return this.inAction(
      'action',
      () =>
        this.withTarget(target, async (l) => {
          const handle: JSHandle = await l.evaluateHandle(functionFromSource(FILE_INPUT_SRC) as (el: Element) => unknown);
          try {
            const input = handle.asElement();
            if (!input) {
              const why = (await handle.jsonValue()) as string;
              throw new UndError('UPLOAD_TARGET', why === 'disabled' ? 'the file input is disabled' : 'the target is not a file input (or a label / container with exactly one)');
            }
            const multiple = await input.evaluate((e) => (e as HTMLInputElement).multiple);
            if (!multiple && files.length > 1) throw new UndError('UPLOAD_TARGET', 'this file input accepts a single file');
            await input.setInputFiles(
              files.map((f) => ({ name: f.name, mimeType: f.mimeType, buffer: f.buffer })),
              { timeout: effectiveTimeout(opts.timeoutMs, this.timeoutMs) },
            );
            return (await input.evaluate((e) => (e as HTMLInputElement).files?.length ?? 0)) as number;
          } finally {
            await handle.dispose().catch(() => undefined);
          }
        }),
      'upload',
    );
  }

  async scroll(opts: ScrollOptions = {}): Promise<void> {
    if (opts.target !== undefined) {
      await this.withTarget(opts.target, (l) => l.scrollIntoViewIfNeeded());
      return;
    }
    const vp = this.page.viewportSize() ?? { width: 1280, height: 800 };
    const dir = opts.direction ?? 'down';
    const amount = opts.amount ?? (dir === 'left' || dir === 'right' ? vp.width : vp.height);
    const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
    const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
    await this.page.evaluate(([x, y]) => window.scrollBy(x!, y!), [dx, dy]);
  }

  /** Mark secret fields (agent heuristics, every known frame) and return mask locators for them. */
  private async secretMasks(n: string): Promise<{ masks: Locator[]; done: () => Promise<void> }> {
    const marked: (() => Promise<unknown>)[] = [];
    const frameIds = this.cdp ? [await this.getMainFrameId(), ...this.prefixFrame.values()] : [];
    for (const id of new Set(frameIds)) {
      try {
        await this.agentIn(id, { cmd: 'markSecrets', nonce: n });
        marked.push(() => this.agentIn(id, { cmd: 'unmark', nonce: n }));
      } catch {
        /* frame gone */
      }
    }
    if (!this.cdp) {
      for (const f of this.page.frames()) {
        try {
          await f.evaluate(agentExpression({ cmd: 'markSecrets', nonce: n, key: this.agentKey }));
          marked.push(() => f.evaluate(agentExpression({ cmd: 'unmark', nonce: n, key: this.agentKey })));
        } catch {
          /* ignore */
        }
      }
    }
    const masks: Locator[] = [];
    for (const f of this.page.frames()) masks.push(f.locator(SECRET_CSS), f.locator(`[data-und-secret="${n}"]`));
    return {
      masks,
      done: async () => {
        for (const m of marked) await m().catch(() => undefined);
      },
    };
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<Buffer> {
    const o = { type: opts.type ?? 'png', quality: opts.type === 'jpeg' ? opts.quality : undefined, path: opts.path } as const;
    const n = nonce();
    const { masks, done } = await this.secretMasks(n);
    try {
      if (opts.target !== undefined) return await this.withTarget(opts.target, (l) => l.screenshot({ ...o, mask: masks }));
      return await this.page.screenshot({ ...o, fullPage: opts.fullPage ?? false, mask: masks });
    } finally {
      await done();
    }
  }

  async pdf(opts: PdfOptions = {}): Promise<Buffer> {
    const n = nonce();
    const { done } = await this.secretMasks(n);
    const style = await this.page
      .addStyleTag({ content: `${SECRET_CSS}, [data-und-secret="${n}"] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; background: #000 !important; }` })
      .catch(() => undefined);
    try {
      return await this.page.pdf({ format: opts.format ?? 'A4', landscape: opts.landscape, printBackground: opts.printBackground ?? true, path: opts.path });
    } finally {
      await style?.evaluate((e) => (e as Element).remove()).catch(() => undefined);
      await done();
    }
  }

  async cookies(urls?: string[]): Promise<Cookie[]> {
    return (await this.context.cookies(urls)) as Cookie[];
  }

  async setCookies(cookies: Cookie[]): Promise<void> {
    if (!cookies.length) return;
    await this.context.addCookies(cookies.map((c) => ({ ...c, domain: c.domain || undefined })));
  }

  async storageState(): Promise<StorageState> {
    return (await this.context.storageState()) as StorageState;
  }

  /** Requests and connections refused since the last navigation (for diagnostics and tests). */
  blockedRequests(): { url: string; rule: string; reason: string }[] {
    return this.blocked.map(({ url, rule, reason }) => ({ url, rule, reason }));
  }

  /**
   * The underlying Playwright page, for in-process integrations that need raw browser access
   * (live view screencast and input mirroring). Not for agent use: anything done through it
   * bypasses the action gate (network requests are still policy-checked).
   */
  playwrightPage(): Page {
    return this.page;
  }

  private closing: Promise<void> | undefined;

  /**
   * Close the context (bounded). Route handlers still waiting on the network (a document
   * fetched hop by hop from a slow server) are dropped first so they cannot hold the close;
   * the pinning proxy then cuts any remaining upstream sockets. Idempotent.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      const shared = this.shared;
      shared.sessions.delete(this);
      if (shared.sessions.size) {
        // Other tabs still use the context: close only this page.
        if (this.context.browser()?.isConnected() !== false) await bounded(this.page.close().catch(() => undefined), CONTEXT_CLOSE_MS, undefined);
      } else {
        await shared.dispose();
      }
      await this.quirks.onClose?.().catch(() => undefined);
    })();
    return this.closing;
  }
}

/** Probe the browser's native UA once and append our honest product token. */
async function honestUserAgent(browser: Browser): Promise<string> {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage();
    const native = (await p.evaluate('navigator.userAgent')) as string;
    return withUndToken(undefined, native);
  } finally {
    await ctx.close();
  }
}

export class PlaywrightEngine implements Engine {
  readonly name: string;
  readonly cost: number;
  readonly capabilities: EngineCapabilities;
  private readonly mode: 'launch' | 'connect';
  private readonly config: EngineConfig;
  private browser: Browser | undefined;
  private launching: Promise<void> | undefined;
  private ua = '';
  /** Shared contexts by SessionOptions.contextGroup. */
  private readonly groups = new Map<string, Promise<SharedContext>>();
  /** OS process id of a browser we launched (for the kill fallback on close). */
  private pid: number | undefined;

  constructor(name: string, mode: 'launch' | 'connect', cost: number, caps: EngineCapabilities, config: EngineConfig = {}) {
    this.name = name;
    this.mode = mode;
    this.cost = cost;
    this.capabilities = caps;
    this.config = config;
  }

  async launch(opts: EngineLaunchOptions = {}): Promise<void> {
    if (this.browser && !this.browser.isConnected()) {
      // Crashed or closed from outside (the user closed a headed window): start a fresh one.
      this.browser = undefined;
      this.groups.clear();
      this.pid = undefined;
    }
    if (this.browser) return;
    this.launching ??= this.doLaunch(opts).finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private async doLaunch(opts: EngineLaunchOptions): Promise<void> {
    try {
      if (this.mode === 'connect') {
        const endpoint = opts.endpoint ?? this.config.cdpEndpoint;
        if (!endpoint) throw new EngineUnavailableError(this.name, 'no CDP endpoint configured (set UND_CDP_ENDPOINT or --cdp-endpoint)');
        this.browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
      } else {
        this.browser = await chromium.launch({
          headless: opts.headless ?? this.config.headless ?? true,
          executablePath: opts.executablePath ?? this.config.chromiumExecutable,
          args: opts.args ?? this.config.args,
          env: scrubbedBrowserEnv(), // no und secrets / API credentials in the browser process
        });
      }
    } catch (err) {
      if (err instanceof EngineUnavailableError) throw err;
      throw new EngineUnavailableError(this.name, `could not start ${this.name}: ${(err as Error).message.split('\n')[0]}`, { cause: err });
    }
    if (this.mode === 'launch') this.pid = await browserPid(this.browser);
    this.ua = await honestUserAgent(this.browser);
  }

  async newSession(opts: SessionOptions): Promise<Session> {
    await this.launch();
    // A remote browser (connect mode) may not be able to reach a proxy on this machine, so
    // DNS pinning is only applied to browsers we launch ourselves.
    return PlaywrightSession.create(this.name, this.capabilities, this.browser!, this.ua, opts, { pinDns: this.mode === 'launch', verifyServedAddress: this.mode === 'connect', groups: this.groups });
  }

  /**
   * Close the browser. A launched Chromium normally exits within a few hundred ms, but on a
   * loaded Windows machine its graceful shutdown (helper processes, profile flush, temp profile
   * removal) has taken many seconds. After BROWSER_CLOSE_MS we stop waiting and kill the process
   * tree, so close() is fast and always leaves no browser behind. A `cdp` connection is only
   * disconnected (the remote browser is not ours to kill).
   */
  async close(): Promise<void> {
    const b = this.browser;
    const pid = this.pid;
    this.browser = undefined;
    this.groups.clear();
    this.pid = undefined;
    if (!b) return;
    const exited = await bounded(
      b.close().then(
        () => true,
        () => true,
      ),
      BROWSER_CLOSE_MS,
      false,
    );
    if (!exited && pid !== undefined) await killPid(pid);
  }
}

/** PID of the browser process (CDP SystemInfo), or undefined if the browser does not say. */
async function browserPid(browser: Browser): Promise<number | undefined> {
  try {
    const s = await browser.newBrowserCDPSession();
    try {
      const info = (await s.send('SystemInfo.getProcessInfo')) as { processInfo?: { type: string; id: number }[] };
      return info.processInfo?.find((p) => p.type === 'browser')?.id;
    } finally {
      await s.detach().catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}

export function chromiumExecutable(config: EngineConfig = {}): string {
  return config.chromiumExecutable ?? chromium.executablePath();
}

export const chromiumFactory: EngineFactory = {
  name: 'chromium',
  cost: 20,
  capabilities: CHROMIUM_CAPABILITIES,
  description: 'Local Chromium via playwright-core. Full web compatibility; heaviest.',
  async detect(config) {
    let exe: string;
    try {
      exe = chromiumExecutable(config);
    } catch (err) {
      return { available: false, detail: (err as Error).message };
    }
    if (exe && fs.existsSync(exe)) return { available: true, detail: exe };
    return { available: false, detail: `Chromium not found at ${exe || '(unknown)'}; run: npx playwright-core install chromium` };
  },
  create: (config) => new PlaywrightEngine('chromium', 'launch', 20, CHROMIUM_CAPABILITIES, config),
};
