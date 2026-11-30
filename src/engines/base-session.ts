/**
 * Shared Session implementation: everything that is built on the in-page agent
 * (snapshot, markdown, links, text, signals, describe, adoptRefs) lives here, so every
 * engine produces identical output for the same DOM. Engines implement `runAgent` plus
 * the navigation/interaction primitives.
 */
import { effectiveTimeout } from '../config.js';
import { randomUUID } from 'node:crypto';
import { EngineCapabilityError } from '../errors.js';
import type { Policy } from '../policy/policy.js';
import { redact } from '../policy/redact.js';
import type { AgentCommand } from '../snapshot/page-agent.js';
import type { SnapshotHistory } from '../snapshot/render.js';
import { buildSnapshot } from '../snapshot/render.js';
import type { LinkInfo, PageSignals, RawSnapshot, RefInfo, Snapshot, SnapshotOptions } from '../snapshot/types.js';
import type {
  ActionOptions,
  Capability,
  Cookie,
  ElementTarget,
  EngineCapabilities,
  GotoOptions,
  GotoResult,
  PdfOptions,
  ScreenshotOptions,
  ScrollOptions,
  Session,
  SessionOptions,
  StorageState,
} from './types.js';

/** Raw text nodes are collected up to this length; rendering clips further per options. */
const COLLECT_TEXT_LIMIT = 4000;

export abstract class BaseSession implements Session {
  readonly id: string;
  abstract readonly engine: string;
  abstract readonly capabilities: EngineCapabilities;
  protected readonly policy: Policy;
  protected readonly timeoutMs: number;
  private history: SnapshotHistory | undefined;
  /** Highest ref number handed out per frame prefix in the current document (reset on navigation). */
  private readonly refSeeds = new Map<string, number>();

  constructor(opts: SessionOptions) {
    this.id = opts.id ?? randomUUID().slice(0, 8);
    this.policy = opts.policy;
    this.timeoutMs = effectiveTimeout(opts.timeoutMs);
  }

  /** Run the shared page agent against the current document. */
  protected abstract runAgent<T>(cmd: AgentCommand): Promise<T>;
  /** Number of uncaught page errors since the last navigation. */
  protected jsErrorCount(): number {
    return 0;
  }

  protected unsupported(operation: string, capability: Capability): never {
    throw new EngineCapabilityError(this.engine, operation, capability);
  }

  /** Engines call this after every successful navigation. */
  protected onNavigated(): void {
    this.history = undefined;
    // Ref numbering restarts per document (e1, e2... on every page; f1e3 in frames), so refs
    // stay short instead of growing for the life of the tab. A ref from the previous page is
    // gone from the new document's ref table until a snapshot hands out that number again.
    this.refSeeds.clear();
  }

  abstract url(): string;
  abstract goto(url: string, opts?: GotoOptions): Promise<GotoResult>;
  abstract content(): Promise<string>;
  abstract evaluate<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
  abstract click(target: ElementTarget, opts?: ActionOptions): Promise<void>;
  abstract fill(target: ElementTarget, value: string, opts?: ActionOptions): Promise<void>;
  abstract type(target: ElementTarget, text: string, opts?: ActionOptions): Promise<void>;
  abstract press(key: string, target?: ElementTarget, opts?: ActionOptions): Promise<void>;
  abstract select(target: ElementTarget, values: string | string[], opts?: ActionOptions): Promise<string[]>;
  abstract scroll(opts?: ScrollOptions): Promise<void>;
  abstract screenshot(opts?: ScreenshotOptions): Promise<Buffer>;
  abstract pdf(opts?: PdfOptions): Promise<Buffer>;
  abstract cookies(urls?: string[]): Promise<Cookie[]>;
  abstract setCookies(cookies: Cookie[]): Promise<void>;
  abstract storageState(): Promise<StorageState>;
  abstract close(): Promise<void>;

  /** Next free ref number for a frame prefix ('' = main document). */
  protected seedFor(prefix: string): number {
    return this.refSeeds.get(prefix) ?? 0;
  }

  private noteRef(ref: string): void {
    const i = ref.lastIndexOf('e');
    const prefix = ref.slice(0, i);
    const n = parseInt(ref.slice(i + 1), 10);
    if (n > (this.refSeeds.get(prefix) ?? 0)) this.refSeeds.set(prefix, n);
  }

  /**
   * Collect the raw tree. Engines with frames override this to stitch child frames into
   * their `iframe` nodes (with frame-qualified refs such as `f1e3`).
   */
  protected async collectRaw(cmd: Extract<AgentCommand, { cmd: 'snapshot' }>): Promise<RawSnapshot> {
    return this.runAgent<RawSnapshot>(cmd);
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    const raw = await this.collectRaw({
      cmd: 'snapshot',
      layout: this.capabilities.layout,
      includeHidden: opts.includeHidden === true,
      maxTextLength: COLLECT_TEXT_LIMIT,
      baseUrl: this.url(),
      seed: this.seedFor(''),
      prefix: '',
    });
    raw.url = this.url();
    const { snapshot, history } = buildSnapshot({ raw, engine: this.engine, options: opts, history: this.history });
    this.history = history;
    for (const r of Object.keys(snapshot.refs)) this.noteRef(r);
    return snapshot;
  }

  async markdown(): Promise<string> {
    return redact(await this.runAgent<string>({ cmd: 'markdown', layout: this.capabilities.layout, baseUrl: this.url() }));
  }

  async links(): Promise<LinkInfo[]> {
    const links = await this.runAgent<LinkInfo[]>({ cmd: 'links', layout: this.capabilities.layout, baseUrl: this.url() });
    return links.map((l) => ({ ...l, text: redact(l.text) }));
  }

  async text(): Promise<string> {
    return redact(await this.runAgent<string>({ cmd: 'text', layout: this.capabilities.layout }));
  }

  async signals(): Promise<PageSignals & { jsErrors: number }> {
    const s = await this.runAgent<PageSignals>({ cmd: 'signals', layout: this.capabilities.layout });
    return { ...s, jsErrors: this.jsErrorCount() };
  }

  async describe(target: ElementTarget): Promise<RefInfo | null> {
    if (typeof target !== 'string') return null;
    return this.runAgent<RefInfo | null>({ cmd: 'describe', ref: target });
  }

  async adoptRefs(refs: RefInfo[]): Promise<{ adopted: string[]; missing: string[] }> {
    const res = await this.runAgent<{ adopted: string[]; missing: string[] }>({ cmd: 'adopt', refs, baseUrl: this.url() });
    for (const r of res.adopted) this.noteRef(r);
    return res;
  }
}
