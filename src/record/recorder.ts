/**
 * Recorder: turns a page's agent actions (and, with a live view, human input) into a
 * portable flow. Attach before the session starts:
 *
 *   const rec = new Recorder(page, { name: 'login' });
 *   ... agent works ...
 *   fs.writeFileSync('login.flow.json', JSON.stringify(rec.flow(), null, 2));
 *
 * What is recorded: navigations, clicks, fills, selects, key presses and scrolls that
 * succeeded, with an ordered locator list per element (CSS candidates verified unique at
 * record time, role + name, text, structural path), plus text assertions derived from the
 * snapshots the agent took after acting. Values are stored as `{{variables}}`; values for
 * secret fields and anything a human typed are never recorded.
 */
import type { PageActionEvent, PageHandoffEvent, UndPage } from '../browser.js';
import type { Snapshot } from '../snapshot/types.js';
import type { DescribedElement, ElementDescriptor } from './describe.js';
import { describeRefExpression } from './describe.js';
import type { Flow, FlowStep, FlowTarget, FlowVariable, SimpleFlowStep } from './flow.js';
import { FLOW_VERSION, varName } from './flow.js';
import type { RefEntry } from './locators.js';
import { buildTarget, refEntries, textEntries } from './locators.js';

/** Human input observed by the live view during a hand-off. Never carries typed text. */
export interface HumanActionEvent {
  pageId: string;
  kind: 'click' | 'input' | 'key';
  element: DescribedElement | null;
  /** For `key`: the key name (Enter, Escape, ArrowDown...). */
  key?: string;
}

export interface HumanEventSource {
  on(event: 'human', fn: (e: HumanActionEvent) => void): unknown;
  off(event: 'human', fn: (e: HumanActionEvent) => void): unknown;
}

export interface RecorderOptions {
  name?: string;
  /**
   * Where human actions go. `handoff` (default): one `handoff` step per hand-off, with the
   * human's actions attached for reference (replay pauses for a human there). `inline`: the
   * human's actions become ordinary steps (recording sessions driven by a person).
   */
  humanSteps?: 'handoff' | 'inline';
  /** Derive `assert` steps from snapshots taken after actions. Default true. */
  assertions?: boolean;
  /** Live view (or any source) of human input events. */
  human?: HumanEventSource;
}

const SKIP_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta']);

/** Variable names for well-known `autocomplete` tokens. */
const AUTOCOMPLETE_VARS: Record<string, string> = {
  username: 'username',
  email: 'email',
  'current-password': 'password',
  'new-password': 'new_password',
  'one-time-code': 'otp',
  'cc-number': 'card_number',
  'cc-csc': 'card_cvc',
  'cc-exp': 'card_expiry',
  'cc-name': 'card_name',
  tel: 'phone',
  name: 'name',
  'given-name': 'first_name',
  'family-name': 'last_name',
  'street-address': 'address',
  'postal-code': 'postal_code',
  country: 'country',
  organization: 'organization',
};

const GENERATED_ID = /\d{3,}|^(ember|react|radix|headlessui|mui|:r)/i;

/**
 * The label a recorded value's variable is named after: the field's accessible name (its
 * label, as a person reads it), else a known `autocomplete` token, the `name` / `id`
 * attribute, the placeholder, the input type (password, email), and only then its role, so
 * an unlabelled `<input id="password" type="password">` gives `password`, not `textbox`.
 */
export function variableLabel(t: FlowTarget, d: ElementDescriptor | null | undefined): string | undefined {
  if (t.name) return t.name;
  if (d?.label) return d.label;
  const ac = d?.autocomplete?.split(/\s+/).pop();
  if (ac && AUTOCOMPLETE_VARS[ac]) return AUTOCOMPLETE_VARS[ac];
  if (d?.nameAttr) return d.nameAttr;
  if (d?.id && !GENERATED_ID.test(d.id)) return d.id;
  if (d?.placeholder) return d.placeholder;
  if (d?.type === 'password' || d?.type === 'email' || d?.type === 'tel' || d?.type === 'search') return d.type;
  return t.role;
}

export class Recorder {
  readonly page: UndPage;
  private readonly opts: Required<Omit<RecorderOptions, 'human'>> & { human?: HumanEventSource };
  private readonly steps: FlowStep[] = [];
  private readonly vars: Record<string, FlowVariable> = {};
  /** Variable name -> the element it was recorded for (one variable per field). */
  private readonly varTargets = new Map<string, string>();
  /** Descriptor of the element of the latest `target()` call. */
  private lastDescriptor: ElementDescriptor | null = null;
  private readonly pending = new Map<string, ElementDescriptor | null>();
  private entries: RefEntry[] = [];
  private prevTexts: Set<string> | undefined;
  private actedSinceSnapshot = false;
  private handoff: { reason: string; steps: SimpleFlowStep[] } | undefined;
  private lastHumanInput: { key: string; step: Extract<FlowStep, { type: 'fill' }> } | undefined;
  private engine: string | undefined;
  private readonly unsubs: (() => void)[] = [];
  private stopped = false;

  constructor(page: UndPage, opts: RecorderOptions = {}) {
    this.page = page;
    this.opts = { name: opts.name ?? 'recorded flow', humanSteps: opts.humanSteps ?? 'handoff', assertions: opts.assertions ?? true, human: opts.human };
    this.unsubs.push(
      page.onBeforeAction(async (ctx) => {
        const key = ctx.ref ?? ctx.selector;
        if (!key) return;
        let d: ElementDescriptor | null = null;
        if (ctx.session.capabilities.js) {
          try {
            if (ctx.ref && /^e\d+$/.test(ctx.ref)) {
              // The ref table lives with the snapshot agent (isolated world on Chromium).
              const expr = describeRefExpression(ctx.ref);
              const out = ctx.session.evaluateAgentWorld ? await ctx.session.evaluateAgentWorld(expr) : await ctx.session.evaluate(expr);
              d = (out as DescribedElement | null)?.descriptor ?? null;
            }
          } catch {
            d = null;
          }
        }
        this.pending.set(key, d);
      }),
    );
    const onAction = (e: PageActionEvent) => this.onAction(e);
    const onSnapshot = (s: Snapshot) => this.onSnapshot(s);
    const onHandoff = (e: PageHandoffEvent) => this.onHandoff(e);
    page.events.on('action', onAction);
    page.events.on('snapshot', onSnapshot);
    page.events.on('handoff', onHandoff);
    this.unsubs.push(() => {
      page.events.off('action', onAction);
      page.events.off('snapshot', onSnapshot);
      page.events.off('handoff', onHandoff);
    });
    if (opts.human) {
      const onHuman = (e: HumanActionEvent) => {
        if (e.pageId === page.id) this.onHuman(e);
      };
      opts.human.on('human', onHuman);
      this.unsubs.push(() => opts.human!.off('human', onHuman));
    }
  }

  /** Stop listening. The flow stays available. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const u of this.unsubs) u();
  }

  /** Add an explicit assertion step (visible text). */
  assertText(text: string): void {
    this.push({ type: 'assert', text });
  }

  /** Add an explicit wait step. */
  wait(ms: number): void {
    this.push({ type: 'wait', ms });
  }

  /** The recorded flow (a copy). */
  flow(): Flow {
    const steps = structuredClone(this.steps);
    if (this.handoff && this.opts.humanSteps === 'handoff') steps.push({ type: 'handoff', reason: this.handoff.reason, humanSteps: structuredClone(this.handoff.steps) });
    const flow: Flow = { version: FLOW_VERSION, name: this.opts.name, createdAt: new Date().toISOString(), vars: structuredClone(this.vars), steps };
    if (this.engine) flow.engine = this.engine;
    return flow;
  }

  // ---------------------------------------------------------------- internals

  private push(step: SimpleFlowStep): void {
    if (this.handoff && this.opts.humanSteps === 'handoff' && step.type !== 'assert') {
      this.handoff.steps.push(step);
      return;
    }
    this.steps.push(step);
  }

  private addVar(label: string | undefined, def: FlowVariable, target: FlowTarget): string {
    const base = varName(label);
    const key = JSON.stringify(target.locators[0] ?? target.description);
    let name = base;
    // Reuse a variable only for the same field with the same kind of value (a field filled twice).
    for (let i = 2; this.vars[name] && (this.vars[name]!.default !== def.default || this.vars[name]!.secret !== def.secret || this.varTargets.get(name) !== key); i++) name = `${base}_${i}`;
    this.vars[name] = def;
    this.varTargets.set(name, key);
    return name;
  }

  private target(e: PageActionEvent): FlowTarget {
    const key = e.ref ?? e.selector ?? '';
    const d = this.pending.get(key) ?? null;
    this.pending.delete(key);
    this.lastDescriptor = d;
    const t = buildTarget({ info: e.target, descriptor: d, entries: this.entries, ref: e.ref });
    if (!t.locators.length && e.selector) t.locators.push({ kind: 'css', selector: e.selector });
    return t;
  }

  private onAction(e: PageActionEvent): void {
    if (e.outcome !== 'ok') return;
    if (e.engine && e.engine !== 'lite') this.engine = e.engine;
    const actor = 'agent' as const;
    switch (e.kind) {
      case 'goto':
        this.push({ type: 'goto', url: e.url, actor });
        break;
      case 'click':
        this.push({ type: 'click', target: this.target(e), actor });
        break;
      case 'fill':
      case 'type': {
        const t = this.target(e);
        const d = this.lastDescriptor;
        // Secret fields (password, OTP digit boxes, card numbers) never get a recorded default.
        const secret = e.target?.secret === true || d?.secret === true || e.value === undefined;
        const name = this.addVar(variableLabel(t, d), secret ? { secret: true } : { default: e.value }, t);
        this.push({ type: e.kind, target: t, value: `{{${name}}}`, actor });
        break;
      }
      case 'select':
        this.push({ type: 'select', target: this.target(e), values: e.values ?? [], actor });
        break;
      case 'press': {
        const step: SimpleFlowStep = { type: 'press', key: e.key ?? 'Enter', actor };
        if (e.ref || e.selector) step.target = this.target(e);
        this.push(step);
        break;
      }
      case 'scroll':
        if (!e.ref && !e.selector) this.push({ type: 'scroll', direction: e.scroll?.direction, amount: e.scroll?.amount, actor });
        break;
      default:
        return;
    }
    this.actedSinceSnapshot = true;
  }

  private onSnapshot(s: Snapshot): void {
    if (s.mode === 'diff') return;
    this.entries = refEntries(s);
    if (!this.opts.assertions) return;
    const texts = textEntries(s);
    const set = new Set(texts.map((t) => t.text));
    if (this.prevTexts && this.actedSinceSnapshot) {
      const fresh = texts.filter((t) => !this.prevTexts!.has(t.text) && t.text.length >= 4 && t.text.length <= 120 && !/^[\d\s.,:/-]+$/.test(t.text) && !t.text.includes('[REDACTED]'));
      const rank = (r: string) => (r === 'status' || r === 'alert' ? 0 : r === 'heading' ? 1 : 2);
      fresh.sort((a, b) => rank(a.role) - rank(b.role));
      for (const t of fresh.slice(0, 1)) {
        this.steps.push(t.frame !== undefined ? { type: 'assert', text: t.text, frame: { title: t.frame } } : { type: 'assert', text: t.text });
      }
    }
    this.prevTexts = set;
    this.actedSinceSnapshot = false;
  }

  private onHandoff(e: PageHandoffEvent): void {
    if (this.opts.humanSteps === 'inline') return;
    if (e.phase === 'start') this.handoff = { reason: e.reason, steps: [] };
    else if (this.handoff) {
      this.steps.push({ type: 'handoff', reason: this.handoff.reason, humanSteps: this.handoff.steps });
      this.handoff = undefined;
    }
    this.lastHumanInput = undefined;
  }

  private humanTarget(el: DescribedElement | null): FlowTarget | null {
    if (!el || el.iframe || (!el.descriptor && !el.info)) return null;
    return buildTarget({ info: el.info, descriptor: el.descriptor, entries: this.entries, ref: el.info?.ref });
  }

  private onHuman(e: HumanActionEvent): void {
    const actor = 'human' as const;
    const t = this.humanTarget(e.element);
    if (e.kind === 'click') {
      this.lastHumanInput = undefined;
      if (t) this.push({ type: 'click', target: t, actor });
      else this.push({ type: 'wait', ms: 0, note: 'human clicked something that could not be described (inside an iframe or canvas)' });
    } else if (e.kind === 'input') {
      if (!t) return;
      const key = JSON.stringify(t.locators[0] ?? t.description);
      if (this.lastHumanInput?.key === key) return; // same field, keep one fill step
      // Human-typed values are never recorded: the value becomes a required variable.
      const secret = e.element?.descriptor?.secret === true || e.element?.info?.secret === true;
      const name = this.addVar(variableLabel(t, e.element?.descriptor), secret ? { secret: true, description: 'typed by a human; never recorded' } : { description: 'typed by a human; value not recorded' }, t);
      const step: Extract<FlowStep, { type: 'fill' }> = { type: 'fill', target: t, value: `{{${name}}}`, actor };
      this.lastHumanInput = { key, step };
      this.push(step);
    } else if (e.kind === 'key' && e.key && !SKIP_KEYS.has(e.key)) {
      this.lastHumanInput = undefined;
      const step: SimpleFlowStep = { type: 'press', key: e.key, actor };
      if (t) step.target = t;
      this.push(step);
    }
    this.actedSinceSnapshot = true;
  }
}
