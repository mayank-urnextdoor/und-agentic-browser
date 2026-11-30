/**
 * LiveHub: the in-process model behind the live view. It observes a browser's pages
 * (actions, navigations, snapshots, hand-offs), tails the audit log, owns pending
 * confirmations and hand-offs, and drives the page mirrors. The HTTP server only renders
 * its state and relays decisions.
 *
 * Nothing that a human types, and no value typed by the agent, ever enters the hub's state:
 * timeline entries carry lengths at most, and the audit tail is redacted.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { HandoffHandler, HandoffRequest, HandoffResult, PageActionEvent, PageHandoffEvent, PageNavigateEvent, UndBrowser, UndPage } from '../browser.js';
import type { AuditEntry, AuditSink } from '../policy/audit.js';
import { chainHash, GENESIS_HASH, redactAuditEntry, redactUrl } from '../policy/audit.js';
import type { ConfirmationSummary, ConfirmHandler, GateAction } from '../policy/gate.js';
import type { PolicyOptions } from '../policy/policy.js';
import { redact } from '../policy/redact.js';
import type { RouterDecision } from '../router.js';
import type { HumanActionEvent } from '../record/recorder.js';
import type { DescribedElement } from '../record/describe.js';
import type { Snapshot } from '../snapshot/types.js';
import type { ConfirmSummary } from './confirm.js';
import { summarizeAction } from './confirm.js';
import type { HumanInput, MirrorFrame, MirrorInfo } from './mirror.js';
import { ALLOWED_KEYS, PageMirror } from './mirror.js';

export type TimelineOutcome = 'ok' | 'error' | 'denied' | 'rejected' | 'pending' | 'info';
export type Verdict = 'allowed' | 'confirmed' | 'denied' | 'rejected';

export interface TimelineItem {
  id: number;
  ts: string;
  pageId?: string;
  actor: 'agent' | 'human' | 'system';
  kind: string;
  title: string;
  /** Element or URL the item is about (page-controlled text; rendered as text only). */
  target?: string;
  detail?: string;
  outcome: TimelineOutcome;
  verdict?: Verdict;
  durationMs?: number;
}

export interface PendingConfirmation {
  id: string;
  pageId: string;
  summary: ConfirmSummary;
  createdAt: number;
  expiresAt: number;
}

export interface ActiveHandoff {
  id: string;
  pageId: string;
  reason: string;
  url: string;
  startedAt: number;
  expiresAt: number;
  input: boolean;
}

export interface LiveState {
  startedAt: string;
  page: {
    id: string;
    url: string;
    title: string;
    engine?: string;
    decision?: { engine: string; initial: string; reason: string; escalations: number; fromMemory: boolean; attempts: { engine: string; outcome: string; ms: number; reason?: string }[] };
    mirror: MirrorInfo;
  } | null;
  pages: { id: string; url: string; title: string }[];
  timeline: TimelineItem[];
  audit: AuditEntry[];
  confirmations: PendingConfirmation[];
  handoff: ActiveHandoff | null;
  snapshot: { url: string; title: string; text: string; tokens: number; mode: string; ts: string } | null;
}

export interface LiveHubOptions {
  /** Pending confirmations are denied after this long (ms). Default 120000. */
  confirmTimeoutMs?: number;
  /** Hand-offs end with `timeout` after this long unless the request sets its own. Default 15 minutes. */
  handoffTimeoutMs?: number;
  /** Timeline length kept in memory. Default 300. */
  timelineLimit?: number;
  /** Audit entries kept in memory. Default 200. */
  auditLimit?: number;
}

interface PageRecord {
  page: UndPage;
  mirror: PageMirror;
  url: string;
  title: string;
  engine?: string;
  decision?: RouterDecision;
  snapshot?: Snapshot & { ts: string };
  off: () => void;
}

export interface LiveHubEvents {
  state: [];
  frame: [MirrorFrame & { pageId: string }];
  human: [HumanActionEvent];
  /** A confirmation started waiting for the human (consoles print where to approve). */
  pending: [PendingConfirmation];
  /** A hand-off started waiting for the human. */
  handoff: [ActiveHandoff];
}

/** How a live view confirmation ended. */
export type ConfirmOutcome = 'approved' | 'denied' | 'timeout' | 'shutdown';

const clip = (s: string, n = 160) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function targetText(e: { target?: { role: string; name?: string }; ref?: string; selector?: string }): string | undefined {
  if (e.target) return clip(`${e.target.role}${e.target.name ? ` "${redact(e.target.name)}"` : ''}`);
  return e.ref ?? (e.selector ? clip(e.selector) : undefined);
}

function describedText(d: DescribedElement | null): string | undefined {
  if (!d) return undefined;
  if (d.iframe) return 'an element inside an iframe';
  const role = d.info?.role ?? d.descriptor?.role ?? d.descriptor?.tag;
  const name = d.info?.name ?? d.descriptor?.label;
  return role ? clip(`${role}${name ? ` "${redact(name)}"` : ''}`) : undefined;
}

export class LiveHub {
  readonly events = new EventEmitter<LiveHubEvents>();
  readonly startedAt = new Date();
  private readonly opts: Required<LiveHubOptions>;
  private readonly pages = new Map<string, PageRecord>();
  private activePageId: string | undefined;
  private readonly timeline: TimelineItem[] = [];
  private readonly auditTail: AuditEntry[] = [];
  private readonly confirmations = new Map<string, PendingConfirmation & { resolve: (outcome: ConfirmOutcome) => void; timer: NodeJS.Timeout }>();
  private readonly handoffs = new Map<string, ActiveHandoff & { resolve: (r: HandoffResult) => void; timer: NodeJS.Timeout }>();
  private readonly confirmedSessions = new Set<string>();
  /** Timeline items still marked pending, by confirmation / hand-off id. */
  private readonly pendingItems = new Map<string, TimelineItem>();
  private lastFrame: (MirrorFrame & { pageId: string }) | undefined;
  private itemSeq = 0;
  private stateTimer: NodeJS.Timeout | undefined;
  private readonly browsers = new Map<UndBrowser, () => void>();
  private closed = false;

  constructor(opts: LiveHubOptions = {}) {
    this.opts = {
      confirmTimeoutMs: opts.confirmTimeoutMs ?? 120_000,
      handoffTimeoutMs: opts.handoffTimeoutMs ?? 15 * 60_000,
      timelineLimit: opts.timelineLimit ?? 300,
      auditLimit: opts.auditLimit ?? 200,
    };
    this.events.setMaxListeners(50);
  }

  // ---------------------------------------------------------------- wiring

  /** Audit sink that feeds the live view's audit tail (redacted). Tee it with your own sink. */
  readonly auditSink: AuditSink = {
    write: (entry) => {
      const e = redactAuditEntry(entry);
      this.auditTail.push(e);
      if (this.auditTail.length > this.opts.auditLimit) this.auditTail.shift();
      if (e.outcome === 'confirmed') this.confirmedSessions.add(e.sessionId);
      this.changed();
    },
  };

  private memPrev = GENESIS_HASH;
  private memSeq = 0;

  /**
   * Policy options with the live view's confirmation handler and audit tail wired in.
   * An existing `audit` sink keeps receiving every entry; when it is a hash-chained log
   * (JsonlAuditLog) the tail shows the chained entries exactly as written (seq, prev, hash),
   * otherwise the hub chains the entries in memory the same way.
   */
  policyOptions(base: PolicyOptions = {}): PolicyOptions {
    const own = base.audit;
    const tee: AuditSink = {
      write: async (e) => {
        const chained = own ? await own.write(e) : undefined;
        if (chained) {
          this.auditSink.write(chained);
          return chained;
        }
        const clean = redactAuditEntry(e);
        delete clean.hash;
        const body = { ...clean, seq: this.memSeq, prev: this.memPrev };
        const hash = chainHash(this.memPrev, body);
        this.memPrev = hash;
        this.memSeq++;
        this.auditSink.write({ ...body, hash });
        return undefined;
      },
      close: own?.close ? () => own.close!() : undefined,
    };
    return { ...base, confirm: this.confirm, audit: tee };
  }

  /** Observe a browser (all current and future pages) and become its hand-off handler. */
  attach(browser: UndBrowser): void {
    if (this.browsers.has(browser)) return;
    const onPage = (p: UndPage) => this.attachPage(p);
    browser.events.on('page', onPage);
    this.browsers.set(browser, () => browser.events.off('page', onPage));
    browser.handoffHandler ??= this.handoff;
    for (const p of browser.openPages()) this.attachPage(p);
  }

  /** Stop observing a browser (its pages leave the live view); the hub keeps serving others. */
  detach(browser: UndBrowser): void {
    const off = this.browsers.get(browser);
    if (!off) return;
    off();
    this.browsers.delete(browser);
    if (browser.handoffHandler === this.handoff) browser.handoffHandler = undefined;
    for (const p of browser.openPages()) if (this.pages.has(p.id)) this.detachPage(p.id);
    this.changed();
  }

  /** Observe one page. */
  attachPage(page: UndPage): void {
    if (this.pages.has(page.id) || this.closed) return;
    const mirror = new PageMirror(
      page,
      (f) => {
        if (this.activePageId !== page.id) return;
        this.lastFrame = { ...f, pageId: page.id };
        this.events.emit('frame', this.lastFrame);
      },
      () => this.changed(),
    );
    const rec: PageRecord = { page, mirror, url: '', title: '', off: () => undefined };
    const onAction = (e: PageActionEvent) => this.onAction(rec, e);
    const onNav = (e: PageNavigateEvent) => {
      rec.url = e.finalUrl;
      rec.engine = e.engine;
      rec.decision = e.decision;
      this.activate(page.id);
      void mirror.sync();
      this.changed();
    };
    const onSnap = (s: Snapshot) => {
      rec.snapshot = { ...s, ts: new Date().toISOString() };
      rec.title = s.title;
      rec.url = s.url || rec.url;
      this.changed();
    };
    const onHandoff = (e: PageHandoffEvent) => {
      if (e.phase === 'end') this.item({ pageId: page.id, actor: 'system', kind: 'handoff', title: 'Agent resumed', detail: `hand-off ${e.outcome ?? 'ended'}`, outcome: 'info' });
    };
    const onEngine = (e: { engine: string; reason: string }) => {
      rec.engine = e.engine;
      this.item({ pageId: page.id, actor: 'system', kind: 'escalate', title: `Switched engine to ${e.engine}`, detail: clip(redact(e.reason), 240), outcome: 'info' });
      void mirror.sync();
    };
    const onClose = () => this.detachPage(page.id);
    page.events.on('action', onAction);
    page.events.on('navigate', onNav);
    page.events.on('snapshot', onSnap);
    page.events.on('handoff', onHandoff);
    page.events.on('engine', onEngine);
    page.events.on('close', onClose);
    rec.off = () => {
      page.events.off('action', onAction);
      page.events.off('navigate', onNav);
      page.events.off('snapshot', onSnap);
      page.events.off('handoff', onHandoff);
      page.events.off('engine', onEngine);
      page.events.off('close', onClose);
    };
    this.pages.set(page.id, rec);
    page.handoffHandler ??= this.handoff;
    this.activePageId ??= page.id;
    void mirror.sync();
    this.changed();
  }

  private detachPage(id: string): void {
    const rec = this.pages.get(id);
    if (!rec) return;
    rec.off();
    if (rec.page.handoffHandler === this.handoff) rec.page.handoffHandler = undefined;
    void rec.mirror.close();
    this.pages.delete(id);
    for (const h of this.handoffs.values()) if (h.pageId === id) this.finishHandoff(h.id, 'cancelled');
    if (this.activePageId === id) this.activePageId = [...this.pages.keys()].pop();
    this.changed();
  }

  private activate(pageId: string): void {
    if (this.activePageId === pageId) return;
    this.activePageId = pageId;
    this.lastFrame = undefined;
    const rec = this.pages.get(pageId);
    void rec?.mirror.sync();
  }

  // ---------------------------------------------------------------- timeline

  private item(i: Omit<TimelineItem, 'id' | 'ts'>): TimelineItem {
    const it: TimelineItem = { id: ++this.itemSeq, ts: new Date().toISOString(), ...i };
    this.timeline.push(it);
    if (this.timeline.length > this.opts.timelineLimit) this.timeline.shift();
    this.changed();
    return it;
  }

  /** The request was answered: its timeline entry is no longer waiting. */
  private settleItem(id: string): void {
    const it = this.pendingItems.get(id);
    if (!it) return;
    this.pendingItems.delete(id);
    it.outcome = 'info';
  }

  private onAction(rec: PageRecord, e: PageActionEvent): void {
    this.activate(rec.page.id);
    if (e.engine) rec.engine = e.engine;
    let verdict: Verdict = e.outcome === 'denied' ? 'denied' : e.outcome === 'rejected' ? 'rejected' : 'allowed';
    if ((e.outcome === 'ok' || e.outcome === 'error') && this.confirmedSessions.delete(e.pageId)) verdict = 'confirmed';
    let detail: string | undefined;
    if (e.valueLength !== undefined) detail = `${e.valueLength} character${e.valueLength === 1 ? '' : 's'}${e.target?.secret ? ' into a secret field' : ''} (value not shown)`;
    if (e.key) detail = `key ${clip(e.key, 30)}`;
    if (e.values) detail = `${e.values.length} option${e.values.length === 1 ? '' : 's'}`;
    if (e.scroll) detail = `${e.scroll.direction ?? 'down'}${e.scroll.amount ? ` ${e.scroll.amount}px` : ''}`;
    if (e.error) detail = (detail ? detail + '; ' : '') + clip(redact(e.error), 240);
    this.item({
      pageId: e.pageId,
      actor: 'agent',
      kind: e.kind,
      title: e.kind,
      target: e.kind === 'goto' ? clip(redactUrl(e.url), 200) : targetText(e),
      detail,
      outcome: e.outcome,
      verdict,
      durationMs: e.durationMs,
    });
    void rec.mirror.sync();
  }

  // ---------------------------------------------------------------- confirmations

  /** ConfirmHandler for the policy: asks the human in the live view; timeout denies. */
  readonly confirm: ConfirmHandler = (action: GateAction, reason: string, safety?: ConfirmationSummary) => this.ask(action, reason, safety).then((o) => o === 'approved');

  /** Ask the human in the live view and say how it ended (approved, denied, timed out, closed). */
  ask(action: GateAction, reason: string, safety?: ConfirmationSummary): Promise<ConfirmOutcome> {
    return new Promise<ConfirmOutcome>((resolve) => {
      if (this.closed) return resolve('shutdown');
      const id = randomBytes(12).toString('hex');
      const now = Date.now();
      const summary = summarizeAction(action, reason, safety);
      const timer = setTimeout(() => this.decide(id, false, 'timeout'), this.opts.confirmTimeoutMs);
      timer.unref();
      const pending: PendingConfirmation = { id, pageId: action.sessionId, summary, createdAt: now, expiresAt: now + this.opts.confirmTimeoutMs };
      this.confirmations.set(id, { ...pending, resolve, timer });
      if (this.pages.has(action.sessionId)) this.activate(action.sessionId);
      this.pendingItems.set(id, this.item({ pageId: action.sessionId, actor: 'system', kind: 'confirm', title: 'Approval requested', target: summary.headline, detail: summary.reason, outcome: 'pending' }));
      try {
        this.events.emit('pending', pending);
      } catch {
        /* observers never break the agent */
      }
    });
  }

  /** Approve or deny a pending confirmation. Returns false if it is unknown or already decided. */
  decide(id: string, approve: boolean, by: 'human' | 'timeout' | 'shutdown' = 'human'): boolean {
    const c = this.confirmations.get(id);
    if (!c) return false;
    this.confirmations.delete(id);
    clearTimeout(c.timer);
    this.settleItem(id);
    const title = approve ? 'Approved' : by === 'timeout' ? 'Timed out (denied)' : by === 'shutdown' ? 'Denied (live view closed)' : 'Denied';
    this.item({ pageId: c.pageId, actor: by === 'human' ? 'human' : 'system', kind: 'confirm', title, target: c.summary.headline, outcome: approve ? 'ok' : 'rejected' });
    c.resolve(approve ? 'approved' : by === 'human' ? 'denied' : by);
    return true;
  }

  // ---------------------------------------------------------------- hand-off

  /** HandoffHandler: shows the page for human control until Done (or timeout). */
  readonly handoff: HandoffHandler = (req: HandoffRequest) =>
    new Promise<HandoffResult>((resolve) => {
      if (this.closed) return resolve({ outcome: 'cancelled' });
      this.attachPage(req.page);
      const rec = this.pages.get(req.page.id)!;
      const now = Date.now();
      const ms = req.timeoutMs ?? this.opts.handoffTimeoutMs;
      const timer = setTimeout(() => this.finishHandoff(req.id, 'timeout'), ms);
      timer.unref();
      this.activate(req.page.id);
      void rec.mirror.sync().then(() => this.changed());
      const active: ActiveHandoff = {
        id: req.id,
        pageId: req.page.id,
        reason: clip(redact(req.reason), 300),
        url: clip(redactUrl(req.url), 200),
        startedAt: now,
        expiresAt: now + ms,
        input: rec.mirror.state.input,
      };
      this.handoffs.set(req.id, { ...active, resolve, timer });
      this.pendingItems.set(req.id, this.item({ pageId: req.page.id, actor: 'system', kind: 'handoff', title: 'Hand-off to human', target: active.url || undefined, detail: active.reason, outcome: 'pending' }));
      try {
        this.events.emit('handoff', active);
      } catch {
        /* observers never break the agent */
      }
    });

  /** End a hand-off (the human pressed Done). */
  finishHandoff(id: string, outcome: HandoffResult['outcome'] = 'done'): boolean {
    const h = this.handoffs.get(id);
    if (!h) return false;
    this.handoffs.delete(id);
    clearTimeout(h.timer);
    this.settleItem(id);
    this.item({ pageId: h.pageId, actor: outcome === 'done' ? 'human' : 'system', kind: 'handoff', title: outcome === 'done' ? 'Human finished' : `Hand-off ${outcome}`, outcome: 'info' });
    h.resolve({ outcome });
    return true;
  }

  /**
   * Forward human input to the page of an active hand-off. Typed text goes to the page and
   * nowhere else: it is not logged, not stored, not put on the timeline and not recorded.
   */
  async input(handoffId: string, ev: HumanInput): Promise<void> {
    const h = this.handoffs.get(handoffId);
    if (!h) throw new Error('no active hand-off with that id');
    const rec = this.pages.get(h.pageId);
    if (!rec) throw new Error('hand-off page is gone');
    const m = rec.mirror;
    const pageId = h.pageId;
    switch (ev.type) {
      case 'click': {
        const el = await m.describeAt(ev.x, ev.y);
        await m.input(ev);
        this.item({ pageId, actor: 'human', kind: 'click', title: 'click', target: describedText(el), outcome: 'ok' });
        this.events.emit('human', { pageId, kind: 'click', element: el });
        break;
      }
      case 'text': {
        const el = await m.describeFocused();
        await m.input(ev);
        const last = this.timeline[this.timeline.length - 1];
        const target = describedText(el);
        if (!(last && last.actor === 'human' && last.kind === 'type' && last.target === target)) {
          this.item({ pageId, actor: 'human', kind: 'type', title: 'typed', target, detail: 'value not shown or recorded', outcome: 'ok' });
        }
        this.events.emit('human', { pageId, kind: 'input', element: el });
        break;
      }
      case 'key': {
        const el = await m.describeFocused();
        await m.input(ev);
        this.item({ pageId, actor: 'human', kind: 'press', title: 'press', target: describedText(el), detail: `key ${ev.key}`, outcome: 'ok' });
        this.events.emit('human', { pageId, kind: 'key', element: el, key: ev.key });
        break;
      }
      case 'scroll':
        await m.input(ev);
        break;
    }
  }

  // ---------------------------------------------------------------- state

  private changed(): void {
    if (this.stateTimer || this.closed) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      this.events.emit('state');
    }, 40);
    this.stateTimer.unref();
  }

  get frame(): (MirrorFrame & { pageId: string }) | undefined {
    return this.lastFrame;
  }

  /** Pending confirmations (for tests and embedding). */
  pendingConfirmations(): PendingConfirmation[] {
    return [...this.confirmations.values()].map(({ resolve: _r, timer: _t, ...c }) => c);
  }

  activeHandoff(): ActiveHandoff | null {
    const h = [...this.handoffs.values()].pop();
    if (!h) return null;
    const { resolve: _r, timer: _t, ...pub } = h;
    const rec = this.pages.get(h.pageId);
    return { ...pub, input: rec?.mirror.state.input ?? false };
  }

  state(): LiveState {
    const rec = this.activePageId ? this.pages.get(this.activePageId) : undefined;
    const d = rec?.decision;
    return {
      startedAt: this.startedAt.toISOString(),
      page: rec
        ? {
            id: rec.page.id,
            url: clip(redactUrl(rec.page.url() || rec.url), 300),
            title: clip(redact(rec.title), 200),
            engine: rec.page.engine ?? rec.engine,
            decision: d
              ? {
                  engine: d.engine,
                  initial: d.initial,
                  reason: clip(redact(d.reason), 400),
                  escalations: d.escalations,
                  fromMemory: d.fromMemory,
                  attempts: d.attempts.map((a) => ({ engine: a.engine, outcome: a.outcome, ms: a.ms, ...(a.reason ? { reason: clip(redact(a.reason), 200) } : {}) })),
                }
              : undefined,
            mirror: rec.mirror.state,
          }
        : null,
      pages: [...this.pages.values()].map((p) => ({ id: p.page.id, url: clip(redactUrl(p.page.url() || p.url), 200), title: clip(redact(p.title), 120) })),
      timeline: [...this.timeline],
      audit: [...this.auditTail],
      confirmations: this.pendingConfirmations(),
      handoff: this.activeHandoff(),
      snapshot: rec?.snapshot ? { url: clip(redactUrl(rec.snapshot.url), 300), title: rec.snapshot.title, text: rec.snapshot.text, tokens: rec.snapshot.tokens, mode: rec.snapshot.mode, ts: rec.snapshot.ts } : null,
    };
  }

  /** Validate untrusted input from the UI. */
  static parseInput(raw: unknown): HumanInput | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const frac = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
    switch (r.type) {
      case 'click':
        return frac(r.x) && frac(r.y) ? { type: 'click', x: r.x as number, y: r.y as number } : null;
      case 'scroll':
        return typeof r.dy === 'number' && Number.isFinite(r.dy) ? { type: 'scroll', dy: r.dy, ...(frac(r.x) && frac(r.y) ? { x: r.x as number, y: r.y as number } : {}) } : null;
      case 'text':
        return typeof r.text === 'string' && r.text.length > 0 && r.text.length <= 1000 ? { type: 'text', text: r.text } : null;
      case 'key':
        return typeof r.key === 'string' && ALLOWED_KEYS.has(r.key) ? { type: 'key', key: r.key } : null;
      default:
        return null;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    for (const id of [...this.confirmations.keys()]) this.decide(id, false, 'shutdown');
    for (const id of [...this.handoffs.keys()]) this.finishHandoff(id, 'cancelled');
    this.closed = true;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    for (const [b, off] of this.browsers) {
      off();
      if (b.handoffHandler === this.handoff) b.handoffHandler = undefined;
    }
    this.browsers.clear();
    for (const id of [...this.pages.keys()]) this.detachPage(id);
    this.events.removeAllListeners();
  }
}
