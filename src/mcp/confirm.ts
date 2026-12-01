/**
 * Human confirmation for the MCP server.
 *
 * The MCP gate decides which actions need a human (secret entry, login submit, payment /
 * purchase, irreversible actions, sending messages, file upload, cross-origin form
 * submission). When it says `needsConfirmation`, the policy calls `ConfirmBroker.confirm`:
 *
 *  1. a valid `confirm_token` from the user-approved retry → approve (single use);
 *  2. otherwise, if the client supports elicitation → ask the human directly with a
 *     summary built by this server (never by the page) and approve only on an explicit yes;
 *  3. otherwise → mint a random token bound to this exact action and return a structured
 *     "confirmation required" result; the model must ask the user and retry with it.
 *
 * The MCP gate runs first; when it has nothing to say, the library's default
 * `sensitiveActionGate()` (consent, downloads, clipboard, payment-provider frames...) is
 * consulted as a fallback, so there is still exactly one gate verdict per action. The
 * Policy combines that verdict with its own rules (task scope, taint, Rule of Two) and calls
 * the confirm handler once with a `ConfirmationSummary`; the broker turns that into one
 * elicitation or one token, so nothing is asked twice.
 *
 * Tokens come only from this server's tool results. They are bound to a fingerprint of the
 * tool name, its exact arguments, the tab, the page (origin + path) and the gated action
 * (kind, ref, target role/name, category, form destination), expire after a few minutes,
 * and are deleted on first use. Page content cannot mint or guess one.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { ConfirmationSummary, Gate, GateAction, GateVerdict } from '../policy/gate.js';
import type { ProbeResult } from './inpage.js';

export type ConfirmCategory =
  | 'secret-input'
  | 'login-submit'
  | 'payment'
  | 'irreversible'
  | 'send-message'
  | 'file-upload'
  | 'cross-origin-form'
  /** The library's default sensitive-action gate (consent, download, clipboard, ...). */
  | 'sensitive'
  /** Task write scope (state change outside the declared write origins). */
  | 'write-scope'
  /** Data read on one site would be sent to another (taint). */
  | 'exfiltration'
  /** Untrusted input + sensitive access + an external action (Rule of Two). */
  | 'rule-of-two';

export const CATEGORY_LABEL: Record<ConfirmCategory, string> = {
  'secret-input': 'enter data into a secret field (password / one-time code / card)',
  'login-submit': 'submit a login form (password or one-time code)',
  payment: 'payment or purchase',
  irreversible: 'irreversible account or money action',
  'send-message': 'send or publish a message',
  'file-upload': 'upload local files to the page',
  'cross-origin-form': 'submit a form to a different origin',
  sensitive: 'sensitive action (consent, download, clipboard or similar)',
  'write-scope': "change state outside the task's write scope",
  exfiltration: 'send data read on one site to another site',
  'rule-of-two': 'act externally after reading untrusted content with sensitive access (Rule of Two)',
};

/**
 * Fixed "Why asked" text per category. Gate reasons can quote page labels ("Pay now" looks like
 * a payment), so they are never shown on this line: page-derived labels only appear quoted on
 * the Target line, marked as coming from the page.
 */
export const CATEGORY_WHY: Record<ConfirmCategory, string> = {
  'secret-input': 'the target is a password, one-time code or card field',
  'login-submit': 'the form being submitted has a password or one-time code field',
  payment: 'the target label looks like a payment or purchase',
  irreversible: 'the target label looks like an irreversible account or money action',
  'send-message': 'the target label looks like it sends or publishes a message',
  'file-upload': 'local files would be read and attached to the page',
  'cross-origin-form': "the form submits to an origin other than the page's",
  sensitive: 'the default sensitive-action gate asked (consent, download, clipboard, payment frame or similar)',
  'write-scope': "the action changes state outside the task's write scope",
  exfiltration: 'data read on one site appears in what would be sent to another site',
  'rule-of-two': 'the session read untrusted content, has sensitive access, and this action acts externally',
};

/** Map Policy rule ids (ConfirmationSummary.rules) to a broker category when the MCP gate did not ask. */
function categoryFromRules(rules: readonly string[]): ConfirmCategory {
  if (rules.includes('taint')) return 'exfiltration';
  if (rules.includes('rule-of-two')) return 'rule-of-two';
  if (rules.includes('secret-target')) return 'secret-input';
  if (rules.includes('cross-origin-post')) return 'cross-origin-form';
  if (rules.includes('write-scope')) return 'write-scope';
  return 'sensitive';
}

const PAYMENT_RE =
  /\b(pay|pay now|buy|buy now|purchase|checkout|check out|place (?:\w+ )?order|confirm (?:order|payment|purchase|booking)|complete (?:order|purchase|payment|booking)|submit payment|subscribe|donate|book now|add to cart and pay)\b/i;
const IRREVERSIBLE_RE =
  /\b(delete|remove account|close account|deactivate|cancel (?:subscription|account|order|membership)|transfer|send money|withdraw|unsubscribe|erase|wipe)\b/i;
const SEND_RE = /\b(send|post|publish|reply|tweet|share|comment|submit (?:message|comment|review|post|feedback)|message)\b/i;
const BUTTONISH = new Set(['button', 'menuitem']);

/** Per-tool-call context the tool layer gives the gate and the broker. */
export interface CallContext {
  tool: string;
  tabId: number;
  /** Fingerprint of tool name + exact args (minus confirm_token) + tab. */
  callFp: string;
  /** Token supplied by the model on this call, if any. */
  token?: string;
  /** A login form submit let through as the continuation of an approved secret entry: its own submission request. */
  loginSubmit?: { url: string; method: string };
  /** Probe of the element about to be clicked / pressed. */
  probe?: ProbeResult | null;
  /** Digest of the value being typed (binds tokens to the exact value). */
  valueDigest?: string;
  /** Masked description of the data for the summary. */
  dataSummary?: string;
  /** Forced confirmation (e.g. file upload). */
  require?: { category: ConfirmCategory; reason: string; detail?: string };
  /** Approvals already granted during this call (fingerprints). */
  approved: Set<string>;
  /** Outcome bookkeeping for the tool layer. */
  declined?: string;
  issued?: IssuedToken;
  tokenRejected?: string;
  /** Origins where the human approved secret entry during this call. */
  secretOrigins: Set<string>;
}

export interface IssuedToken {
  token: string;
  expiresAt: number;
  summary: string;
  categories: ConfirmCategory[];
}

interface StoredToken {
  callFp: string;
  fps: Set<string>;
  expiresAt: number;
  summary: string;
  categories: ConfirmCategory[];
  secretOrigins: string[];
}

/** What is being confirmed (for channels that build their own summary, e.g. the live view). */
export interface ElicitDetail {
  action: GateAction;
  reason: string;
  safety?: ConfirmationSummary;
}

/**
 * Ask a human. `unsupported` falls back to a confirm token; `deferred` means the channel exists
 * but nobody is there to answer right now (the action is refused, no token is issued).
 */
export type Elicit = (message: string, detail?: ElicitDetail) => Promise<'approved' | 'declined' | 'unsupported' | 'no-answer' | 'deferred'>;

export function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export function callFingerprint(tool: string, tabId: number, args: Record<string, unknown>): string {
  const { confirm_token: _t, ...rest } = args;
  return sha(`${tool}\n${tabId}\n${canonical(rest)}`);
}

function originOf(u: string): string {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.origin : x.protocol;
  } catch {
    return '(none)';
  }
}

function pathOf(u: string): string {
  try {
    const x = new URL(u);
    return x.origin + x.pathname;
  } catch {
    return u;
  }
}

/** Page-provided text, made safe for a one-line trusted summary. */
export function quotePage(s: string | undefined, max = 80): string {
  if (!s) return '(no label)';
  // Control, format (bidi / zero-width) and line/paragraph separator characters: none may
  // break the quoted value onto a fake line of its own.
  const one = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return JSON.stringify(one.length > max ? one.slice(0, max - 1) + '…' : one);
}

function mask(len: number): string {
  return `•••••• (${len} chars, hidden)`;
}

/** Tracks per-tab approvals that outlive one call (secret entry approved for an origin). */
export interface TabApprovals {
  secretOrigins: Set<string>;
}

export interface GateDeps {
  context(sessionId: string): CallContext | undefined;
  tabApprovals(sessionId: string): TabApprovals | undefined;
  /** Consulted when the MCP classification finds nothing (default: none). */
  fallback?: Gate;
}

/** Classify an action. Returns the category (and reason) or null when no human is needed. */
export function classify(a: GateAction, ctx: CallContext | undefined, approvals: TabApprovals | undefined): { category: ConfirmCategory; reason: string } | null {
  if (ctx?.require) return { category: ctx.require.category, reason: ctx.require.reason };
  const pageOrigin = originOf(a.pageUrl);
  const name = a.target?.name ?? '';
  if ((a.kind === 'fill' || a.kind === 'type') && a.target?.secret) {
    return { category: 'secret-input', reason: `entering data into a secret field (${name || a.target.role})` };
  }
  if (a.kind === 'click' || a.kind === 'press') {
    const probe = ctx?.probe;
    if (probe?.submits && probe.form) {
      const dest = originOf(probe.form.action);
      if (dest !== pageOrigin) return { category: 'cross-origin-form', reason: `form submits to ${dest}, not to the page's origin ${pageOrigin}` };
      if (probe.form.hasFilledSecret && !approvals?.secretOrigins.has(pageOrigin) && !ctx?.secretOrigins.has(pageOrigin)) {
        return { category: 'login-submit', reason: 'submitting a form that contains a filled password / secret field' };
      }
    }
    if (a.kind === 'click' && name) {
      if (PAYMENT_RE.test(name)) return { category: 'payment', reason: `"${name.slice(0, 60)}" looks like a payment or purchase` };
      if (IRREVERSIBLE_RE.test(name)) return { category: 'irreversible', reason: `"${name.slice(0, 60)}" looks irreversible` };
      const role = a.target?.role ?? '';
      const submitInput = a.target?.tag === 'input' && (a.target.inputType === 'submit' || a.target.inputType === 'button');
      if ((BUTTONISH.has(role) || submitInput) && SEND_RE.test(name)) return { category: 'send-message', reason: `"${name.slice(0, 60)}" looks like it sends or publishes a message` };
    }
  }
  return null;
}

export function mcpGate(deps: GateDeps): Gate {
  return {
    beforeAction(a: GateAction): GateVerdict | Promise<GateVerdict> {
      const ctx = deps.context(a.sessionId);
      const approvals = deps.tabApprovals(a.sessionId);
      const c = classify(a, ctx, approvals);
      if (c) return { decision: 'needsConfirmation', reason: `${c.category}: ${c.reason}` };
      if (!deps.fallback) return { decision: 'allow' };
      return Promise.resolve(deps.fallback.beforeAction(a)).then((v): GateVerdict => {
        if (v.decision !== 'needsConfirmation') return v;
        // A login form whose secret entry the human already approved on this origin is not asked again.
        const f = a.target?.form;
        const origin = originOf(a.pageUrl);
        if (a.target?.submits && f && (f.hasPassword || f.hasOtp) && (approvals?.secretOrigins.has(origin) || ctx?.secretOrigins.has(origin))) return { decision: 'allow' };
        // Secret entry is the MCP gate's job (it classifies it as secret-input first).
        if ((a.kind === 'fill' || a.kind === 'type') && a.target?.secret) return { decision: 'allow' };
        // Submitting a login form (password / one-time code field, even an empty one) is a login submit.
        if (a.target?.submits && f && (f.hasPassword || f.hasOtp)) return { decision: 'needsConfirmation', reason: `login-submit: submitting a login form (${f.hasPassword ? 'password' : 'one-time code'} field)` };
        return { decision: 'needsConfirmation', reason: `sensitive: ${v.reason}` };
      });
    },
  };
}

function actionFingerprint(ctx: CallContext, a: GateAction, category: ConfirmCategory): string {
  return sha(
    canonical({
      call: ctx.callFp,
      page: pathOf(a.pageUrl),
      kind: a.kind,
      ref: a.ref,
      key: a.key,
      role: a.target?.role,
      name: a.target?.name,
      category,
      value: ctx.valueDigest,
      len: a.valueLength,
      form: ctx.probe?.form ? `${ctx.probe.form.method} ${ctx.probe.form.action}` : undefined,
      detail: ctx.require?.detail,
      url: a.url,
      method: a.method,
      secretRef: a.secretRef,
    }),
  );
}

/** Safety-layer details (destination, data, rule reasons) from the Policy's summary, sanitised for the trusted summary. */
function safetyLines(s: ConfirmationSummary, gateCategory: boolean): string[] {
  const lines: string[] = [];
  if (s.destination) lines.push(`Destination: ${quotePage(s.destination, 200)}${s.method ? ` (${s.method})` : ''}`);
  for (const d of s.data.slice(0, 12)) lines.push(`Data: ${quotePage(d.field, 40)} = ${d.masked ? d.value : quotePage(d.value, 80)}`);
  // The gate's own reason is already shown by the MCP summary; list the other policy rules.
  const rest = s.rules.filter((r) => !(gateCategory && r === 'gate'));
  if (rest.length) {
    lines.push(`Safety rules: ${rest.join(', ')}`);
    s.reasons.forEach((r, i) => {
      if (!gateCategory || s.rules[i] !== 'gate') lines.push(`  - ${quotePage(r, 240)}`);
    });
  }
  return lines;
}

/** Build the human-facing summary. Labels that came from the page are quoted and marked. */
export function summarize(ctx: CallContext, a: GateAction, category: ConfirmCategory, reason: string): string {
  const lines: string[] = [];
  lines.push(`Action: ${CATEGORY_LABEL[category]}`);
  void reason; // page-derived (see CATEGORY_WHY); the policy's own reasons are listed quoted below
  lines.push(`Why asked: ${CATEGORY_WHY[category]}`);
  lines.push(`Agent tool: ${ctx.tool} (tab ${ctx.tabId})`);
  lines.push(`Page origin: ${originOf(a.pageUrl)}`);
  if (a.ref || a.target) {
    const t = a.target;
    lines.push(`Target: ${a.ref ?? ''} ${t ? `${quotePage(t.role, 30)} ${quotePage(t.name)} (from page)` : ''}`.trim());
  }
  if (a.key) lines.push(`Key: ${a.key}`);
  if (ctx.dataSummary) lines.push(`Data: ${ctx.dataSummary}`);
  else if (category === 'secret-input' && a.valueLength !== undefined) lines.push(`Data: ${mask(a.valueLength)}`);
  const form = ctx.probe?.form;
  if (form && ctx.probe?.submits) {
    const dest = originOf(form.action);
    lines.push(`Form sends to: ${dest} (${form.method.toUpperCase()})${dest !== originOf(a.pageUrl) ? '  <-- DIFFERENT ORIGIN from the page' : ''}`);
    if (form.fields.length) {
      lines.push('Form data:');
      for (const f of form.fields.slice(0, 12)) {
        lines.push(`  - ${quotePage(f.name, 40)}: ${f.secret ? mask(f.length) : quotePage(f.value ?? '', 60)}`);
      }
      if (form.fields.length > 12) lines.push(`  - ... ${form.fields.length - 12} more field(s)`);
    }
  }
  if (ctx.require?.detail) lines.push(ctx.require.detail);
  return lines.join('\n');
}

export class ConfirmBroker {
  private readonly tokens = new Map<string, StoredToken>();
  private readonly ttlMs: number;

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
  }

  private sweep(now: number): void {
    for (const [k, v] of this.tokens) if (v.expiresAt <= now) this.tokens.delete(k);
  }

  /** Number of live tokens (tests). */
  get size(): number {
    this.sweep(Date.now());
    return this.tokens.size;
  }

  /**
   * Called by the policy (as its ConfirmHandler) whenever an action or request needs a human.
   * `elicit` is null when the client cannot (or must not) be asked directly. `safety` is the
   * Policy's summary (exact destination and data, secrets masked, every rule that asked).
   */
  async confirm(ctx: CallContext, a: GateAction, reason: string, elicit: Elicit | null, safety?: ConfirmationSummary): Promise<boolean> {
    const prefixed = /^([a-z-]+):/.exec(reason)?.[1];
    const gateCategory = !!prefixed && prefixed in CATEGORY_LABEL;
    const category: ConfirmCategory = gateCategory ? (prefixed as ConfirmCategory) : safety ? categoryFromRules(safety.rules) : 'irreversible';
    const fp = sha(`${actionFingerprint(ctx, a, category)}\n${safety ? [...safety.rules].sort().join(',') : ''}`);
    const pageOrigin = originOf(a.pageUrl);
    const grant = () => {
      ctx.approved.add(fp);
      if (category === 'secret-input') ctx.secretOrigins.add(pageOrigin);
      return true;
    };
    if (ctx.approved.has(fp)) return true;
    const now = Date.now();
    this.sweep(now);

    if (ctx.token) {
      const stored = this.tokens.get(sha(ctx.token));
      if (stored && stored.callFp === ctx.callFp && stored.fps.has(fp)) {
        // Single use: the token is gone after this call; its approvals live for this call only.
        this.tokens.delete(sha(ctx.token));
        for (const f of stored.fps) ctx.approved.add(f);
        for (const o of stored.secretOrigins) ctx.secretOrigins.add(o);
        ctx.token = undefined;
        return grant();
      }
      ctx.tokenRejected = stored
        ? 'confirm_token does not match this exact action (arguments, page or target changed).'
        : 'confirm_token is unknown, expired or already used.';
      ctx.token = undefined;
      // Fall through: ask again (elicitation or a fresh token).
    }

    let summary = summarize(ctx, a, category, gateCategory ? reason : (safety?.reasons[0] ?? reason));
    if (safety) {
      // The MCP summary already lists the data when it printed a Data / Form data block.
      const hasData = /\n(Data: |Form data:)/.test(summary);
      const extra = safetyLines(hasData ? { ...safety, data: [] } : safety, gateCategory);
      if (extra.length) summary += `\n${extra.join('\n')}`;
    }
    if (elicit) {
      const answer = await elicit(
        `The AI agent wants to perform an action that needs your approval.\n\n${summary}\n\nApprove only if you asked for this.`,
        { action: a, reason, safety },
      );
      if (answer === 'approved') return grant();
      if (answer === 'deferred') return false;
      if (answer === 'declined' || answer === 'no-answer') {
        ctx.declined = answer === 'declined' ? 'The user declined this action.' : 'No answer from the user before the confirmation timed out.';
        return false;
      }
      // 'unsupported' → token flow
    }

    const token = `uct_${randomBytes(18).toString('base64url')}`;
    const fps = new Set([...ctx.approved, fp]);
    const categories = [...new Set([...(ctx.issued?.categories ?? []), category])];
    const fullSummary = ctx.issued ? `${ctx.issued.summary}\n---\n${summary}` : summary;
    this.tokens.set(sha(token), {
      callFp: ctx.callFp,
      fps,
      expiresAt: now + this.ttlMs,
      summary: fullSummary,
      categories,
      secretOrigins: [...ctx.secretOrigins, ...(category === 'secret-input' ? [pageOrigin] : [])],
    });
    ctx.issued = { token, expiresAt: now + this.ttlMs, summary: fullSummary, categories };
    return false;
  }
}
