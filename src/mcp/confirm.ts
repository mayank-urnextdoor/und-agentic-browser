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
 * Tokens come only from this server's tool results. They are bound to a fingerprint of the
 * tool name, its exact arguments, the tab, the page (origin + path) and the gated action
 * (kind, ref, target role/name, category, form destination), expire after a few minutes,
 * and are deleted on first use. Page content cannot mint or guess one.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Gate, GateAction, GateVerdict } from '../policy/gate.js';
import type { ProbeResult } from './inpage.js';

export type ConfirmCategory =
  | 'secret-input'
  | 'login-submit'
  | 'payment'
  | 'irreversible'
  | 'send-message'
  | 'file-upload'
  | 'cross-origin-form';

export const CATEGORY_LABEL: Record<ConfirmCategory, string> = {
  'secret-input': 'enter data into a secret field (password / one-time code / card)',
  'login-submit': 'submit a login form containing a password',
  payment: 'payment or purchase',
  irreversible: 'irreversible account or money action',
  'send-message': 'send or publish a message',
  'file-upload': 'upload local files to the page',
  'cross-origin-form': 'submit a form to a different origin',
};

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
  /** Run gate-free (internal probes / helpers). */
  internal?: boolean;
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

export type Elicit = (message: string) => Promise<'approved' | 'declined' | 'unsupported' | 'no-answer'>;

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
  // eslint-disable-next-line no-control-regex -- strip control characters from page text
  const one = s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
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
    beforeAction(a: GateAction): GateVerdict {
      const ctx = deps.context(a.sessionId);
      if (ctx?.internal) return { decision: 'allow' };
      const c = classify(a, ctx, deps.tabApprovals(a.sessionId));
      if (!c) return { decision: 'allow' };
      return { decision: 'needsConfirmation', reason: `${c.category}: ${c.reason}` };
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
    }),
  );
}

/** Build the human-facing summary. Labels that came from the page are quoted and marked. */
export function summarize(ctx: CallContext, a: GateAction, category: ConfirmCategory, reason: string): string {
  const lines: string[] = [];
  lines.push(`Action: ${CATEGORY_LABEL[category]}`);
  lines.push(`Why asked: ${reason.replace(/^[a-z-]+: /, '')}`);
  lines.push(`Agent tool: ${ctx.tool} (tab ${ctx.tabId})`);
  lines.push(`Page origin: ${originOf(a.pageUrl)}`);
  if (a.ref || a.target) {
    const t = a.target;
    lines.push(`Target: ${a.ref ?? ''} ${t ? `${t.role} ${quotePage(t.name)} (label from the page)` : ''}`.trim());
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
   * Called by the policy for every needsConfirmation verdict.
   * `elicit` is null when the client cannot (or must not) be asked directly.
   */
  async confirm(ctx: CallContext, a: GateAction, reason: string, elicit: Elicit | null): Promise<boolean> {
    const category = (/^([a-z-]+):/.exec(reason)?.[1] ?? 'irreversible') as ConfirmCategory;
    const fp = actionFingerprint(ctx, a, category);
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

    const summary = summarize(ctx, a, category, reason);
    if (elicit) {
      const answer = await elicit(
        `The AI agent wants to perform an action that needs your approval.\n\n${summary}\n\nApprove only if you asked for this.`,
      );
      if (answer === 'approved') return grant();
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
