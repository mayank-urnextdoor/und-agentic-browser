/**
 * Playwright-backed engines.
 *
 * - `chromium`: launches a local Chromium through playwright-core (full compatibility).
 * - `cdp` (see cdp.ts): connects to any CDP endpoint with `chromium.connectOverCDP`
 *   and reuses the same session implementation.
 *
 * Policy enforcement: every request in the context is intercepted. Main-frame document
 * requests are fetched hop by hop (`maxRedirects: 0`) so each redirect target is checked
 * before it is requested; sub-resources are checked before they are allowed to continue.
 */
import fs from 'node:fs';
import type { Browser, BrowserContext, ElementHandle, Frame, Page, Route } from 'playwright-core';
import { chromium } from 'playwright-core';
import { EngineUnavailableError, NavigationError, PolicyViolationError, StaleRefError } from '../errors.js';
import type { Policy } from '../policy/policy.js';
import { redactHtml } from '../policy/redact.js';
import type { AgentCommand } from '../snapshot/page-agent.js';
import { agentElementFunction, agentExpression } from '../snapshot/page-agent.js';
import type { RawNode, RawSnapshot } from '../snapshot/types.js';
import { signatureHeaders } from '../identity/registry.js';
import { honestUserAgent as withUndToken } from '../identity/user-agent.js';
import { BaseSession } from './base-session.js';
import type {
  ActionOptions,
  Cookie,
  ElementTarget,
  Engine,
  EngineCapabilities,
  EngineConfig,
  EngineFactory,
  EngineLaunchOptions,
  GotoOptions,
  GotoResult,
  PdfOptions,
  ScreenshotOptions,
  ScrollOptions,
  Session,
  SessionOptions,
  StorageState,
} from './types.js';

export const CHROMIUM_CAPABILITIES: EngineCapabilities = { js: true, layout: true, screenshot: true, pdf: true, cdp: true };

/**
 * Engine-specific deviations from Chromium behaviour (CDP engines such as Obscura).
 * All optional; the defaults are Chromium's behaviour.
 */
export interface PlaywrightQuirks {
  /**
   * How intercepted main-frame navigations are policy-checked.
   * - 'fetch' (default): fetched hop by hop with `route.fetch({ maxRedirects: 0 })`.
   * - 'continue': the URL is checked and the request continued; the final URL is checked
   *   again after load. For engines where `route.fetch` cannot work (Obscura blocks other
   *   CDP commands while a navigation is paused) and redirect hops are not re-intercepted.
   *   Such engines must enforce SSRF on redirect hops themselves (see obscura.ts).
   */
  navigation?: 'fetch' | 'continue';
  /** Close the whole browser connection when the session closes (one connection per session). */
  onClose?: () => Promise<void>;
}

interface Blocked {
  url: string;
  rule: string;
  reason: string;
}

export class PlaywrightSession extends BaseSession {
  readonly engine: string;
  readonly capabilities: EngineCapabilities;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private pageErrors = 0;
  private blocked: Blocked[] = [];
  private hops: string[] = [];
  private frameIds = new WeakMap<Frame, string>();
  private framesByPrefix = new Map<string, Frame>();
  private frameCounter = 0;
  private readonly quirks: PlaywrightQuirks;

  private constructor(engine: string, caps: EngineCapabilities, context: BrowserContext, page: Page, opts: SessionOptions, quirks: PlaywrightQuirks = {}) {
    super(opts);
    this.quirks = quirks;
    this.engine = engine;
    this.capabilities = caps;
    this.context = context;
    this.page = page;
    page.on('pageerror', () => {
      this.pageErrors++;
    });
    page.setDefaultTimeout(this.timeoutMs);
  }

  static async create(engine: string, caps: EngineCapabilities, browser: Browser, ua: string, opts: SessionOptions, quirks?: PlaywrightQuirks): Promise<PlaywrightSession> {
    const context = await browser.newContext({
      userAgent: opts.userAgent ? withUndToken(opts.userAgent) : ua,
      viewport: opts.viewport ?? { width: 1280, height: 800 },
      locale: opts.locale,
      storageState: opts.storageState,
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    const page = await context.newPage();
    const s = new PlaywrightSession(engine, caps, context, page, opts, quirks);
    await s.installPolicy(opts.policy);
    return s;
  }

  private async installPolicy(policy: Policy): Promise<void> {
    const handler = async (route: Route) => {
      const req = route.request();
      const url = req.url();
      const isMainNav = req.isNavigationRequest() && req.frame() === this.page.mainFrame();
      try {
        const d = await policy.checkUrl(url, isMainNav ? 'navigation' : 'request');
        if (!d.allowed) {
          this.blocked.push({ url, rule: d.rule, reason: d.reason });
          await route.abort('blockedbyclient');
          return;
        }
        // Web Bot Auth signature headers (empty unless an identity is attached to the policy).
        const sig = signatureHeaders(policy, req.method(), url);
        const headers = Object.keys(sig).length ? { ...req.headers(), ...sig } : undefined;
        if (!req.isNavigationRequest() || this.quirks.navigation === 'continue') {
          await route.continue(headers ? { headers } : undefined);
          return;
        }
        // Navigations: fetch without following redirects so every hop is policy-checked.
        const resp = await route.fetch({ maxRedirects: 0, ...(headers ? { headers } : {}) });
        const loc = resp.headers()['location'];
        if (resp.status() >= 300 && resp.status() < 400 && loc) {
          const next = new URL(loc, url).href;
          const d2 = await policy.checkUrl(next, isMainNav ? 'navigation' : 'request');
          if (!d2.allowed) {
            this.blocked.push({ url: next, rule: d2.rule, reason: d2.reason });
            await route.abort('blockedbyclient');
            return;
          }
          if (isMainNav) this.hops.push(url);
        }
        await route.fulfill({ response: resp });
      } catch (err) {
        // Route may already be handled if the page/context closed; ignore.
        if (!/closed|already handled/i.test(String((err as Error).message))) {
          try {
            await route.abort('failed');
          } catch {
            /* ignore */
          }
        }
      }
    };
    await this.context.route('**/*', handler);
  }

  protected override jsErrorCount(): number {
    return this.pageErrors;
  }

  url(): string {
    const u = this.page.url();
    return u === 'about:blank' && !this.navigated ? '' : u;
  }
  private navigated = false;

  async goto(url: string, opts: GotoOptions = {}): Promise<GotoResult> {
    await this.policy.assertUrl(url, 'navigation');
    this.blocked = [];
    this.hops = [];
    this.pageErrors = 0;
    let resp;
    try {
      resp = await this.page.goto(url, { waitUntil: opts.waitUntil ?? 'load', timeout: opts.timeoutMs ?? this.timeoutMs });
    } catch (err) {
      const b = this.blocked[0];
      if (b) throw new PolicyViolationError(b.rule, b.url, b.reason);
      throw new NavigationError(url, `navigation to ${url} failed: ${(err as Error).message.split('\n')[0]}`, { cause: err });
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

  protected async runAgent<T>(cmd: AgentCommand): Promise<T> {
    return (await this.page.evaluate(agentExpression(cmd))) as T;
  }

  private framePrefix(frame: Frame): string {
    let p = this.frameIds.get(frame);
    if (!p) {
      p = `f${++this.frameCounter}`;
      this.frameIds.set(frame, p);
      this.framesByPrefix.set(p, frame);
    }
    return p;
  }

  /** Snapshot the main frame, then stitch child frames (same- and cross-origin) into their iframe nodes. */
  protected override async collectRaw(cmd: Extract<AgentCommand, { cmd: 'snapshot' }>): Promise<RawSnapshot> {
    const main = (await this.page.mainFrame().evaluate(agentExpression(cmd))) as RawSnapshot;
    await this.attachFrames(this.page.mainFrame(), main, main.nodes, cmd, 0);
    return main;
  }

  private async attachFrames(frame: Frame, into: RawSnapshot, nodes: RawNode[], cmd: Extract<AgentCommand, { cmd: 'snapshot' }>, depth: number): Promise<void> {
    if (depth > 3) return;
    const byRef = new Map<string, RawNode>();
    const index = (list: RawNode[]) => {
      for (const n of list) {
        if (n.ref && n.role === 'iframe') byRef.set(n.ref, n);
        if (n.children) index(n.children);
      }
    };
    index(nodes);
    if (!byRef.size) return;
    for (const child of frame.childFrames()) {
      try {
        const el = await child.frameElement();
        const ref = (await frame.evaluate(agentElementFunction({ cmd: 'refOf' }) as (e: unknown) => unknown, el)) as string | null;
        await el.dispose();
        const host = ref ? byRef.get(ref) : undefined;
        if (!host) continue; // hidden or not in the snapshot
        const prefix = this.framePrefix(child);
        const sub = (await child.evaluate(agentExpression({ ...cmd, prefix, seed: this.seedFor(prefix), baseUrl: child.url() }))) as RawSnapshot;
        host.children = [...(host.children ?? []), ...sub.nodes];
        if (!host.name && sub.title) host.name = sub.title;
        into.hiddenText.count += sub.hiddenText.count;
        into.hiddenText.samples.push(...sub.hiddenText.samples.slice(0, 5));
        await this.attachFrames(child, into, sub.nodes, cmd, depth + 1);
      } catch {
        // Detached or inaccessible frame: leave the iframe node as is.
      }
    }
  }

  private async resolve(target: ElementTarget): Promise<ElementHandle<Element>> {
    if (typeof target !== 'string') {
      const h = await this.page.$(target.selector);
      if (!h) throw new StaleRefError(target.selector, 'selector matched nothing');
      return h;
    }
    const m = /^(f\d+)?e\d+$/.exec(target);
    const frame = m?.[1] ? this.framesByPrefix.get(m[1]) : this.page.mainFrame();
    if (!m || !frame || frame.isDetached()) throw new StaleRefError(target);
    const handle = await frame.evaluateHandle(agentExpression({ cmd: 'resolve', ref: target }));
    const el = handle.asElement();
    if (!el) {
      await handle.dispose();
      throw new StaleRefError(target);
    }
    return el as ElementHandle<Element>;
  }

  private async settle(timeoutMs?: number): Promise<void> {
    // Give click-triggered navigations a moment to commit, without failing if none happens.
    await this.page.waitForLoadState('domcontentloaded', { timeout: Math.min(timeoutMs ?? this.timeoutMs, 5000) }).catch(() => undefined);
  }

  async content(): Promise<string> {
    return redactHtml(await this.page.content()).text;
  }

  async evaluate<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T> {
    if (typeof fn === 'string') return (await this.page.evaluate(fn)) as T;
    return (await this.page.evaluate(fn as (a: unknown) => T, arg)) as T;
  }

  async click(target: ElementTarget, opts: ActionOptions = {}): Promise<void> {
    const el = await this.resolve(target);
    const before = this.page.url();
    await el.click({ timeout: opts.timeoutMs ?? this.timeoutMs });
    await this.settle(opts.timeoutMs);
    if (this.page.url() !== before) this.onNavigated();
  }

  async fill(target: ElementTarget, value: string, opts: ActionOptions = {}): Promise<void> {
    const el = await this.resolve(target);
    await el.fill(value, { timeout: opts.timeoutMs ?? this.timeoutMs });
  }

  async type(target: ElementTarget, text: string, opts: ActionOptions = {}): Promise<void> {
    const el = await this.resolve(target);
    await el.focus();
    await this.page.keyboard.type(text);
    void opts;
  }

  async press(key: string, target?: ElementTarget, opts: ActionOptions = {}): Promise<void> {
    if (target !== undefined) await (await this.resolve(target)).focus();
    const before = this.page.url();
    await this.page.keyboard.press(key);
    await this.settle(opts.timeoutMs);
    if (this.page.url() !== before) this.onNavigated();
  }

  async select(target: ElementTarget, values: string | string[], opts: ActionOptions = {}): Promise<string[]> {
    const el = await this.resolve(target);
    const list = Array.isArray(values) ? values : [values];
    // Accept either visible labels (what snapshots show) or option values.
    const labels = await el.evaluate((s) => Array.from((s as HTMLSelectElement).options ?? [], (o) => o.label.trim()));
    const wanted = list.map((v) => (labels.includes(v.trim()) ? { label: v.trim() } : { value: v }));
    return el.selectOption(wanted, { timeout: opts.timeoutMs ?? this.timeoutMs });
  }

  async scroll(opts: ScrollOptions = {}): Promise<void> {
    if (opts.target !== undefined) {
      await (await this.resolve(opts.target)).scrollIntoViewIfNeeded();
      return;
    }
    const vp = this.page.viewportSize() ?? { width: 1280, height: 800 };
    const dir = opts.direction ?? 'down';
    const amount = opts.amount ?? (dir === 'left' || dir === 'right' ? vp.width : vp.height);
    const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
    const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
    await this.page.evaluate(([x, y]) => window.scrollBy(x!, y!), [dx, dy]);
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<Buffer> {
    const o = { type: opts.type ?? 'png', quality: opts.type === 'jpeg' ? opts.quality : undefined, path: opts.path } as const;
    if (opts.target !== undefined) return (await this.resolve(opts.target)).screenshot(o);
    return this.page.screenshot({ ...o, fullPage: opts.fullPage ?? false });
  }

  async pdf(opts: PdfOptions = {}): Promise<Buffer> {
    return this.page.pdf({ format: opts.format ?? 'A4', landscape: opts.landscape, printBackground: opts.printBackground ?? true, path: opts.path });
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

  async close(): Promise<void> {
    // A crashed/disconnected browser never answers: do not wait on it.
    if (this.context.browser()?.isConnected() !== false) {
      await Promise.race([this.context.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000).unref())]);
    }
    await this.quirks.onClose?.().catch(() => undefined);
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

  constructor(name: string, mode: 'launch' | 'connect', cost: number, caps: EngineCapabilities, config: EngineConfig = {}) {
    this.name = name;
    this.mode = mode;
    this.cost = cost;
    this.capabilities = caps;
    this.config = config;
  }

  async launch(opts: EngineLaunchOptions = {}): Promise<void> {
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
        });
      }
    } catch (err) {
      if (err instanceof EngineUnavailableError) throw err;
      throw new EngineUnavailableError(this.name, `could not start ${this.name}: ${(err as Error).message.split('\n')[0]}`, { cause: err });
    }
    this.ua = await honestUserAgent(this.browser);
  }

  async newSession(opts: SessionOptions): Promise<Session> {
    await this.launch();
    return PlaywrightSession.create(this.name, this.capabilities, this.browser!, this.ua, opts);
  }

  async close(): Promise<void> {
    const b = this.browser;
    this.browser = undefined;
    await b?.close().catch(() => undefined);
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
