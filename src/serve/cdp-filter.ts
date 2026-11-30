/**
 * CDP method filter for `und serve`. Every client message passes through `filterCommand`
 * before it reaches Chromium. The default is to forward: Puppeteer and Playwright use a
 * large part of the protocol and most of it only affects the client's own pages. What we
 * block or rewrite is what could escape the sandbox we promise:
 *
 * | Method | Action | Why |
 * |---|---|---|
 * | `Page.navigate`, `Target.createTarget` (`url`) | policy check (navigation) | file:, chrome:, private IPs, blocklist, origin allowlist |
 * | `Network.loadNetworkResource`, `Fetch.continueRequest` / `Network.continueInterceptedRequest` (`url`) | policy check (request) | browser-side fetch / URL rewrite to file: or private targets |
 * | `Browser.setDownloadBehavior`, `Page.setDownloadBehavior` | rewritten to `deny` | would write files to arbitrary server paths |
 * | `DOM.setFileInputFiles` | denied | uploads files from the server's disk into a page |
 * | `Target.createBrowserContext` with `proxyServer`/`proxyBypassList`/`originsWithUniversalNetworkAccess` | denied | bypasses the policy proxy / same-origin policy |
 * | `Target.exposeDevToolsProtocol` | denied | hands CDP to page JavaScript, bypassing this filter |
 * | `Target.setRemoteLocations` | denied | makes the browser dial arbitrary host:port |
 * | `Browser.crash`, `Browser.crashGpuProcess`, `Browser.executeBrowserCommand` | denied | process control |
 * | `Browser.getBrowserCommandLine`, `SystemInfo.getProcessInfo` | denied | leaks server paths, flags, processes |
 * | `Tethering.*` | denied | binds ports on the server |
 * | `Extensions.*`, `PWA.*` | denied | loads extensions / installs apps from server paths |
 * | `Emulation.setUserAgentOverride`, `Network.setUserAgentOverride` | rewritten | our product token is appended (honest identity) |
 *
 * Not filtered, by decision: `Runtime.*`/`Input.*`/`Emulation.*` (the client's own pages),
 * `Fetch.*` interception (traffic still goes through the proxy), `Network.setBypassServiceWorker`
 * (only changes whether SWs see requests; the proxy still sees them), `Security.setIgnoreCertificateErrors`
 * (affects only the client's view of TLS), `Browser.close` (ends the client's own browser).
 */
import type { Policy } from '../policy/policy.js';
import { honestUserAgent } from '../identity/user-agent.js';

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  [k: string]: unknown;
}

export type FilterResult = { action: 'forward'; message: CdpMessage; note?: string } | { action: 'reject'; reason: string };

const DENIED_EXACT = new Set([
  'DOM.setFileInputFiles',
  'Target.exposeDevToolsProtocol',
  'Target.setRemoteLocations',
  'Browser.crash',
  'Browser.crashGpuProcess',
  'Browser.executeBrowserCommand',
  'Browser.getBrowserCommandLine',
  'SystemInfo.getProcessInfo',
]);
const DENIED_DOMAINS = new Set(['Tethering', 'Extensions', 'PWA']);

/** Methods we rewrite or check; exported for docs/tests. */
export const FILTERED_METHODS = {
  denied: [...DENIED_EXACT, ...[...DENIED_DOMAINS].map((d) => `${d}.*`)],
  navigationChecked: ['Page.navigate', 'Target.createTarget'],
  requestChecked: ['Network.loadNetworkResource', 'Fetch.continueRequest', 'Network.continueInterceptedRequest'],
  rewritten: ['Browser.setDownloadBehavior', 'Page.setDownloadBehavior', 'Emulation.setUserAgentOverride', 'Network.setUserAgentOverride'],
  conditional: ['Target.createBrowserContext'],
};

/** Schemes a page target must never end up on (watchdog in the server closes such targets). */
export const FORBIDDEN_TARGET_SCHEMES = new Set(['file:', 'chrome:', 'chrome-untrusted:', 'chrome-extension:', 'devtools:', 'view-source:', 'edge:', 'filesystem:']);

export async function filterCommand(msg: CdpMessage, policy: Policy): Promise<FilterResult> {
  const method = msg.method;
  if (typeof method !== 'string') return { action: 'reject', reason: 'missing method' };
  const params = (msg.params ?? {}) as Record<string, unknown>;
  const domain = method.split('.')[0]!;
  if (DENIED_EXACT.has(method) || DENIED_DOMAINS.has(domain)) {
    return { action: 'reject', reason: `${method} is not allowed by und serve` };
  }
  switch (method) {
    case 'Page.navigate':
    case 'Target.createTarget': {
      const url = typeof params.url === 'string' ? params.url : '';
      if (method === 'Target.createTarget' && (url === '' || url === 'about:blank')) break;
      const d = await policy.checkUrl(url, 'navigation');
      if (!d.allowed) return { action: 'reject', reason: `blocked by policy (${d.rule}): ${d.reason}` };
      break;
    }
    case 'Network.loadNetworkResource':
    case 'Fetch.continueRequest':
    case 'Network.continueInterceptedRequest': {
      if (typeof params.url !== 'string') break; // continue without rewriting the URL
      const d = await policy.checkUrl(params.url, 'request');
      if (!d.allowed) return { action: 'reject', reason: `blocked by policy (${d.rule}): ${d.reason}` };
      break;
    }
    case 'Browser.setDownloadBehavior':
    case 'Page.setDownloadBehavior': {
      const p: Record<string, unknown> = { behavior: 'deny' };
      if (params.browserContextId !== undefined) p.browserContextId = params.browserContextId;
      if (params.eventsEnabled !== undefined) p.eventsEnabled = params.eventsEnabled;
      return { action: 'forward', message: { ...msg, params: p }, note: 'downloads are disabled by und serve' };
    }
    case 'Target.createBrowserContext': {
      for (const k of ['proxyServer', 'proxyBypassList', 'originsWithUniversalNetworkAccess']) {
        if (params[k] !== undefined && params[k] !== '' && !(Array.isArray(params[k]) && (params[k] as unknown[]).length === 0)) {
          return { action: 'reject', reason: `Target.createBrowserContext: ${k} is not allowed by und serve (all traffic goes through the policy proxy)` };
        }
      }
      break;
    }
    case 'Emulation.setUserAgentOverride':
    case 'Network.setUserAgentOverride': {
      if (typeof params.userAgent === 'string' && params.userAgent !== '') {
        return { action: 'forward', message: { ...msg, params: { ...params, userAgent: honestUserAgent(params.userAgent) } } };
      }
      break;
    }
  }
  return { action: 'forward', message: msg };
}
