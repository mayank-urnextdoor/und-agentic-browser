/**
 * Live view: watch the agent's page, approve sensitive actions and take over for
 * CAPTCHA / MFA / logins, from a local browser tab.
 *
 *   const live = await startLiveView();
 *   const browser = await createBrowser({ policy: live.policyOptions({ gate: sensitiveActionGate() }) });
 *   live.attach(browser);
 *   console.error(`live view: ${live.url}`);
 *
 * or in one call: `const { browser, live } = await createLiveBrowser({ engine: 'chromium' })`.
 */
import type { BrowserOptions, UndBrowser, UndPage } from '../browser.js';
import { createBrowser } from '../browser.js';
import type { PolicyOptions } from '../policy/policy.js';
import { Policy } from '../policy/policy.js';
import type { LiveHubOptions } from './hub.js';
import { LiveHub } from './hub.js';
import type { LiveServerOptions } from './server.js';
import { LiveServer } from './server.js';

export interface LiveViewOptions extends LiveHubOptions, LiveServerOptions {}

export class LiveView {
  readonly hub: LiveHub;
  readonly server: LiveServer;

  constructor(hub: LiveHub, server: LiveServer) {
    this.hub = hub;
    this.server = server;
  }

  /** URL to open (contains the access token: treat it like a password). */
  get url(): string {
    return this.server.url;
  }
  get origin(): string {
    return this.server.origin;
  }
  get token(): string {
    return this.server.token;
  }

  /** Policy options with live confirmations and the audit tail wired in. */
  policyOptions(base: PolicyOptions = {}): PolicyOptions {
    return this.hub.policyOptions(base);
  }

  /** Observe a browser (and become its hand-off handler) or a single page. */
  attach(target: UndBrowser | UndPage): void {
    if ('newPage' in target) this.hub.attach(target);
    else this.hub.attachPage(target);
  }

  async close(): Promise<void> {
    await this.hub.close();
    await this.server.close();
  }
}

export async function startLiveView(opts: LiveViewOptions = {}): Promise<LiveView> {
  const hub = new LiveHub(opts);
  const server = new LiveServer(hub, opts);
  await server.start();
  return new LiveView(hub, server);
}

/**
 * Create a browser with a live view attached: confirmations go to the live view, the audit
 * tail is shown there, and `page.handoff()` hands the page to the human. If `policy` is a
 * Policy instance its options are reused (with the live view's confirm handler and audit tee).
 */
export async function createLiveBrowser(opts: BrowserOptions & { live?: LiveViewOptions } = {}): Promise<{ browser: UndBrowser; live: LiveView }> {
  const { live: liveOpts, ...browserOpts } = opts;
  const live = await startLiveView(liveOpts);
  try {
    const base: PolicyOptions = browserOpts.policy instanceof Policy ? { ...browserOpts.policy.options } : (browserOpts.policy ?? {});
    const browser = await createBrowser({ ...browserOpts, policy: live.policyOptions(base) });
    live.attach(browser);
    return { browser, live };
  } catch (err) {
    await live.close();
    throw err;
  }
}

export { LiveHub } from './hub.js';
export type { LiveHubOptions, LiveState, TimelineItem, PendingConfirmation, ActiveHandoff, Verdict } from './hub.js';
export { LiveServer, LIVE_CSP } from './server.js';
export type { LiveServerOptions } from './server.js';
export { summarizeAction } from './confirm.js';
export type { ConfirmSummary, ConfirmField } from './confirm.js';
export { PageMirror, playwrightPageOf } from './mirror.js';
export type { HumanInput, MirrorFrame, MirrorInfo, MirrorMode } from './mirror.js';
