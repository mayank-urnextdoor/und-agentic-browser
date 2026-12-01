import type { Capability, EngineGap } from './engines/types.js';

/** Base class for every error this library throws on purpose. */
export class UndError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/**
 * Thrown by an engine when asked to do something it cannot do (e.g. `click` on the
 * no-JS `lite` engine). The router treats this as a signal to escalate.
 */
export class EngineCapabilityError extends UndError {
  readonly engine: string;
  /** The missing capability, or the declared engine gap that blocks the operation. */
  readonly capability: Capability | EngineGap;
  readonly operation: string;
  constructor(engine: string, operation: string, capability: Capability | EngineGap, hint?: string) {
    super('ENGINE_CAPABILITY', `engine "${engine}" cannot perform "${operation}" (missing capability: ${capability})${hint ? `. ${hint}` : ''}`);
    this.engine = engine;
    this.operation = operation;
    this.capability = capability;
  }
}

/**
 * Engine is not installed / not configured (e.g. Chromium binary missing, no CDP endpoint),
 * or the name is not a registered engine at all (`known` is false; `suggestions` then lists
 * the closest registered names, e.g. `chromium` for `chromum`).
 */
export class EngineUnavailableError extends UndError {
  readonly engine: string;
  /** Is `engine` a registered engine name (just not usable here)? */
  readonly known: boolean;
  /** Closest registered engine names, best first (empty when `known`). */
  readonly suggestions: string[];
  constructor(engine: string, message: string, options?: { cause?: unknown; known?: boolean; suggestions?: string[] }) {
    super('ENGINE_UNAVAILABLE', message, options);
    this.engine = engine;
    this.known = options?.known ?? true;
    this.suggestions = options?.suggestions ?? [];
  }
}

/** A ref (e.g. `e12`) that does not exist in the current page's latest snapshot. */
export class StaleRefError extends UndError {
  readonly ref: string;
  constructor(ref: string, detail?: string) {
    super('STALE_REF', `ref "${ref}" is not present on the current page${detail ? `: ${detail}` : ''}. Take a new snapshot.`);
    this.ref = ref;
  }
}

/** The policy layer refused a navigation, request or action. */
export class PolicyViolationError extends UndError {
  readonly rule: string;
  readonly target: string;
  constructor(rule: string, target: string, reason: string) {
    super('POLICY_VIOLATION', `blocked by policy (${rule}): ${reason}`);
    this.rule = rule;
    this.target = target;
  }
}

/** The gate wants a human to confirm this action and no confirmation handler approved it. */
export class ConfirmationRequiredError extends UndError {
  readonly action: unknown;
  readonly reason: string;
  constructor(action: unknown, reason: string) {
    super('CONFIRMATION_REQUIRED', `action needs human confirmation: ${reason}`);
    this.action = action;
    this.reason = reason;
  }
}

/** Navigation failed at the network/protocol level. */
export class NavigationError extends UndError {
  readonly url: string;
  constructor(url: string, message: string, options?: { cause?: unknown; code?: string }) {
    super(options?.code ?? 'NAVIGATION_FAILED', message, options);
    this.url = url;
  }
}

/**
 * The network failed, not the policy: the host name did not resolve, the connection was
 * refused or reset, TLS failed. A NavigationError, so `catch (e instanceof NavigationError)`
 * covers it; `code` is `NETWORK_ERROR`.
 */
export class NetworkError extends NavigationError {
  constructor(url: string, message: string, options?: { cause?: unknown }) {
    super(url, message, { ...options, code: 'NETWORK_ERROR' });
  }
}

/**
 * A page action (click, fill, press, select, hover, upload, ...) failed inside the engine:
 * element not actionable, unknown key name, timeout. `code` is `ACTION_TIMEOUT` for timeouts,
 * else `ACTION_FAILED`; the engine's original error is `cause`.
 */
export class ActionError extends UndError {
  readonly action: string;
  constructor(action: string, message: string, options?: { cause?: unknown; code?: string }) {
    super(options?.code ?? 'ACTION_FAILED', message, options);
    this.action = action;
  }
}

/** Script passed to `evaluate()` threw (or could not run) in the page. `code` is `EVALUATION_FAILED`; the original error is `cause`. */
export class EvaluationError extends ActionError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('evaluate', message, { ...options, code: 'EVALUATION_FAILED' });
  }
}

/** Thrown when robots.txt disallows a URL and robots are being respected. */
export class RobotsDisallowedError extends UndError {
  readonly url: string;
  constructor(url: string) {
    super('ROBOTS_DISALLOWED', `robots.txt disallows ${url} for und-agentic-browser`);
    this.url = url;
  }
}
