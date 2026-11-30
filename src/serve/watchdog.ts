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
 */
import type { CdpMessage } from './cdp-filter.js';
import { isForbiddenUrl } from './cdp-filter.js';

interface TargetInfo {
  targetId?: string;
  url?: string;
  type?: string;
}

export type WatchdogSend = (method: string, params: Record<string, unknown>, sessionId: string) => void;

export class TargetWatchdog {
  /** Sessions owned by the watchdog (root + one per page, frame and worker). */
  readonly own = new Set<string>();
  /** Watchdog session -> top-level page target it belongs to. */
  private readonly pageOf = new Map<string, string>();

  constructor(
    readonly rootSession: string,
    private readonly send: WatchdogSend,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.own.add(rootSession);
  }

  /** Start discovering and auto-attaching targets. */
  start(): void {
    this.send('Target.setDiscoverTargets', { discover: true }, this.rootSession);
    this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, this.rootSession);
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
        if (isForbiddenUrl(info.url)) this.close(info.url!, page, info.targetId);
        if (info.type === 'page' || info.type === 'iframe') {
          this.send('Page.enable', {}, child);
          this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, child);
        }
        return;
      }
      case 'Target.detachedFromTarget': {
        const child = p.sessionId as string | undefined;
        if (child && child !== this.rootSession) {
          this.own.delete(child);
          this.pageOf.delete(child);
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
