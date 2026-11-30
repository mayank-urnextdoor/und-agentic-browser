/**
 * Per-agent safety state: the Rule of Two, taint and the secret registry.
 *
 * Meta's "Agents Rule of Two": an agent session should hold at most two of
 *   (A) it has processed untrusted input,
 *   (B) it has access to sensitive data or systems,
 *   (C) it can change state or communicate externally.
 * When an action would make all three true at once, a human must approve it. We track
 * (A) and (B) as the session runs; (C) is a property of each action (cross-origin
 * navigation, form submission, non-GET request, upload, download, clipboard write).
 *
 * The state lives on the Policy, so every page and engine of one agent shares it (an
 * agent that reads tab 1 and acts in tab 2 is still one agent).
 */
import { matchesAnyOrigin, originOf } from './origin.js';
import { SecretRegistry } from './secrets.js';
import type { TaintOptions } from './taint.js';
import { TaintTracker } from './taint.js';

export interface RuleOfTwoStatus {
  /** (A) untrusted content has entered the agent's context. */
  untrustedInput: boolean;
  /** Origins it came from (most recent last, capped). */
  untrustedSources: string[];
  /** (B) the session can reach sensitive data. */
  sensitiveAccess: boolean;
  sensitiveReasons: string[];
  /** How many of A/B hold. With 2, any external/state-changing action (C) needs confirmation. */
  held: number;
  /** True when the next external or state-changing action will require confirmation. */
  confirmationRequiredForExternalActions: boolean;
}

export interface SafetyStatus {
  ruleOfTwo: RuleOfTwoStatus;
  scope?: { read: string[]; write: string[] };
  taint: { enabled: boolean; mode: string; minLength: number; origins: string[] };
  secrets: { registered: number; vault: string[] };
  /** Recent confirmation decisions (newest last, max 20). */
  decisions: { ts: string; action: string; approved: boolean; rules: string[]; destination?: string }[];
}

export class SafetyState {
  readonly taint: TaintTracker;
  readonly secrets = new SecretRegistry();
  private readonly untrusted: string[] = [];
  private readonly sensitive = new Set<string>();
  private readonly trustedContent: string[];
  private readonly approvals = new Map<string, number>();
  readonly decisions: SafetyStatus['decisions'] = [];

  constructor(opts: { taint?: TaintOptions; trustedContentOrigins?: string[]; sensitive?: boolean } = {}) {
    this.taint = new TaintTracker(opts.taint);
    this.trustedContent = opts.trustedContentOrigins ?? [];
    if (opts.sensitive) this.sensitive.add('session declared sensitive');
  }

  /** Content from `url` reached the agent. Returns false if the origin is declared trusted. */
  noteUntrusted(url: string): boolean {
    const o = originOf(url);
    if (!o || matchesAnyOrigin(this.trustedContent, url)) return false;
    const i = this.untrusted.indexOf(o);
    if (i >= 0) this.untrusted.splice(i, 1);
    this.untrusted.push(o);
    if (this.untrusted.length > 20) this.untrusted.shift();
    return true;
  }

  noteSensitive(reason: string): void {
    this.sensitive.add(reason);
  }

  get untrustedInput(): boolean {
    return this.untrusted.length > 0;
  }

  get sensitiveAccess(): boolean {
    return this.sensitive.size > 0;
  }

  ruleOfTwo(): RuleOfTwoStatus {
    const held = (this.untrustedInput ? 1 : 0) + (this.sensitiveAccess ? 1 : 0);
    return {
      untrustedInput: this.untrustedInput,
      untrustedSources: [...this.untrusted],
      sensitiveAccess: this.sensitiveAccess,
      sensitiveReasons: [...this.sensitive],
      held,
      confirmationRequiredForExternalActions: held === 2,
    };
  }

  /** After a human approved an action towards `origin`, requests it causes there are pre-approved for `ms`. */
  preApprove(origin: string, ms = 5000): void {
    if (origin) this.approvals.set(origin, Date.now() + ms);
  }

  isPreApproved(origin: string): boolean {
    const until = this.approvals.get(origin);
    if (until === undefined) return false;
    if (until < Date.now()) {
      this.approvals.delete(origin);
      return false;
    }
    return true;
  }

  recordDecision(action: string, approved: boolean, rules: string[], destination?: string): void {
    this.decisions.push({ ts: new Date().toISOString(), action, approved, rules, destination });
    if (this.decisions.length > 20) this.decisions.shift();
  }
}
