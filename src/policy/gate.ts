/**
 * The Gate is the single choke point every page action passes through before it runs.
 * `Policy.authorize` combines the hard rules (scope, secrets, taint, Rule of Two) with the
 * gate's verdict and asks the `confirm` handler once, with a summary of exactly what would
 * happen. The default gate is `sensitiveActionGate()`: confirmation before credentials,
 * payments, uploads, downloads, messages/posts, consent dialogs and cross-origin forms.
 */
import type { RefInfo } from '../snapshot/types.js';
import type { AuditEntry } from './audit.js';
import { exactOrigin, matchesAnyOrigin, originOf } from './origin.js';

export type ActionKind =
  | 'goto'
  | 'click'
  | 'fill'
  | 'type'
  | 'press'
  | 'select'
  | 'scroll'
  | 'evaluate'
  | 'screenshot'
  | 'pdf'
  | 'setCookies'
  | 'snapshot'
  | 'content'
  /** A network request the page made (checked at the network layer). */
  | 'request'
  | 'download'
  | 'upload'
  /** Pointer hover over an element (no state change by itself). */
  | 'hover'
  | 'clipboard';

/** Actions that can change state on a site (subject to write-origin rules). */
export const WRITE_ACTIONS: ReadonlySet<ActionKind> = new Set<ActionKind>(['click', 'fill', 'type', 'press', 'select', 'evaluate', 'setCookies', 'upload']);

/** The form an element belongs to (from the live DOM at action time). */
export interface FormContext {
  /** Absolute submission URL (form action, or the page URL). */
  action: string;
  method: string;
  hasPassword: boolean;
  hasOtp: boolean;
  hasCard: boolean;
  hasFile: boolean;
  hasTextarea: boolean;
  fields: number;
  /** What the form would send: field name + current value (secret fields have an empty value and `secret: true`). */
  data?: { name: string; value: string; secret: boolean }[];
}

/** What an action targets: the ref info plus live context gathered right before acting. */
export interface ActionTarget extends RefInfo {
  form?: FormContext;
  /** Activating this element submits its form. */
  submits?: boolean;
  /** Pressing Enter in this field submits its form (implicit submission). */
  implicitSubmit?: boolean;
  /** `<a download>` */
  download?: boolean;
  /** Inside a dialog / modal. */
  inDialog?: boolean;
  /** Origins of iframes on the page (used to spot payment provider frames). */
  frameOrigins?: string[];
}

export interface GateAction {
  kind: ActionKind;
  sessionId: string;
  /** URL of the page the action happens on (empty before the first navigation). */
  pageUrl: string;
  engine?: string;
  /** Target URL for `goto`, or the request URL for `request` / `download`. */
  url?: string;
  /** HTTP method for `request`. */
  method?: string;
  /** Where data would go if this action runs (form action, link target, request URL). */
  destination?: string;
  ref?: string;
  selector?: string;
  key?: string;
  /** Length of the value being typed/filled. The value itself is never passed to gates. */
  valueLength?: number;
  /** Name of the vault secret being typed (`secret:name`), never its value. */
  secretRef?: string;
  /** What the ref points at, from the live DOM (role, name, secret flag, form context...). */
  target?: ActionTarget;
}

export type GateVerdict =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string }
  | { decision: 'needsConfirmation'; reason: string };

export interface Gate {
  beforeAction(action: GateAction): GateVerdict | Promise<GateVerdict>;
}

/** One line of data the action would send, as shown to the human (secrets masked). */
export interface ConfirmationData {
  field: string;
  value: string;
  masked: boolean;
}

/** Everything a human needs to approve or reject an action. */
export interface ConfirmationSummary {
  action: ActionKind;
  page: string;
  destination?: string;
  method?: string;
  target?: string;
  data: ConfirmationData[];
  /** Rule ids that asked for confirmation (`gate`, `write-scope`, `taint`, `rule-of-two`, ...). */
  rules: string[];
  reasons: string[];
  /** Plain-text rendering for terminals, MCP elicitation and live-view dialogs. */
  text: string;
}

/**
 * Called when an action needs a human. Return (or resolve) `true` to proceed. The summary
 * shows the exact data and destination with secrets masked. MCP servers wire this to
 * elicitation; live view wires it to a dialog; batch jobs use `autoDeny`, unattended replays
 * of known flows use `approveWithin`.
 */
export type ConfirmHandler = (action: GateAction, reason: string, summary: ConfirmationSummary) => ConfirmAnswer | Promise<ConfirmAnswer>;

/**
 * A ConfirmHandler's answer. `true`: a person approved. `'auto'`: approved by a rule without
 * asking anyone (`approveWithin`, a continuation of an earlier approval): the action runs, but
 * unlike a person's approval it never pre-approves the requests the action then causes (each
 * of those is checked, and if needed confirmed, on its own). Anything else: rejected.
 */
export type ConfirmAnswer = boolean | 'auto';

export interface ApproveWithinOptions {
  /**
   * Origins the pre-approval covers: `https://app.example.com`, `https://*.example.com`,
   * `http://localhost:3000`. Each is exact: scheme, host and port must all match (a missing
   * port is the scheme's default; a missing scheme means https). An action is approved only
   * if the page it happens on AND its destination (form action, link, request URL) are all
   * inside them.
   */
  origins: string[];
  /** Action kinds covered. Default: every kind except `upload`, `download` and `clipboard`. */
  kinds?: ActionKind[];
  /**
   * Confirmation rules covered. Default `['gate', 'rule-of-two']`: the sensitive-action gate
   * (password / OTP forms, risky buttons) and the Rule of Two. Exfiltration (`taint`), write
   * scope and secret-target confirmations are never pre-approved unless listed here.
   */
  rules?: string[];
  /** Asked for everything outside the pre-approval (e.g. a live view). Default: reject. */
  fallback?: ConfirmHandler;
  /** Called for every automatic approval (e.g. to print it). */
  onApprove?: (action: GateAction, summary: ConfirmationSummary) => void;
  /**
   * Audit target (usually the Policy): each automatic approval is recorded as an extra entry
   * (`outcome: confirmed`, rule `pre-approved`), next to the policy's own `confirmed` entry.
   */
  audit?: { audit(entry: Omit<AuditEntry, 'ts'>): Promise<void> | void };
}

const NOT_BY_DEFAULT: ReadonlySet<ActionKind> = new Set<ActionKind>(['upload', 'download', 'clipboard']);

/**
 * A ConfirmHandler that pre-approves confirmations for actions that stay within the given
 * origins (non-interactive replays of a known flow, `und replay --approve-origin`). Anything
 * else goes to `fallback` (default: rejected, fail closed).
 *
 *   const policy = new Policy({ confirm: approveWithin({ origins: ['https://app.example.com'] }) });
 */
export function approveWithin(opts: ApproveWithinOptions): ConfirmHandler {
  // Exact origins: `app.example.com` must not widen to http:// or another port.
  const origins = opts.origins
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => exactOrigin(o).origin);
  if (!origins.length) throw new Error('approveWithin: at least one origin is required');
  const rules = new Set(opts.rules ?? ['gate', 'rule-of-two']);
  const kinds = opts.kinds ? new Set(opts.kinds) : undefined;
  const inside = (url: string | undefined) => !!url && !!originOf(url) && matchesAnyOrigin(origins, url);
  return async (action, reason, summary) => {
    const kindOk = kinds ? kinds.has(action.kind) : !NOT_BY_DEFAULT.has(action.kind);
    const urls = [action.pageUrl || undefined, summary.destination ?? action.destination ?? action.url].filter((u): u is string => !!u);
    const ok = kindOk && urls.length > 0 && urls.every(inside) && summary.rules.length > 0 && summary.rules.every((r) => rules.has(r));
    if (!ok) return opts.fallback ? await opts.fallback(action, reason, summary) : false;
    try {
      opts.onApprove?.(action, summary);
    } catch {
      /* observers never break the approval */
    }
    await opts.audit?.audit({
      action: action.kind,
      sessionId: action.sessionId,
      outcome: 'confirmed',
      url: action.pageUrl || action.url,
      destination: summary.destination,
      rules: ['pre-approved', ...summary.rules],
      reason: `pre-approved within ${origins.join(', ')}: ${summary.reasons.join('; ')}`,
    });
    return 'auto';
  };
}

/** Rejects every confirmation (headless batch jobs: anything sensitive simply does not happen). */
export const autoDeny: ConfirmHandler = async () => false;
/** Approves every confirmation. Only for trusted automation on trusted sites. */
export const allowAll: ConfirmHandler = async () => true;

export const allowAllGate: Gate = {
  beforeAction: () => ({ decision: 'allow' }),
};

/** Hostname suffixes of payment service providers (checkout iframes, hosted payment pages). */
export const PSP_HOSTS = [
  'stripe.com',
  'stripe.network',
  'paypal.com',
  'paypalobjects.com',
  'braintreegateway.com',
  'braintree-api.com',
  'adyen.com',
  'adyenpayments.com',
  'checkout.com',
  'squareup.com',
  'square.com',
  'razorpay.com',
  'paytm.com',
  'paytm.in',
  'payu.in',
  'payu.com',
  'cashfree.com',
  'phonepe.com',
  'klarna.com',
  'afterpay.com',
  'affirm.com',
  'pay.google.com',
  'authorize.net',
  'worldpay.com',
  'mollie.com',
  'ccavenue.com',
  'billdesk.com',
];

export function isPaymentProvider(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return PSP_HOSTS.some((p) => h === p || h.endsWith('.' + p));
  } catch {
    return false;
  }
}

export interface SensitiveGateOptions {
  /** Names of buttons/links that need confirmation (irreversible / payment / consent). */
  riskyNames?: RegExp;
  /** Names of buttons that send messages, emails or posts. */
  messageNames?: RegExp;
  /** Require confirmation before typing literal values into secret fields (vault refs are origin-checked instead). Default true. */
  confirmSecretInput?: boolean;
}

const DEFAULT_RISKY =
  /\b(pay|buy|purchase|checkout|check out|place (?:your )?order|complete (?:order|purchase|payment)|confirm (?:order|payment|purchase|booking)|book now|donate|add (?:a )?(?:card|payment method)|delete|remove account|close account|deactivate|transfer|send money|withdraw|submit payment|subscribe|upgrade|approve|authori[sz]e|grant(?: access)?|allow access|consent|accept (?:invitation|terms)|on behalf)\b/i;

const DEFAULT_MESSAGE = /\b(send|post|publish|tweet|reply|comment|share|forward|email|message|invite|submit (?:review|feedback))\b/i;

/**
 * Asks for confirmation before credentials, payments, irreversible clicks, consent,
 * messages/posts, uploads, downloads, clipboard writes and cross-origin form posts.
 */
export function sensitiveActionGate(opts: SensitiveGateOptions = {}): Gate {
  const risky = opts.riskyNames ?? DEFAULT_RISKY;
  const message = opts.messageNames ?? DEFAULT_MESSAGE;
  const confirmSecret = opts.confirmSecretInput ?? true;
  return {
    beforeAction(a) {
      const t = a.target;
      const name = t?.name ?? '';
      if ((a.kind === 'fill' || a.kind === 'type') && confirmSecret && t?.secret && !a.secretRef) {
        return { decision: 'needsConfirmation', reason: `typing a literal value into a secret field (${name || t.role}); use a vault reference (secret:name) instead` };
      }
      if (a.kind === 'upload') return { decision: 'needsConfirmation', reason: 'uploading local files' };
      if (a.kind === 'download') return { decision: 'needsConfirmation', reason: `downloading a file from ${originOf(a.url) || a.url}` };
      if (a.kind === 'clipboard') return { decision: 'needsConfirmation', reason: 'writing to the clipboard' };
      if (a.kind !== 'click' && a.kind !== 'press') return { decision: 'allow' };
      if (a.kind === 'press' && !t?.submits) return { decision: 'allow' };
      if (t?.inputType === 'file') return { decision: 'needsConfirmation', reason: 'opening a file upload' };
      if (t?.download) return { decision: 'needsConfirmation', reason: `downloading a file (${name || 'link'})` };
      if (t?.submits && t.form) {
        const f = t.form;
        const dest = originOf(f.action) || f.action;
        if (f.hasPassword || f.hasOtp) return { decision: 'needsConfirmation', reason: `submitting a form with ${f.hasPassword ? 'a password' : 'a one-time code'} to ${dest}` };
        if (f.hasCard) return { decision: 'needsConfirmation', reason: `submitting payment card details to ${dest}` };
        if (f.hasFile) return { decision: 'needsConfirmation', reason: 'submitting a form that uploads files' };
        if (f.method === 'post' && originOf(f.action) && originOf(a.pageUrl) && originOf(f.action) !== originOf(a.pageUrl)) {
          return { decision: 'needsConfirmation', reason: `cross-origin form POST to ${dest}` };
        }
      }
      if (name && risky.test(name)) return { decision: 'needsConfirmation', reason: `"${name}" looks like a payment, consent or irreversible action` };
      const buttonish = t?.submits || t?.role === 'button';
      if (buttonish && name && message.test(name)) return { decision: 'needsConfirmation', reason: `"${name}" looks like it sends a message or post` };
      if (buttonish && t?.frameOrigins?.some(isPaymentProvider)) {
        return { decision: 'needsConfirmation', reason: 'button on a page with a payment provider frame' };
      }
      return { decision: 'allow' };
    },
  };
}

/** Run gates in order; the first non-allow verdict wins. */
export function composeGates(...gates: Gate[]): Gate {
  return {
    async beforeAction(a) {
      for (const g of gates) {
        const v = await g.beforeAction(a);
        if (v.decision !== 'allow') return v;
      }
      return { decision: 'allow' };
    },
  };
}
