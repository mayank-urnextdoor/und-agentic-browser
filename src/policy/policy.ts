/**
 * Policy: what a session may read, where it may act, which network targets it may reach,
 * and how actions are gated and audited. One Policy instance is shared by every engine
 * a page uses, so escalation never widens what the agent is allowed to do.
 */
import { PolicyViolationError, ConfirmationRequiredError } from '../errors.js';
import type { AuditEntry, AuditSink } from './audit.js';
import { nullAuditSink } from './audit.js';
import type { ConfirmHandler, Gate, GateAction } from './gate.js';
import { allowAllGate, WRITE_ACTIONS } from './gate.js';
import type { Resolver } from './ssrf.js';
import { isIpLiteral, isPublicIp, stripBrackets, systemResolver } from './ssrf.js';

export interface PolicyOptions {
  /** Allow loopback / private / link-local targets. Default false (SSRF protection on). */
  allowPrivateNetwork?: boolean;
  /**
   * Hosts that may resolve to private addresses even when `allowPrivateNetwork` is false,
   * as `host` or `host:port` (e.g. `localhost:3000`). Redirects elsewhere stay blocked.
   */
  trustedHosts?: string[];
  /** If set, navigation is limited to these origins. Patterns: `https://example.com`, `example.com`, `*.example.com`. */
  allowedOrigins?: string[];
  /** If set, state-changing actions (click, fill, ...) only run on pages from these origins. */
  allowedWriteOrigins?: string[];
  /** Extra hosts that are always blocked (same pattern syntax). */
  blockedHosts?: string[];
  /** DNS resolver (injectable for tests). */
  resolve?: Resolver;
  /** Action gate. Default: allow everything (phase 2 provides confirmation UIs). */
  gate?: Gate;
  /** Called for `needsConfirmation` verdicts. Without it such actions throw ConfirmationRequiredError. */
  confirm?: ConfirmHandler;
  /** Audit sink. Default: no-op. */
  audit?: AuditSink;
}

export type PolicyDecision = { allowed: true } | { allowed: false; rule: string; reason: string };

const ALLOW: PolicyDecision = { allowed: true };

/** Schemes a top-level navigation may use. Everything else (file:, chrome:, javascript:, data:, view-source:, devtools:, extension schemes, about: other than blank) is denied. */
const NAV_SCHEMES = new Set(['http:', 'https:']);
/** Schemes sub-resource requests may use inside a browser engine. */
const REQUEST_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:']);

export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

/** Match an origin pattern (`https://a.com`, `a.com`, `*.a.com`, `https://*.a.com`, `http://localhost:3000`). */
export function originMatches(pattern: string, url: URL): boolean {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(pattern);
  if (m) {
    const scheme = m[1]!.toLowerCase() + ':';
    if (scheme !== url.protocol) return false;
    const hostPart = m[2]!.replace(/\/.*$/, '');
    const [h, port] = splitHostPort(hostPart);
    if (port && port !== effectivePort(url)) return false;
    return hostMatches(h, url.hostname);
  }
  const [h, port] = splitHostPort(pattern);
  if (port && port !== effectivePort(url)) return false;
  return hostMatches(h, url.hostname);
}

function splitHostPort(s: string): [string, string | undefined] {
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    const host = s.slice(0, end + 1);
    const rest = s.slice(end + 1);
    return [host, rest.startsWith(':') ? rest.slice(1) : undefined];
  }
  const i = s.lastIndexOf(':');
  if (i > 0 && /^\d+$/.test(s.slice(i + 1))) return [s.slice(0, i), s.slice(i + 1)];
  return [s, undefined];
}

function effectivePort(u: URL): string {
  if (u.port) return u.port;
  if (u.protocol === 'https:' || u.protocol === 'wss:') return '443';
  if (u.protocol === 'http:' || u.protocol === 'ws:') return '80';
  return '';
}

export class Policy {
  readonly options: Readonly<PolicyOptions>;
  readonly gate: Gate;
  readonly auditSink: AuditSink;
  private readonly resolver: Resolver;

  constructor(options: PolicyOptions = {}) {
    this.options = { ...options };
    this.gate = options.gate ?? allowAllGate;
    this.auditSink = options.audit ?? nullAuditSink;
    this.resolver = options.resolve ?? systemResolver;
  }

  get allowPrivateNetwork(): boolean {
    return this.options.allowPrivateNetwork === true;
  }

  /** Is this host (and port) explicitly trusted to be private? */
  isTrustedHost(hostname: string, port: string): boolean {
    const list = this.options.trustedHosts ?? [];
    const h = stripBrackets(hostname).toLowerCase();
    return list.some((entry) => {
      const [eh, ep] = splitHostPort(entry.toLowerCase());
      return stripBrackets(eh) === h && (ep === undefined || ep === port);
    });
  }

  /** Is this host trusted on any port? (used at connect time, after the port-aware URL check) */
  isTrustedHostAnyPort(hostname: string): boolean {
    const h = stripBrackets(hostname).toLowerCase();
    return (this.options.trustedHosts ?? []).some((entry) => stripBrackets(splitHostPort(entry.toLowerCase())[0]) === h);
  }

  /** Connect-time check of a resolved address (used by the lite engine's dialer). */
  checkAddress(ip: string, hostname: string, port: string): PolicyDecision {
    if (this.allowPrivateNetwork || isPublicIp(ip) || this.isTrustedHost(hostname, port)) return ALLOW;
    return { allowed: false, rule: 'ssrf', reason: `${hostname} resolves to non-public address ${ip} (set allowPrivateNetwork to permit)` };
  }

  /** Synchronous checks that need no DNS: scheme, origin allowlist, blocked hosts. */
  checkUrlStatic(raw: string, kind: 'navigation' | 'request'): PolicyDecision {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return { allowed: false, rule: 'invalid-url', reason: `not a valid absolute URL: ${raw}` };
    }
    if (u.href === 'about:blank') return ALLOW;
    const schemes = kind === 'navigation' ? NAV_SCHEMES : REQUEST_SCHEMES;
    if (!schemes.has(u.protocol)) {
      return { allowed: false, rule: 'scheme-denied', reason: `${u.protocol} URLs are not allowed for ${kind}` };
    }
    if (u.protocol === 'data:' || u.protocol === 'blob:') return ALLOW;
    for (const b of this.options.blockedHosts ?? []) {
      if (hostMatches(b, u.hostname)) return { allowed: false, rule: 'blocked-host', reason: `${u.hostname} is on the blocklist` };
    }
    if (kind === 'navigation' && this.options.allowedOrigins && this.options.allowedOrigins.length) {
      if (!this.options.allowedOrigins.some((p) => originMatches(p, u))) {
        return { allowed: false, rule: 'origin-not-allowed', reason: `${u.origin} is not in allowedOrigins` };
      }
    }
    return ALLOW;
  }

  /** Full URL check including DNS resolution for SSRF protection. */
  async checkUrl(raw: string, kind: 'navigation' | 'request' = 'navigation'): Promise<PolicyDecision> {
    const s = this.checkUrlStatic(raw, kind);
    if (!s.allowed) return s;
    const u = new URL(raw);
    if (u.href === 'about:blank' || u.protocol === 'data:' || u.protocol === 'blob:') return ALLOW;
    const host = stripBrackets(u.hostname);
    const port = effectivePort(u);
    if (this.allowPrivateNetwork || this.isTrustedHost(host, port)) return ALLOW;
    if (host === 'localhost' || host.endsWith('.localhost')) {
      return { allowed: false, rule: 'ssrf', reason: `${host} is a loopback name (set allowPrivateNetwork to permit)` };
    }
    let ips: string[];
    if (isIpLiteral(host)) ips = [host];
    else {
      try {
        ips = await this.resolver(host);
      } catch (err) {
        return { allowed: false, rule: 'dns', reason: `could not resolve ${host}: ${(err as Error).message}` };
      }
    }
    if (!ips.length) return { allowed: false, rule: 'dns', reason: `${host} did not resolve` };
    for (const ip of ips) {
      const d = this.checkAddress(ip, host, port);
      if (!d.allowed) return d;
    }
    return ALLOW;
  }

  /** Throwing variant of `checkUrl`. */
  async assertUrl(raw: string, kind: 'navigation' | 'request' = 'navigation'): Promise<void> {
    const d = await this.checkUrl(raw, kind);
    if (!d.allowed) throw new PolicyViolationError(d.rule, raw, d.reason);
  }

  /**
   * Authorise an action: write-origin rules, then the gate, then (if needed) the confirm
   * handler. Throws PolicyViolationError / ConfirmationRequiredError. Audits denials.
   */
  async authorize(action: GateAction): Promise<void> {
    if (WRITE_ACTIONS.has(action.kind) && this.options.allowedWriteOrigins && this.options.allowedWriteOrigins.length) {
      let ok: boolean;
      try {
        const u = new URL(action.pageUrl);
        ok = this.options.allowedWriteOrigins.some((p) => originMatches(p, u));
      } catch {
        ok = false;
      }
      if (!ok) {
        const reason = `${action.kind} is not allowed on ${action.pageUrl || '(no page)'} (not in allowedWriteOrigins)`;
        await this.audit({ action: action.kind, sessionId: action.sessionId, outcome: 'denied', url: action.pageUrl, ref: action.ref, reason });
        throw new PolicyViolationError('write-origin-not-allowed', action.pageUrl, reason);
      }
    }
    const verdict = await this.gate.beforeAction(action);
    if (verdict.decision === 'allow') return;
    if (verdict.decision === 'deny') {
      await this.audit({ action: action.kind, sessionId: action.sessionId, outcome: 'denied', url: action.pageUrl, ref: action.ref, reason: verdict.reason });
      throw new PolicyViolationError('gate', action.pageUrl, verdict.reason);
    }
    const approved = this.options.confirm ? await this.options.confirm(action, verdict.reason) : false;
    await this.audit({
      action: action.kind,
      sessionId: action.sessionId,
      outcome: approved ? 'confirmed' : 'rejected',
      url: action.pageUrl,
      ref: action.ref,
      reason: verdict.reason,
    });
    if (!approved) throw new ConfirmationRequiredError(action, verdict.reason);
  }

  async audit(entry: Omit<AuditEntry, 'ts'> & { ts?: string }): Promise<void> {
    const e: AuditEntry = { ts: entry.ts ?? new Date().toISOString(), ...entry } as AuditEntry;
    const clean = Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as unknown as AuditEntry;
    await this.auditSink.write(clean);
  }
}
