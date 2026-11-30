/**
 * Engine contracts. An Engine is a browser implementation (HTTP+parser, Chromium,
 * a remote CDP endpoint, ...). A Session is one isolated page with its own cookies.
 *
 * Elements are addressed by refs (`e12`) taken from the session's latest snapshot.
 * The model never supplies raw selectors; programmatic callers may pass `{ selector }`.
 *
 * Stability: these interfaces are the phase-2 contract. Add optional members only.
 */
import type { Policy } from '../policy/policy.js';
import type { LinkInfo, PageSignals, RefInfo, Snapshot, SnapshotOptions } from '../snapshot/types.js';

export type Capability = 'js' | 'layout' | 'screenshot' | 'pdf' | 'cdp';

export interface EngineCapabilities {
  /** Executes page JavaScript (and therefore supports interaction: click, fill, ...). */
  js: boolean;
  /** Computes layout (exact visibility, viewport, scrolling). */
  layout: boolean;
  screenshot: boolean;
  pdf: boolean;
  /** Exposes a Chrome DevTools Protocol endpoint. */
  cdp: boolean;
}

export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';

export interface GotoOptions {
  waitUntil?: WaitUntil;
  timeoutMs?: number;
}

export interface GotoResult {
  /** URL that was requested. */
  url: string;
  /** URL after redirects. */
  finalUrl: string;
  /** HTTP status of the main document (null if not applicable). */
  status: number | null;
  contentType?: string;
  /** Redirect chain (excluding the final URL). */
  redirects: string[];
  /** Raw Retry-After response header, when the server sent one (429/503 politeness). */
  retryAfter?: string;
}

/** Playwright-compatible cookie shape (used by every engine). */
export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; -1 for session cookies. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

/** Playwright-compatible storage state. */
export interface StorageState {
  cookies: Cookie[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

/** Either a snapshot ref (`e12`) or, for programmatic use only, a CSS selector. */
export type ElementTarget = string | { selector: string };

export interface ScrollOptions {
  direction?: 'up' | 'down' | 'left' | 'right';
  /** Pixels; default one viewport height/width. */
  amount?: number;
  /** Scroll this element into view instead. */
  target?: ElementTarget;
}

export interface ScreenshotOptions {
  fullPage?: boolean;
  type?: 'png' | 'jpeg';
  quality?: number;
  /** Also write to this path. */
  path?: string;
  /** Element to capture. */
  target?: ElementTarget;
}

export interface PdfOptions {
  format?: string;
  landscape?: boolean;
  printBackground?: boolean;
  path?: string;
}

export interface ActionOptions {
  timeoutMs?: number;
}

/** A file to attach to a file input (`Session.upload`). */
export interface UploadFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface EngineLaunchOptions {
  headless?: boolean;
  /** Chromium executable override. */
  executablePath?: string;
  /** Remote endpoint for the `cdp` engine (`http://host:port` or `ws://...`). */
  endpoint?: string;
  /** Extra browser args. */
  args?: string[];
}

export interface SessionOptions {
  policy: Policy;
  /** Session id used in audit logs. Generated if absent. */
  id?: string;
  userAgent?: string;
  viewport?: { width: number; height: number };
  storageState?: StorageState;
  locale?: string;
  /** Default timeout for navigation and actions. */
  timeoutMs?: number;
  /**
   * Sessions with the same group (and the same Policy) share one browser context on engines
   * that support it (chromium, cdp: one context, one page per session; lite: one cookie jar),
   * so cookies and localStorage are shared like tabs of one window. A session joining an
   * existing group context adds its `storageState` cookies to it.
   */
  contextGroup?: string;
}

export interface Engine {
  readonly name: string;
  readonly capabilities: EngineCapabilities;
  /** Relative cost used by the router (lower is tried first). lite=0, cdp=10, chromium=20. */
  readonly cost: number;
  /** Start the engine (idempotent). Engines also launch lazily on first `newSession`. */
  launch(opts?: EngineLaunchOptions): Promise<void>;
  newSession(opts: SessionOptions): Promise<Session>;
  close(): Promise<void>;
}

export interface Session {
  readonly id: string;
  readonly engine: string;
  readonly capabilities: EngineCapabilities;

  /** Current URL ('' before the first navigation). */
  url(): string;
  goto(url: string, opts?: GotoOptions): Promise<GotoResult>;
  /** The engine's own session history (URLs, current index). Optional: browser engines. */
  historyEntries?(): Promise<{ entries: string[]; index: number } | undefined>;
  /**
   * Go back (-1) or forward (+1) in the engine's real history (bfcache, form state and
   * scroll restored like a browser does). Resolves null when there is no such entry.
   */
  goHistory?(delta: -1 | 1, opts?: GotoOptions): Promise<GotoResult | null>;
  /** Serialized HTML (secret input values redacted). */
  content(): Promise<string>;
  /** Run JavaScript in the page. Requires `js`. */
  evaluate<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
  /**
   * Run a function (source of `(el, arg) => ...`) with the element for `target`. The engine
   * resolves the ref itself (no ref table in the page's main world). Optional: JS engines.
   * Throws StaleRefError if the ref is gone.
   */
  evaluateOn?<T = unknown>(target: ElementTarget, fn: string, arg?: unknown): Promise<T>;
  /**
   * @internal In-process integrations only (recorder, live view): evaluate an expression in
   * the world where the snapshot agent's ref table lives (the isolated world for Chromium),
   * main frame, unredacted and outside any action window. Never expose this to a model.
   */
  evaluateAgentWorld?(expression: string): Promise<unknown>;

  snapshot(opts?: SnapshotOptions): Promise<Snapshot>;
  markdown(): Promise<string>;
  links(): Promise<LinkInfo[]>;
  text(): Promise<string>;
  /** Raw measurements for render-quality heuristics (router). */
  signals(): Promise<PageSignals & { jsErrors: number }>;
  /** Describe a ref from the latest DOM (role, name, secret flag). Null if stale. */
  describe(target: ElementTarget): Promise<RefInfo | null>;

  click(target: ElementTarget, opts?: ActionOptions): Promise<void>;
  fill(target: ElementTarget, value: string, opts?: ActionOptions): Promise<void>;
  type(target: ElementTarget, text: string, opts?: ActionOptions): Promise<void>;
  press(key: string, target?: ElementTarget, opts?: ActionOptions): Promise<void>;
  select(target: ElementTarget, values: string | string[], opts?: ActionOptions): Promise<string[]>;
  scroll(opts?: ScrollOptions): Promise<void>;
  /**
   * Move the pointer over the element with real input events (CSS :hover applies on engines
   * that implement it). Optional; throws EngineCapabilityError where unsupported.
   */
  hover?(target: ElementTarget, opts?: ActionOptions): Promise<void>;
  /**
   * Attach files to the file input for `target` (the input, its label, or a container holding
   * one). Returns the number of files attached. Optional; throws EngineCapabilityError where
   * unsupported.
   */
  upload?(target: ElementTarget, files: UploadFile[], opts?: ActionOptions): Promise<number>;
  screenshot(opts?: ScreenshotOptions): Promise<Buffer>;
  pdf(opts?: PdfOptions): Promise<Buffer>;

  cookies(urls?: string[]): Promise<Cookie[]>;
  setCookies(cookies: Cookie[]): Promise<void>;
  storageState(): Promise<StorageState>;

  /**
   * Re-bind refs from another engine's snapshot to elements in this session's DOM
   * (used when the router escalates mid-task so the agent's refs keep working).
   */
  adoptRefs(refs: RefInfo[]): Promise<{ adopted: string[]; missing: string[] }>;

  close(): Promise<void>;

  // ------------------------------------------------------------ optional: browser engines

  /**
   * Decide what happens to JavaScript dialogs (alert / confirm / prompt / beforeunload).
   * Without a handler they are dismissed (the previous default). `hold` leaves the dialog open
   * (the page is paused) until `answerDialog`; an action that opened a held dialog returns
   * as soon as it opens.
   */
  setDialogHandler?(handler: DialogHandler | undefined): void;
  /** The dialog currently held open, if any. */
  openDialog?(): PageDialog | undefined;
  /** Accept (with optional prompt text) or dismiss the held dialog, then let the page settle. */
  answerDialog?(accept: boolean, promptText?: string, opts?: ActionOptions): Promise<void>;
  /**
   * Receive new tabs / windows the page opens (target=_blank, window.open). Without a handler
   * they stay unmanaged (still policy-checked).
   */
  setPopupHandler?(handler: ((popup: PopupHandle) => void) | undefined): void;
  /** Increments each time the main frame commits a new document (same-document navigations do not count). */
  documentCount?(): number;
  /** False once the page or its browser is gone (crash, closed by the page or the user). */
  alive?(): boolean;
  /** Reload the current document (same-document URLs included). */
  reload?(opts?: GotoOptions): Promise<GotoResult>;
}

export type DialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';

/** A JavaScript dialog opened by the page. `message` is page-controlled text. */
export interface PageDialog {
  type: DialogType;
  message: string;
  /** Default value of a prompt(). */
  defaultValue?: string;
  /** Page URL when the dialog opened. */
  url: string;
}

export type DialogDecision = 'accept' | 'dismiss' | 'hold';
export type DialogHandler = (dialog: PageDialog) => DialogDecision;

/** A popup (new tab / window) the page opened, before anyone drives it. */
export interface PopupHandle {
  url(): string;
  /** Wrap it in a Session of the same engine and context (session id `id`). */
  adopt(opts: { id: string }): Promise<Session>;
  close(): Promise<void>;
}

/**
 * Known compatibility gaps of an engine. Page gaps are detected from page signals at
 * navigation (the page counts as broken on that engine, so auto mode escalates). Operation
 * gaps make auto mode move the page to an engine without the gap before the operation runs.
 * - `iframes` (page): frame / iframe content is not stitched into snapshots.
 * - `frameset` (page): `<frameset>` documents are not fully read (lite reads one frame level).
 * - `actions` (operation): a read tier in auto mode. Snapshots, Markdown, links, screenshots,
 *   PDF and scrolling stay on it; click, fill, type, press, select, hover, upload, page
 *   functions and hand-offs move to an engine that can act, carrying the refs over.
 * - `file-upload` (operation): cannot attach files to inputs.
 * - `css-hover` (operation): pointer hover does not apply CSS `:hover` rules.
 */
export type EngineGap = 'iframes' | 'frameset' | 'actions' | 'file-upload' | 'css-hover';

/** Static description + factory, registered with the engine registry. */
export interface EngineFactory {
  readonly name: string;
  readonly cost: number;
  readonly capabilities: EngineCapabilities;
  readonly description: string;
  /** Detectable gaps the router should escalate on (see EngineGap). */
  readonly gaps?: readonly EngineGap[];
  /** Human-readable known limitations (docs, `und engines --json`). */
  readonly knownGaps?: readonly string[];
  /** Can this engine run here? (binary installed, endpoint configured...) */
  detect(config: EngineConfig): Promise<EngineAvailability>;
  create(config: EngineConfig): Engine;
}

export interface EngineAvailability {
  available: boolean;
  detail: string;
}

/** Process pool for managed engines (obscura, lightpanda). */
export interface EnginePoolConfig {
  /** Max engine processes per network mode. Default 1 (env UND_POOL_SIZE). */
  size?: number;
  /** Keep an idle process warm this long before killing it (ms). Default 30000 (env UND_POOL_IDLE_MS). */
  idleMs?: number;
  /** Spawn another process (up to `size`) once one serves this many sessions. Default 16. */
  maxSessionsPerProcess?: number;
}

/** Engine-level configuration shared by all factories. */
export interface EngineConfig {
  headless?: boolean;
  chromiumExecutable?: string;
  cdpEndpoint?: string;
  args?: string[];
  /** Obscura binary (default: env UND_OBSCURA_BIN, PATH, common install dirs). */
  obscuraBinary?: string;
  /** Lightpanda binary (default: env UND_LIGHTPANDA_BIN, PATH, common install dirs). */
  lightpandaBinary?: string;
  pool?: EnginePoolConfig;
}
