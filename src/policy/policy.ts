/**
 * Policy: what a session may read, where it may act, which network targets it may reach,
 * and how actions are gated, confirmed and audited. One Policy instance is shared by every
 * engine (and every page created with it), so escalation never widens what the agent is
 * allowed to do and the Rule-of-Two / taint state follows the agent across tabs.
 *
 * Layers, in the order `authorize` applies them:
 *   1. hard rules (deny): write-origin allowlist, task read scope, dangerous link schemes,
 *      vault secret origin binding;
 *   2. confirmation rules: task write scope, taint (exfiltration), Rule of Two, the gate
 *      (default `sensitiveActionGate()`);
 *   3. one `confirm` call with a summary of every reason; no handler means "rejected".
 * The same rules are applied to network requests by browser engines (`authorizeRequest`)
 * and to raw TCP connects by the pinning proxy (`checkConnectTarget`).
 */
import { PolicyViolationError, ConfirmationRequiredError, NetworkError } from '../errors.js';
import type { AuditEntry, AuditSink } from './audit.js';
import { nullAuditSink } from './audit.js';
import type { ConfirmAnswer, ConfirmationData, ConfirmationSummary, ConfirmHandler, Gate, GateAction } from './gate.js';
import { sensitiveActionGate, WRITE_ACTIONS } from './gate.js';
import { canonicalHost, effectivePort, hostMatches, matchesAnyOrigin, originMatches, originOf, splitHostPort } from './origin.js';
import { redact } from './redact.js';
import type { SafetyStatus } from './risk.js';
import { SafetyState } from './risk.js';
import type { SecretEntry } from './secrets.js';
import { SecretVault } from './secrets.js';
import type { Resolver } from './ssrf.js';
import { isIpLiteral, isPublicIp, stripBrackets, systemResolver } from './ssrf.js';
import type { TaintHit, TaintOptions } from './taint.js';
import { nestedUrls } from './taint.js';

export { hostMatches, originMatches } from './origin.js';

/**
 * A declared task capability (Chrome "agent origin sets" / contextual least privilege).
 * Patterns use the origin syntax: `https://mail.example.com`, `*.example.com`, `http://localhost:3000`.
 */
export interface TaskScope {
  /** Origins the agent may load documents from. Navigation anywhere else is blocked (also when page JS tries). */
  read: string[];
  /** Origins where state may change without confirmation. Default []: a read-only task. */
  write?: string[];
  /** `'read'`: sub-resources (scripts, images, XHR) must also be in the read set. Default `'any'`. */
  subresources?: 'any' | 'read';
}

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
  /** Declared task scope (read/write origin sets). */
  scope?: TaskScope;
  /** Origins whose logged-in state counts as sensitive data for the Rule of Two (bank, mail, admin...). */
  sensitiveOrigins?: string[];
  /** Treat the whole session as having sensitive access (Rule of Two property B). */
  sensitive?: boolean;
  /** Content from these origins does not count as untrusted input (your own app). */
  trustedContentOrigins?: string[];
  /** Exfiltration (taint) check settings. Default: on, 12 chars, confirmation. */
  taint?: TaintOptions;
  /** Local secrets for `secret:name` values. Default: `UND_SECRETS_FILE` + `UND_SECRET_*` env. */
  vault?: SecretVault | Record<string, string | SecretEntry>;
  /** Opt-in downloads: files are saved under `dir` after confirmation. Default: downloads disabled. */
  downloads?: { dir: string };
  /** Page clipboard writes. Default `'deny'` (blocks AI-ClickFix clipboard traps). */
  clipboard?: 'deny' | 'allow';
  /** DNS resolver (injectable for tests). */
  resolve?: Resolver;
  /** Action gate. Default: `sensitiveActionGate()` (pass `allowAllGate` to switch it off). */
  gate?: Gate;
  /** Called for confirmation verdicts. Without it such actions throw ConfirmationRequiredError (fail closed). */
  confirm?: ConfirmHandler;
  /** Audit sink. Default: no-op. */
  audit?: AuditSink;
  /**
   * How refusal messages tell the user to change a setting: `'api'` (default) names the
   * option (`set allowPrivateNetwork to permit`), `'cli'` names the command-line flag
   * (`pass --allow-private-network to permit`).
   */
  hintStyle?: 'api' | 'cli';
}

/**
 * Outcome of a URL / connect check. `network: true` marks a refusal that is not a policy
 * decision at all (the host name did not resolve): callers report it as a network error
 * (NetworkError, audit outcome `error`), not as a policy block.
 */
export type PolicyDecision = { allowed: true } | { allowed: false; rule: string; reason: string; network?: boolean };

const ALLOW: PolicyDecision = { allowed: true };

/** Schemes a top-level navigation may use. Everything else (file:, chrome:, javascript:, data:, view-source:, devtools:, extension schemes, about: other than blank) is denied. */
const NAV_SCHEMES = new Set(['http:', 'https:']);
/** Schemes sub-resource requests may use inside a browser engine. */
const REQUEST_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:']);
/** Link schemes an agent click may follow. `javascript:` runs page script (the page can do that anyway); mailto/tel do nothing headless. */
const CLICK_SCHEMES = new Set(['http:', 'https:', 'javascript:', 'mailto:', 'tel:', 'about:']);

/** Information about a network request, from a browser engine's interception layer. */
export interface NetworkRequestInfo {
  sessionId: string;
  url: string;
  method: string;
  resourceType: string;
  /** Document load (navigation) rather than a sub-resource. */
  document: boolean;
  /** Top-level document (main frame or popup), not an iframe. */
  topLevel: boolean;
  /** URL of the top-level page that made the request. */
  pageUrl: string;
  /** Whether an agent action is in progress (or just finished), and which. */
  window: 'none' | 'action' | 'evaluate';
  engine?: string;
  /** Size of the request body, if any. */
  postDataLength?: number;
}

interface Finding {
  rule: string;
  reason: string;
}

const NON_STATE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `localhost` and `*.localhost` (RFC 6761), also written with the root dot (`localhost.`). */
function isLoopbackName(host: string): boolean {
  const h = canonicalHost(host);
  return h === 'localhost' || h.endsWith('.localhost');
}

/** OK on a JavaScript dialog (`UndPage.handleDialog(true)`). */
function isDialogAccept(a: GateAction): boolean {
  return a.kind === 'click' && a.target?.ref === 'dialog' && a.target?.tag === 'dialog' && a.target.inDialog === true;
}

function maskValue(v: string): string {
  return `•••••• (${v.length} chars)`;
}

export class Policy {
  readonly options: Readonly<PolicyOptions>;
  readonly gate: Gate;
  readonly auditSink: AuditSink;
  /** Rule-of-Two, taint and secret-registry state for the agent using this policy. */
  readonly safety: SafetyState;
  private readonly resolver: Resolver;
  private vaultCache: SecretVault | undefined;
  private confirmQueue: Promise<unknown> = Promise.resolve();
  /** Recent network failures seen below the browser (pinning proxy), by host name. */
  private readonly netErrors = new Map<string, { code: string; reason: string; at: number }>();
  private readonly rejectedUntil = new Map<string, number>();

  constructor(options: PolicyOptions = {}) {
    this.options = { ...options };
    this.gate = options.gate ?? sensitiveActionGate();
    this.auditSink = options.audit ?? nullAuditSink;
    this.resolver = options.resolve ?? systemResolver;
    this.safety = new SafetyState({ taint: options.taint, trustedContentOrigins: options.trustedContentOrigins, sensitive: options.sensitive });
  }

  get allowPrivateNetwork(): boolean {
    return this.options.allowPrivateNetwork === true;
  }

  /** "(set allowPrivateNetwork to permit)" or the CLI flag, per `hintStyle`. */
  private privateHint(): string {
    return this.options.hintStyle === 'cli' ? '(pass --allow-private-network to permit)' : '(set allowPrivateNetwork to permit)';
  }

  /**
   * @internal A connection layer below a browser engine (the pinning proxy) could not reach
   * `host`: remember why, so the engine's generic error ("tunnel connection failed") can be
   * reported with the real cause (`net::ERR_NAME_NOT_RESOLVED`, `net::ERR_CONNECTION_REFUSED`).
   */
  noteNetworkError(host: string, code: string, reason: string): void {
    this.netErrors.set(stripBrackets(host).toLowerCase(), { code, reason, at: Date.now() });
    if (this.netErrors.size > 256) this.netErrors.delete(this.netErrors.keys().next().value!);
  }

  /** @internal The host answered: forget an earlier failure. */
  clearNetworkError(host: string): void {
    if (this.netErrors.size) this.netErrors.delete(stripBrackets(host).toLowerCase());
  }

  /** @internal The network failure recorded for `url`'s host in the last `maxAgeMs`, if any. */
  recentNetworkError(url: string, maxAgeMs = 15_000): { code: string; reason: string } | undefined {
    let host: string;
    try {
      host = stripBrackets(new URL(url).hostname).toLowerCase();
    } catch {
      return undefined;
    }
    const e = this.netErrors.get(host);
    return e && Date.now() - e.at <= maxAgeMs ? { code: e.code, reason: e.reason } : undefined;
  }

  /** DNS failure: a network error, not a policy decision. */
  private dnsFailure(host: string, err?: unknown): { allowed: false; rule: string; reason: string; network: true } {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const why = code === 'ENOTFOUND' || code === 'ENODATA' ? 'name not resolved' : err ? (err as Error).message : 'no addresses';
    return { allowed: false, rule: 'dns', reason: `could not resolve ${host}: ${why}`, network: true };
  }

  /** The secret vault (lazy: reads `UND_SECRETS_FILE` / `UND_SECRET_*` on first use). */
  get vault(): SecretVault {
    if (!this.vaultCache) {
      const v = this.options.vault;
      this.vaultCache = v instanceof SecretVault ? v : v ? new SecretVault(v) : SecretVault.fromEnvironment();
    }
    return this.vaultCache;
  }

  get scope(): TaskScope | undefined {
    return this.options.scope;
  }

  inReadScope(url: string): boolean {
    const s = this.options.scope;
    if (!s) return true;
    return matchesAnyOrigin(s.read, url) || matchesAnyOrigin(s.write, url);
  }

  /**
   * Read-scope check for a raw `host:port` (a proxy CONNECT tunnel: HTTPS, WSS, or WS through
   * a proxy, where the scheme is not visible). Matches if the read scope admits the
   * authority under either http or https.
   */
  inReadScopeAuthority(host: string, port: string): boolean {
    if (!this.options.scope) return true;
    const h = isIpLiteral(host) && host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return ['http', 'https'].some((scheme) => {
      try {
        return this.inReadScope(new URL(`${scheme}://${h}:${port}/`).href);
      } catch {
        return false;
      }
    });
  }

  inWriteScope(url: string): boolean {
    const s = this.options.scope;
    if (!s) return true;
    return matchesAnyOrigin(s.write ?? [], url);
  }

  /** Is this host (and port) explicitly trusted to be private? */
  isTrustedHost(hostname: string, port: string): boolean {
    const list = this.options.trustedHosts ?? [];
    const h = canonicalHost(stripBrackets(hostname));
    return list.some((entry) => {
      const [eh, ep] = splitHostPort(entry.trim().toLowerCase());
      return canonicalHost(stripBrackets(eh)) === h && (ep === undefined || ep === port);
    });
  }

  /** Is this host trusted on any port? (used at connect time, after the port-aware URL check) */
  isTrustedHostAnyPort(hostname: string): boolean {
    const h = canonicalHost(stripBrackets(hostname));
    return (this.options.trustedHosts ?? []).some((entry) => canonicalHost(stripBrackets(splitHostPort(entry.trim().toLowerCase())[0])) === h);
  }

  /** Connect-time check of a resolved address (used by the lite engine's dialer and the pinning proxy). */
  checkAddress(ip: string, hostname: string, port: string): PolicyDecision {
    if (this.allowPrivateNetwork || isPublicIp(ip) || this.isTrustedHost(hostname, port)) return ALLOW;
    return { allowed: false, rule: 'ssrf', reason: `${hostname} resolves to non-public address ${ip} ${this.privateHint()}` };
  }

  /** Synchronous checks that need no DNS: scheme, origin allowlist, task read scope, blocked hosts. */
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
    if (kind === 'navigation' && !this.inReadScope(u.href)) {
      return { allowed: false, rule: 'read-scope', reason: `${u.origin} is outside the task's read scope` };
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
    if (isLoopbackName(host)) {
      return { allowed: false, rule: 'ssrf', reason: `${host} is a loopback name ${this.privateHint()}` };
    }
    let ips: string[];
    if (isIpLiteral(host)) ips = [host];
    else {
      try {
        ips = await this.resolver(host);
      } catch (err) {
        return this.dnsFailure(host, err);
      }
    }
    if (!ips.length) return this.dnsFailure(host);
    for (const ip of ips) {
      const d = this.checkAddress(ip, host, port);
      if (!d.allowed) return d;
    }
    return ALLOW;
  }

  /**
   * Socket-level check for the pinning proxy: resolve once, check every address, and return
   * the addresses to connect to (the caller connects to exactly these, so a second DNS
   * answer can never be used: DNS rebinding is defeated).
   */
  async checkConnectTarget(hostname: string, port: string): Promise<{ allowed: true; addresses: string[] } | { allowed: false; rule: string; reason: string; network?: boolean }> {
    const host = stripBrackets(hostname).toLowerCase();
    // Blocklist and loopback names compare in canonical form (`localhost.`, Unicode names).
    for (const b of this.options.blockedHosts ?? []) {
      if (hostMatches(b, host)) return { allowed: false, rule: 'blocked-host', reason: `${host} is on the blocklist` };
    }
    const trusted = this.allowPrivateNetwork || this.isTrustedHost(host, port);
    if (!trusted && isLoopbackName(host)) {
      return { allowed: false, rule: 'ssrf', reason: `${host} is a loopback name ${this.privateHint()}` };
    }
    let ips: string[];
    if (isIpLiteral(host)) ips = [host];
    else {
      try {
        ips = await this.resolver(host);
      } catch (err) {
        return this.dnsFailure(host, err);
      }
    }
    if (!ips.length) return this.dnsFailure(host);
    if (!trusted) {
      for (const ip of ips) {
        const d = this.checkAddress(ip, host, port);
        if (!d.allowed) return { allowed: false, rule: d.rule, reason: `${d.reason} (checked at connect time)` };
      }
    }
    return { allowed: true, addresses: ips };
  }

  /**
   * Throwing variant of `checkUrl`: PolicyViolationError for a refusal, NetworkError when the
   * host name does not resolve (nothing to do with policy).
   */
  async assertUrl(raw: string, kind: 'navigation' | 'request' = 'navigation'): Promise<void> {
    const d = await this.checkUrl(raw, kind);
    if (!d.allowed) throw d.network ? new NetworkError(raw, d.reason) : new PolicyViolationError(d.rule, raw, d.reason);
  }

  /** Current Rule-of-Two / scope / taint / secrets status (for MCP tools and UIs). */
  status(): SafetyStatus {
    const s = this.options.scope;
    let vault: string[];
    try {
      vault = this.vault.names();
    } catch {
      vault = [];
    }
    return {
      ruleOfTwo: this.safety.ruleOfTwo(),
      scope: s ? { read: [...s.read], write: [...(s.write ?? [])] } : undefined,
      taint: { enabled: this.safety.taint.enabled, mode: this.safety.taint.mode, minLength: this.safety.taint.minLength, origins: this.safety.taint.origins() },
      secrets: { registered: this.safety.secrets.size, vault },
      decisions: [...this.safety.decisions],
    };
  }

  /**
   * Origins the session is expected to talk to while it holds sensitive access: declared
   * sensitive origins and trusted-content origins (the user's own app).
   */
  private isHomeOrigin(url: string): boolean {
    return matchesAnyOrigin(this.options.sensitiveOrigins ?? [], url) || matchesAnyOrigin(this.options.trustedContentOrigins ?? [], url);
  }

  /**
   * Is `url` somewhere other than the page the action happens on? On a fresh page (no
   * origin yet: a new tab, about:blank) every origin except the home origins counts as
   * elsewhere, so `newPage().goto(evil)` is external just like a cross-origin goto.
   */
  private isElsewhere(url: string, page: string): boolean {
    const dest = originOf(url);
    if (!dest) return false;
    return page ? dest !== page : !this.isHomeOrigin(url);
  }

  /** Does this action change state or communicate outside the current page (Rule of Two property C)? */
  isExternalAction(a: GateAction): boolean {
    const page = originOf(a.pageUrl);
    switch (a.kind) {
      case 'goto':
        // A same-origin open redirect (`/redirect?to=https://evil/`) goes where its nested URL points.
        return !!a.url && [a.url, ...nestedUrls(a.url)].some((u) => this.isElsewhere(u, page));
      case 'fill':
      case 'type': {
        // Text typed into a page is readable by that page's script as it is typed, before any
        // submit: with untrusted input + sensitive access held, typing into anything but a home
        // origin is communicating with it (a 6-digit OTP or a transformed value carries no taint).
        if (a.secretRef && this.vault.has(a.secretRef) && this.vault.get(a.secretRef)?.origins) return false; // explicitly origin-bound secret
        const dest = a.target?.form?.action || a.pageUrl;
        return !this.isHomeOrigin(dest) || (!!a.target?.form?.action && this.isElsewhere(a.target.form.action, page));
      }
      case 'click':
      case 'press': {
        const t = a.target;
        if (t?.submits || t?.download || t?.inputType === 'file') return true;
        // OK on a page's confirm()/prompt(): the page's script decides what accepting does.
        if (isDialogAccept(a)) return true;
        return t?.role === 'link' && !!t.href && !!originOf(t.href) && originOf(t.href) !== page;
      }
      case 'evaluate':
      case 'upload':
      case 'download':
      case 'clipboard':
      case 'request':
        return true;
      default:
        return false;
    }
  }

  private allowFlow(destUrl: string): (source: string) => boolean {
    return (source: string) => !!this.options.scope && this.inReadScope(source) && this.inWriteScope(destUrl);
  }

  private taintFinding(hit: TaintHit, dest: string): Finding {
    return {
      rule: 'taint',
      reason: `data read on ${hit.sourceOrigin} would be sent to ${originOf(dest) || dest} (${hit.encoding === 'raw' ? '' : hit.encoding + '-encoded '}in ${hit.field}: ${hit.preview})`,
    };
  }

  /**
   * Authorise an action. Throws PolicyViolationError (denied) or ConfirmationRequiredError
   * (needed a human and none approved). `secret.value` is the literal value for fill/type,
   * used only for taint checks and the (masked) confirmation summary; gates never see it.
   */
  async authorize(action: GateAction, secret: { value?: string } = {}): Promise<void> {
    const deny: Finding[] = [];
    const ask: Finding[] = [];
    const t = action.target;

    if (WRITE_ACTIONS.has(action.kind) && this.options.allowedWriteOrigins && this.options.allowedWriteOrigins.length) {
      if (!matchesAnyOrigin(this.options.allowedWriteOrigins, action.pageUrl)) {
        deny.push({ rule: 'write-origin-not-allowed', reason: `${action.kind} is not allowed on ${action.pageUrl || '(no page)'} (not in allowedWriteOrigins)` });
      }
    }

    // Link clicks: dangerous schemes and the read scope are checked before the click.
    if ((action.kind === 'click' || action.kind === 'press') && t?.role === 'link' && t.href) {
      let scheme: string;
      try {
        scheme = new URL(t.href).protocol;
      } catch {
        scheme = '';
      }
      if (scheme && !CLICK_SCHEMES.has(scheme)) deny.push({ rule: 'scheme-denied', reason: `link to a ${scheme} URL` });
      else if ((scheme === 'http:' || scheme === 'https:') && !this.inReadScope(t.href)) deny.push({ rule: 'read-scope', reason: `link target ${originOf(t.href)} is outside the task's read scope` });
    }

    // Form submissions: GET is a read (read scope), POST is a write (write scope).
    if ((action.kind === 'click' || action.kind === 'press') && t?.submits && t.form && this.options.scope) {
      if (t.form.method === 'post') {
        if (!this.inWriteScope(t.form.action)) ask.push({ rule: 'write-scope', reason: `form POST to ${originOf(t.form.action)} is outside the task's write scope` });
      } else if (!this.inReadScope(t.form.action)) {
        deny.push({ rule: 'read-scope', reason: `form target ${originOf(t.form.action)} is outside the task's read scope` });
      }
    }

    // Accepting a page's JavaScript dialog lets its script carry on (often a fetch / POST the
    // dialog guarded): outside the write scope it needs confirmation like any other write.
    if (isDialogAccept(action) && this.options.scope && !this.inWriteScope(action.pageUrl)) {
      ask.push({ rule: 'write-scope', reason: `accepting a ${action.target?.name?.match(/^OK ((w+))/)?.[1] ?? 'JavaScript'} dialog on ${originOf(action.pageUrl) || '(no page)'} (outside the task's write scope) lets the page's script continue` });
    }

    if (action.secretRef) {
      const v = this.vault;
      if (!v.has(action.secretRef)) deny.push({ rule: 'secret-missing', reason: `no secret named "${action.secretRef}" in the vault` });
      else if (!v.allowedOn(action.secretRef, action.pageUrl)) deny.push({ rule: 'secret-origin', reason: `secret "${action.secretRef}" is not bound to ${originOf(action.pageUrl) || action.pageUrl || '(no page)'}` });
      else if (t && !t.secret) ask.push({ rule: 'secret-target', reason: `secret "${action.secretRef}" would be typed into a non-secret field (${t.name ?? t.role})` });
    }

    const taint = this.safety.taint;
    if (taint.enabled) {
      let hit: TaintHit | null = null;
      let dest = '';
      if (action.kind === 'goto' && action.url) {
        dest = action.url;
        hit = taint.checkUrl(action.url, this.allowFlow(action.url));
        // Same-origin open redirect: the nested URL is where the data really goes.
        for (const n of hit ? [] : nestedUrls(action.url)) {
          hit = taint.checkUrl(n, this.allowFlow(n));
          if (hit) {
            dest = n;
            break;
          }
        }
      } else if ((action.kind === 'fill' || action.kind === 'type') && secret.value && !action.secretRef) {
        dest = t?.form?.action || action.pageUrl;
        hit = taint.checkValue(secret.value, originOf(dest), 'value', this.allowFlow(dest));
      }
      if (hit) (taint.mode === 'deny' ? deny : ask).push(this.taintFinding(hit, dest));
    }

    if (this.safety.ruleOfTwo().held === 2 && this.isExternalAction(action)) {
      const r = this.safety.ruleOfTwo();
      ask.push({
        rule: 'rule-of-two',
        reason: `session has read untrusted content (${r.untrustedSources.slice(-2).join(', ')}) and has sensitive access (${r.sensitiveReasons.slice(0, 2).join('; ')}); this action changes state or communicates externally`,
      });
    }

    const verdict = await this.gate.beforeAction(action);
    if (verdict.decision === 'deny') deny.push({ rule: 'gate', reason: verdict.reason });
    else if (verdict.decision === 'needsConfirmation') ask.push({ rule: 'gate', reason: verdict.reason });

    const destination = action.destination ?? (action.kind === 'goto' ? action.url : t?.form && t.submits ? t.form.action : t?.href);
    if (deny.length) {
      const reason = deny.map((d) => d.reason).join('; ');
      await this.audit({ action: action.kind, sessionId: action.sessionId, outcome: 'denied', url: action.pageUrl || action.url, destination, ref: action.ref, secretRef: action.secretRef, rules: deny.map((d) => d.rule), reason });
      throw new PolicyViolationError(deny[0]!.rule, action.url ?? action.pageUrl, reason);
    }
    if (!ask.length) return;
    const summary = this.buildSummary(action, ask, destination, secret.value);
    const answer = await this.askHuman(action, summary);
    const approved = answer !== false;
    await this.audit({
      action: action.kind,
      sessionId: action.sessionId,
      outcome: approved ? 'confirmed' : 'rejected',
      url: action.pageUrl || action.url,
      destination,
      ref: action.ref,
      secretRef: action.secretRef,
      rules: summary.rules,
      reason: summary.reasons.join('; '),
    });
    if (!approved) throw new ConfirmationRequiredError(action, `${summary.reasons.join('; ')} [rules: ${summary.rules.join(', ')}]`);
    // A person's approval covers requests this action causes towards its destination (or, when
    // it names none, the page it happens on), during the action window only (authorizeRequest).
    // Never for evaluate (the human approved running script, not the requests it makes: those
    // are checked one by one) and never for automatic approvals (no person saw anything).
    if (answer !== true || action.kind === 'evaluate') return;
    const approvedOrigin = originOf(destination) || originOf(action.pageUrl);
    if (approvedOrigin) this.safety.preApprove(approvedOrigin);
  }

  /**
   * Network-layer authorisation for engines that intercept requests (Chromium): task read
   * scope for documents, write scope and cross-origin POST for state-changing requests, the
   * Rule of Two for requests caused by agent actions, and taint for requests made while the
   * agent's `evaluate()` runs. Never throws; confirmation happens inline.
   */
  async authorizeRequest(r: NetworkRequestInfo): Promise<PolicyDecision> {
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      return { allowed: false, rule: 'invalid-url', reason: `not a valid URL: ${r.url}` };
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'ws:' && u.protocol !== 'wss:') return ALLOW;
    const origin = u.origin;
    const page = originOf(r.pageUrl);
    const method = r.method.toUpperCase();
    const s = this.options.scope;
    if (s && (r.document || s.subresources === 'read') && !this.inReadScope(r.url)) {
      return this.blockRequest(r, 'read-scope', `${origin} is outside the task's read scope`);
    }
    const ask: Finding[] = [];
    // Pre-approval (a human just approved an agent action towards this origin) only covers
    // requests made while that action runs, never background requests from the page.
    const pre = r.window !== 'none' && this.safety.isPreApproved(origin);
    if (!NON_STATE_METHODS.has(method) && !pre) {
      if (s && !this.inWriteScope(r.url)) {
        if (r.window === 'none') return this.blockRequest(r, 'write-scope', `${method} to ${origin} (outside the write scope) not caused by an agent action`);
        ask.push({ rule: 'write-scope', reason: `${method} to ${origin} is outside the task's write scope` });
      }
      if (r.document && page && origin !== page) ask.push({ rule: 'cross-origin-post', reason: `page submits a ${method} form to another origin (${origin})` });
      if (r.window !== 'none' && this.safety.ruleOfTwo().held === 2) {
        ask.push({ rule: 'rule-of-two', reason: `${method} request to ${origin} while the session holds untrusted input and sensitive access` });
      }
    }
    // Taint: requests the agent's evaluate() makes, and documents an agent action loads,
    // including every redirect hop (a same-origin open redirect to another origin).
    const taintWindow = r.window === 'evaluate' || (r.window === 'action' && r.document && !pre);
    if (taintWindow && origin !== page && this.safety.taint.enabled) {
      const hit = this.safety.taint.checkUrl(r.url, this.allowFlow(r.url));
      if (hit) {
        const f = this.taintFinding(hit, r.url);
        if (this.safety.taint.mode === 'deny') return this.blockRequest(r, f.rule, f.reason);
        ask.push(f);
      }
    }
    if (!ask.length) return ALLOW;
    const key = `${origin}|${ask.map((a) => a.rule).join(',')}`;
    const until = this.rejectedUntil.get(key);
    if (until && until > Date.now()) return this.blockRequest(r, 'confirmation-rejected', ask.map((a) => a.reason).join('; '));
    const action: GateAction = { kind: 'request', sessionId: r.sessionId, pageUrl: r.pageUrl, engine: r.engine, url: r.url, method, destination: r.url };
    const summary = this.buildSummary(action, ask, r.url, undefined, r.postDataLength);
    const answer = await this.askHuman(action, summary);
    const approved = answer !== false;
    await this.audit({ action: 'request', sessionId: r.sessionId, outcome: approved ? 'confirmed' : 'rejected', url: r.pageUrl, destination: r.url, method, rules: summary.rules, reason: summary.reasons.join('; ') });
    if (approved) {
      if (answer === true) this.safety.preApprove(origin);
      return ALLOW;
    }
    this.rejectedUntil.set(key, Date.now() + 5000);
    return { allowed: false, rule: ask[0]!.rule, reason: `${summary.reasons.join('; ')} (confirmation rejected)` };
  }

  /**
   * Forget recent network-layer rejections (normally a rejected request is refused without
   * asking again for a few seconds). Confirmation channels that answer "not yet" (MCP
   * confirm tokens) call this when the human's approval arrives.
   */
  resetRejections(): void {
    this.rejectedUntil.clear();
  }

  /** Confirmation for a download (engines call this before saving anything). */
  async authorizeDownload(sessionId: string, pageUrl: string, url: string, filename: string): Promise<boolean> {
    if (!this.options.downloads?.dir) return false;
    const action: GateAction = { kind: 'download', sessionId, pageUrl, url, destination: url };
    const verdict = await this.gate.beforeAction(action);
    if (verdict.decision === 'deny') {
      await this.audit({ action: 'download', sessionId, outcome: 'denied', url: pageUrl, destination: url, rules: ['gate'], reason: verdict.reason });
      return false;
    }
    if (verdict.decision === 'allow') return true;
    const summary = this.buildSummary(action, [{ rule: 'gate', reason: verdict.reason }], url);
    summary.data.push({ field: 'file name', value: filename.slice(0, 200), masked: false });
    summary.text += `\n  file name: ${filename.slice(0, 200)}`;
    const ok = (await this.askHuman(action, summary)) !== false;
    await this.audit({ action: 'download', sessionId, outcome: ok ? 'confirmed' : 'rejected', url: pageUrl, destination: url, rules: ['gate'], reason: verdict.reason });
    return ok;
  }

  private async blockRequest(r: NetworkRequestInfo, rule: string, reason: string): Promise<PolicyDecision> {
    await this.audit({ action: 'request', sessionId: r.sessionId, outcome: 'blocked', url: r.pageUrl, destination: r.url, method: r.method, rules: [rule], reason });
    return { allowed: false, rule, reason };
  }

  /** Serialise confirmations (one question at a time) and fail closed without a handler. */
  private askHuman(action: GateAction, summary: ConfirmationSummary): Promise<ConfirmAnswer> {
    const run = async (): Promise<ConfirmAnswer> => {
      let answer: ConfirmAnswer = false;
      if (this.options.confirm) {
        try {
          const r = await this.options.confirm(action, summary.reasons.join('; '), summary);
          answer = r === true || r === 'auto' ? r : false;
        } catch {
          answer = false;
        }
      }
      this.safety.recordDecision(action.kind, answer !== false, summary.rules, summary.destination ? originOf(summary.destination) || summary.destination : undefined);
      return answer;
    };
    const p = this.confirmQueue.then(run, run);
    this.confirmQueue = p.catch(() => undefined);
    return p;
  }

  /** Build the human-facing summary: exact destination and data, secrets masked. */
  buildSummary(action: GateAction, findings: Finding[], destination: string | undefined, value?: string, bodyLength?: number): ConfirmationSummary {
    const t = action.target;
    const data: ConfirmationData[] = [];
    if ((action.kind === 'fill' || action.kind === 'type') && (value !== undefined || action.secretRef)) {
      const field = t?.name ?? t?.role ?? action.ref ?? 'field';
      if (action.secretRef) data.push({ field, value: `secret:${action.secretRef} (value hidden)`, masked: true });
      // Secret fields, and prompt() answers (dialog text is read by the page's script), are masked.
      else if (t?.secret || (t?.tag === 'dialog' && t.ref === 'dialog')) data.push({ field, value: maskValue(value ?? ''), masked: true });
      else data.push({ field, value: this.safety.secrets.scrub(redact((value ?? '').slice(0, 300))), masked: false });
    }
    if (t?.form?.data && (t.submits || action.kind === 'click')) {
      for (const d of t.form.data) {
        data.push(d.secret ? { field: d.name, value: '•••••• (hidden)', masked: true } : { field: d.name, value: this.safety.secrets.scrub(redact(d.value)), masked: false });
      }
    }
    if (bodyLength) data.push({ field: 'request body', value: `${bodyLength} bytes`, masked: true });
    const target = t ? `${t.role}${t.name ? ` "${t.name}"` : ''}${action.ref ? ` [${action.ref}]` : ''}` : undefined;
    const rules = [...new Set(findings.map((f) => f.rule))];
    const reasons = findings.map((f) => f.reason);
    const lines = [
      `Confirm ${action.kind}${action.method ? ` ${action.method}` : ''}${target ? ` on ${target}` : ''}`,
      `  page:        ${action.pageUrl || '(none)'}`,
    ];
    if (destination) lines.push(`  destination: ${destination}`);
    for (const d of data) lines.push(`  data:        ${d.field} = ${d.value}`);
    for (const f of findings) lines.push(`  why:         [${f.rule}] ${f.reason}`);
    return { action: action.kind, page: action.pageUrl, destination, method: action.method, target, data, rules, reasons, text: lines.join('\n') };
  }

  async audit(entry: Omit<AuditEntry, 'ts'> & { ts?: string }): Promise<void> {
    const e: AuditEntry = { ts: entry.ts ?? new Date().toISOString(), ...entry } as AuditEntry;
    const clean = Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as unknown as AuditEntry;
    if (clean.reason) clean.reason = this.safety.secrets.scrub(clean.reason);
    if (clean.url) clean.url = this.safety.secrets.scrub(clean.url);
    if (clean.destination) clean.destination = this.safety.secrets.scrub(clean.destination);
    if (clean.error) clean.error = this.safety.secrets.scrub(clean.error);
    await this.auditSink.write(clean);
  }
}
