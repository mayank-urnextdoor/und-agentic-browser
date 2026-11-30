/**
 * The Gate is the single choke point every page action passes through before it runs.
 * Phase 1 ships simple built-in gates; phase 2 wires `needsConfirmation` to a human
 * (live view / hand-off) via the `confirm` handler on the policy.
 */
import type { RefInfo } from '../snapshot/types.js';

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
  | 'content';

/** Actions that can change state on a site (subject to write-origin rules). */
export const WRITE_ACTIONS: ReadonlySet<ActionKind> = new Set<ActionKind>(['click', 'fill', 'type', 'press', 'select', 'evaluate', 'setCookies']);

export interface GateAction {
  kind: ActionKind;
  sessionId: string;
  /** URL of the page the action happens on (empty before the first navigation). */
  pageUrl: string;
  engine?: string;
  /** Target URL for `goto`. */
  url?: string;
  ref?: string;
  selector?: string;
  key?: string;
  /** Length of the value being typed/filled. The value itself is never passed to gates. */
  valueLength?: number;
  /** What the ref points at, from the latest snapshot (role, name, secret flag...). */
  target?: RefInfo;
}

export type GateVerdict =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string }
  | { decision: 'needsConfirmation'; reason: string };

export interface Gate {
  beforeAction(action: GateAction): GateVerdict | Promise<GateVerdict>;
}

/** Called when a gate returns `needsConfirmation`. Resolve `true` to proceed. */
export type ConfirmHandler = (action: GateAction, reason: string) => Promise<boolean>;

export const allowAllGate: Gate = {
  beforeAction: () => ({ decision: 'allow' }),
};

export interface SensitiveGateOptions {
  /** Names of buttons/links that need confirmation. */
  riskyNames?: RegExp;
  /** Require confirmation before typing into secret fields (password/OTP/card). Default true. */
  confirmSecretInput?: boolean;
}

const DEFAULT_RISKY =
  /\b(pay|buy|purchase|checkout|place order|confirm (order|payment|purchase)|delete|remove account|close account|transfer|send money|withdraw|submit payment|subscribe)\b/i;

/**
 * Asks for confirmation before irreversible-looking clicks (pay, delete, transfer...) and
 * before entering data into secret fields.
 */
export function sensitiveActionGate(opts: SensitiveGateOptions = {}): Gate {
  const risky = opts.riskyNames ?? DEFAULT_RISKY;
  const confirmSecret = opts.confirmSecretInput ?? true;
  return {
    beforeAction(a) {
      if ((a.kind === 'fill' || a.kind === 'type') && confirmSecret && a.target?.secret) {
        return { decision: 'needsConfirmation', reason: `entering data into a secret field (${a.target.name ?? a.target.role})` };
      }
      if ((a.kind === 'click' || a.kind === 'press') && a.target?.name && risky.test(a.target.name)) {
        return { decision: 'needsConfirmation', reason: `"${a.target.name}" looks like an irreversible action` };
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
