/**
 * URL watchdog for `und serve`, on private CDP sessions that are never forwarded to the
 * client. A browser-level session discovers every target and auto-attaches every page; each
 * page (and each out-of-process iframe) session enables `Page` events and auto-attaches its
 * iframes and workers in turn. Any target, frame or worker that ends up on a forbidden
 * scheme (`file:`, `chrome:`, `devtools:`, ...; see FORBIDDEN_TARGET_SCHEMES) closes the
 * top-level page it belongs to, however it got there.
 *
 * This is defence in depth: the CDP filter and Chromium itself already refuse the known
 * ways onto those URLs. It reacts to events, so a page could run for the few milliseconds
 * between the navigation and the close.
 *
 * Document gate (`checkDocument`, when the policy has a task read scope or an origin
 * allowlist): every page and iframe session intercepts its own document requests
 * (`Fetch.enable` for resource type Document) and refuses those outside the scope with
 * `Fetch.failRequest` (net::ERR_BLOCKED_BY_CLIENT). That covers navigations the CDP filter
 * never sees: link clicks, form submissions, `location = ...` from page script, redirects
 * and window.open. New targets are attached paused (`waitForDebuggerOnStart`) and resumed
 * only after interception is on, so a popup cannot load before the gate is in place.
 *
 * Downloads: they are denied for every context; each attempt is reported (`onDownload`).
 */
import type { CdpMessage } from './cdp-filter.js';
import { isForbiddenUrl } from './cdp-filter.js';

interface TargetInfo {
  targetId?: string;
  url?: string;
  type?: string;
}

export type WatchdogSend = (method: string, params: Record<string, unknown>, sessionId: string) => void;

export type DocumentVerdict = { allowed: true } | { allowed: false; rule: string; reason: string };

export interface WatchdogOptions {
  /** Decide a document request (top-level navigation or iframe). Without it documents are not intercepted. */
  checkDocument?: (url: string, topLevel: boolean) => DocumentVerdict;
  /** A document request was refused. */
  onBlocked?: (url: string, rule: string, reason: string) => void;
  /** A download was attempted (and denied). */
  onDownload?: (url: string, filename?: string) => void;
}

export class TargetWatchdog {
  /** Sessions owned by the watchdog (root + one per page, frame and worker). */
  readonly own = new Set<string>();
  /** Watchdog session -> top-level page target it belongs to. */
  private readonly pageOf = new Map<string, string>();
  /** Download guids already reported (Browser.* and Page.* both announce a download). */
  private readonly downloads = new Set<string>();

  /** Watchdog session -> its target id (a page's main frame id is its target id). */
  private readonly targetOf = new Map<string, string>();

  constructor(
    readonly rootSession: string,
    private readonly send: WatchdogSend,
    private readonly log: (line: string) => void = () => undefined,
    private readonly opts: WatchdogOptions = {},
  ) {
    this.own.add(rootSession);
  }

  private get gating(): boolean {
    return this.opts.checkDocument !== undefined;
  }

  /** Start discovering and auto-attaching targets. */
  start(): void {
    this.send('Target.setDiscoverTargets', { discover: true }, this.rootSession);
    this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: this.gating, flatten: true }, this.rootSession);
    // Download attempts are reported to this session (behaviour stays "deny").
    this.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }, this.rootSession);
  }

  owns(sessionId: string | undefined): boolean {
    return typeof sessionId === 'string' && this.own.has(sessionId);
  }

  private close(url: string, ...targets: (string | undefined)[]): void {
    this.log(`closing target on forbidden URL ${url}`);
    for (const t of new Set(targets)) if (t) this.send('Target.closeTarget', { targetId: t }, this.rootSession);
  }

  /** Handle a message that arrived on one of our sessions. */
  handle(m: CdpMessage): void {
    const p = (m.params ?? {}) as Record<string, unknown>;
    switch (m.method) {
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged': {
        const info = p.targetInfo as TargetInfo | undefined;
        if (info?.targetId && isForbiddenUrl(info.url)) this.close(info.url!, info.targetId);
        return;
      }
      case 'Target.attachedToTarget': {
        const child = p.sessionId as string | undefined;
        const info = (p.targetInfo ?? {}) as TargetInfo;
        if (!child) return;
        this.own.add(child);
        const parentPage = m.sessionId && m.sessionId !== this.rootSession ? this.pageOf.get(m.sessionId) : undefined;
        const page = info.type === 'page' || !parentPage ? info.targetId : parentPage;
        if (page) this.pageOf.set(child, page);
        if (info.targetId) this.targetOf.set(child, info.targetId);
        if (isForbiddenUrl(info.url)) this.close(info.url!, page, info.targetId);
        if (info.type === 'page' || info.type === 'iframe') {
          this.send('Page.enable', {}, child);
          if (this.gating) this.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] }, child);
          this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: this.gating, flatten: true }, child);
        }
        // Commands on a session run in order: interception is on before the target resumes.
        if (p.waitingForDebugger) this.send('Runtime.runIfWaitingForDebugger', {}, child);
        return;
      }
      case 'Fetch.requestPaused': {
        const sid = m.sessionId;
        if (!sid) return;
        const requestId = p.requestId as string;
        const url = ((p.request as { url?: string } | undefined)?.url ?? '') as string;
        const topLevel = p.frameId !== undefined && p.frameId === this.targetOf.get(sid) && this.pageOf.get(sid) === this.targetOf.get(sid);
        const v = /^https?:/i.test(url) && this.opts.checkDocument ? this.opts.checkDocument(url, topLevel) : ({ allowed: true } as const);
        if (v.allowed) this.send('Fetch.continueRequest', { requestId }, sid);
        else {
          this.log(`refused ${topLevel ? 'navigation' : 'frame document'} ${url}: ${v.reason}`);
          this.opts.onBlocked?.(url, v.rule, v.reason);
          this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sid);
        }
        return;
      }
      case 'Browser.downloadWillBegin':
      case 'Page.downloadWillBegin': {
        const url = p.url as string | undefined;
        const guid = p.guid as string | undefined;
        if (guid && this.downloads.has(guid)) return;
        if (guid) this.downloads.add(guid);
        if (this.downloads.size > 1000) this.downloads.clear();
        this.log(`download denied: ${url ?? '(unknown URL)'}`);
        this.opts.onDownload?.(url ?? '', p.suggestedFilename as string | undefined);
        return;
      }
      case 'Target.detachedFromTarget': {
        const child = p.sessionId as string | undefined;
        if (child && child !== this.rootSession) {
          this.own.delete(child);
          this.pageOf.delete(child);
          this.targetOf.delete(child);
        }
        return;
      }
      case 'Page.frameNavigated':
      case 'Page.frameRequestedNavigation':
      case 'Page.frameStartedNavigating':
      case 'Page.navigatedWithinDocument': {
        const url = (p.frame as { url?: string } | undefined)?.url ?? (p.url as string | undefined);
        if (url && isForbiddenUrl(url)) this.close(url, m.sessionId ? this.pageOf.get(m.sessionId) : undefined);
        return;
      }
    }
  }
}
