/**
 * CDP command filter for `und serve`. Every client message passes through `filterCommand`
 * before it reaches Chromium, whether it is sent on the root connection or on a flattened
 * target session (`sessionId`): the same rules apply to both.
 *
 * The filter is deny-by-default. A command is forwarded only if its domain is on the
 * allowlist below (and the method is not on a per-method deny list), or the method itself is
 * allowlisted (the `Target` and `Browser` domains are method-allowlisted because they act on
 * the whole browser). Some allowed methods are checked or rewritten:
 *
 * | Method | Action | Why |
 * |---|---|---|
 * | `Target.sendMessageToTarget` | refused | tunnels commands past this filter (non-flattened sessions) |
 * | `Target.attachToTarget`, `Target.setAutoAttach` with `flatten: false` | refused; a missing `flatten` is forced to `true` | only flattened sessions, whose messages we filter, may exist |
 * | `Target.detachFromTarget` | `sessionId` required | the server's own watchdog sessions can't be detached by target id |
 * | `Page.navigate`, `Target.createTarget` (`url`) | policy check (navigation) | `file:`, `chrome:`, private IPs, blocklist, origin allowlist |
 * | `Network.loadNetworkResource`, `Fetch.continueRequest`, `Network.continueInterceptedRequest` (`url`) | policy check (request) | browser-side loads / URL rewrites to `file:` or private targets |
 * | `Browser.setDownloadBehavior`, `Page.setDownloadBehavior` | rewritten to `deny` | would write files to arbitrary server paths |
 * | `Input.dispatchDragEvent` with `data.files` | refused | drops files from the server's disk into a page |
 * | `DOM.setFileInputFiles`, `DOM.getFileInfo` | refused | uploads files from the server's disk into a page / reveals server paths |
 * | `Target.createBrowserContext` with `proxyServer`/`proxyBypassList`/`originsWithUniversalNetworkAccess` | refused | bypasses the policy proxy / same-origin policy |
 * | `Tracing.*` | refused unless `allowTracing` (`--allow-tracing`) | a trace (`Tracing.start` + `IO.read`) contains the browser's command line: user name, home and profile paths, the policy proxy's port |
 * | `Browser.grantPermissions`, `Browser.setPermission` | clipboard permissions removed / refused | a granted clipboard reaches the real system clipboard (headed, and headless on some platforms) |
 * | `Emulation.setUserAgentOverride`, `Network.setUserAgentOverride`, `User-Agent` in `Network.setExtraHTTPHeaders`, `Fetch.continueRequest`, `Network.continueInterceptedRequest` | rewritten | our product token is appended (honest identity) |
 *
 * Everything else outside the allowlist is refused, including `Target.exposeDevToolsProtocol`,
 * `Target.setRemoteLocations`, `Target.openDevTools`, `Target.attachToBrowserTarget`,
 * `Browser.crash*`, `Browser.executeBrowserCommand`, `Browser.getBrowserCommandLine`,
 * `SystemInfo.*`, `Tethering.*`, `Extensions.*`, `PWA.*`, `Cast.*`, `FileSystem.*`, `Memory.*`,
 * `ServiceWorker.inspectWorker` and any domain added to Chromium in the future.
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

export interface FilterOptions {
  /** Forward `Tracing.*` (`und serve --allow-tracing`). Default false: traces reveal the server's command line. */
  allowTracing?: boolean;
}

/** Clipboard permissions (Browser.grantPermissions names and Browser.setPermission descriptor names). */
const CLIPBOARD_PERMISSIONS = new Set(['clipboardReadWrite', 'clipboardSanitizedWrite', 'clipboard-read', 'clipboard-write']);

export type FilterResult = { action: 'forward'; message: CdpMessage; note?: string } | { action: 'reject'; reason: string };

/**
 * Domains whose commands only act on the client's own pages, workers and browser contexts.
 * Verified against puppeteer-core and playwright-core (see tests/serve-security.test.ts).
 */
const ALLOWED_DOMAINS = new Set([
  'Accessibility',
  'Animation',
  'Audits',
  'CSS',
  'CacheStorage',
  'Console',
  'DOM',
  'DOMDebugger',
  'DOMSnapshot',
  'DOMStorage',
  'Debugger',
  'DeviceOrientation',
  'Emulation',
  'EventBreakpoints',
  'Fetch',
  'HeadlessExperimental',
  'HeapProfiler',
  'IO',
  'IndexedDB',
  'Input',
  'Inspector',
  'LayerTree',
  'Log',
  'Media',
  'Network',
  'Overlay',
  'Page',
  'Performance',
  'PerformanceTimeline',
  'Profiler',
  'Runtime',
  'Schema',
  'Security',
  'ServiceWorker',
  'Storage',
  'WebAuthn',
  // Page-declared agent tools (navigator.modelContext); Puppeteer and Playwright enable it on every page.
  'WebMCP',
]);

/** Methods of otherwise allowed domains that are refused. */
const DENIED_METHODS = new Set(['DOM.setFileInputFiles', 'DOM.getFileInfo', 'ServiceWorker.inspectWorker']);

/** Methods allowed in method-allowlisted domains (browser-wide control). */
const ALLOWED_METHODS = new Set([
  'Target.activateTarget',
  'Target.attachToTarget',
  'Target.autoAttachRelated',
  'Target.closeTarget',
  'Target.createBrowserContext',
  'Target.createTarget',
  'Target.detachFromTarget',
  'Target.disposeBrowserContext',
  'Target.getBrowserContexts',
  'Target.getTargetInfo',
  'Target.getTargets',
  'Target.setAutoAttach',
  'Target.setDiscoverTargets',
  'Browser.cancelDownload',
  'Browser.close',
  'Browser.getVersion',
  'Browser.getWindowBounds',
  'Browser.getWindowForTarget',
  'Browser.grantPermissions',
  'Browser.resetPermissions',
  'Browser.setContentsSize',
  'Browser.setDownloadBehavior',
  'Browser.setPermission',
  'Browser.setWindowBounds',
]);

/** The allowlist and the methods we rewrite or check; exported for docs/tests. */
export const FILTERED_METHODS = {
  allowedDomains: [...ALLOWED_DOMAINS],
  allowedMethods: [...ALLOWED_METHODS],
  denied: [...DENIED_METHODS, 'Target.sendMessageToTarget'],
  /** Allowed only with `allowTracing`. */
  optIn: ['Tracing.*'],
  navigationChecked: ['Page.navigate', 'Target.createTarget'],
  requestChecked: ['Network.loadNetworkResource', 'Fetch.continueRequest', 'Network.continueInterceptedRequest'],
  rewritten: [
    'Browser.setDownloadBehavior',
    'Page.setDownloadBehavior',
    'Emulation.setUserAgentOverride',
    'Network.setUserAgentOverride',
    'Network.setExtraHTTPHeaders',
    'Fetch.continueRequest',
    'Network.continueInterceptedRequest',
    'Target.attachToTarget',
    'Target.setAutoAttach',
  ],
  conditional: ['Target.createBrowserContext', 'Input.dispatchDragEvent', 'Target.detachFromTarget', 'Browser.grantPermissions', 'Browser.setPermission'],
};

/** Schemes a frame, worker or target must never end up on (the server's watchdog closes such pages). */
export const FORBIDDEN_TARGET_SCHEMES = new Set(['file:', 'chrome:', 'chrome-untrusted:', 'chrome-extension:', 'chrome-search:', 'devtools:', 'view-source:', 'edge:', 'filesystem:']);

/** Is `url` on a forbidden scheme (also inside a `blob:` wrapper)? */
export function isForbiddenUrl(url: string | undefined): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (FORBIDDEN_TARGET_SCHEMES.has(u.protocol)) return true;
  if (u.protocol === 'blob:') return isForbiddenUrl(url.slice(5));
  return false;
}

/** Is `method` on the allowlist (ignoring per-method checks)? */
export function isAllowedMethod(method: string): boolean {
  if (DENIED_METHODS.has(method)) return false;
  if (ALLOWED_METHODS.has(method)) return true;
  const dot = method.indexOf('.');
  if (dot <= 0) return false;
  return ALLOWED_DOMAINS.has(method.slice(0, dot));
}

/** Header objects (`{ name: value }`): append our token to any User-Agent value. */
function honestHeaderObject(h: unknown): Record<string, unknown> | undefined {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return undefined;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
    if (k.toLowerCase() === 'user-agent' && typeof v === 'string') {
      const nv = honestUserAgent(v);
      if (nv !== v) changed = true;
      out[k] = nv;
    } else out[k] = v;
  }
  return changed ? out : undefined;
}

/** Header arrays (`[{ name, value }]`, Fetch domain): append our token to any User-Agent value. */
function honestHeaderArray(h: unknown): unknown[] | undefined {
  if (!Array.isArray(h)) return undefined;
  let changed = false;
  const out = h.map((e: unknown) => {
    const entry = e as { name?: unknown; value?: unknown } | null;
    if (entry && typeof entry.name === 'string' && entry.name.toLowerCase() === 'user-agent' && typeof entry.value === 'string') {
      const nv = honestUserAgent(entry.value);
      if (nv !== entry.value) {
        changed = true;
        return { ...entry, value: nv };
      }
    }
    return e;
  });
  return changed ? out : undefined;
}

export async function filterCommand(msg: CdpMessage, policy: Policy, opts: FilterOptions = {}): Promise<FilterResult> {
  const method = msg.method;
  if (typeof method !== 'string') return { action: 'reject', reason: 'missing method' };
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (method.startsWith('Tracing.')) {
    if (opts.allowTracing) return { action: 'forward', message: msg };
    return {
      action: 'reject',
      reason: `${method} is not allowed by und serve: Chromium traces include the server's command line (user name, home and profile paths, proxy port). Start und serve with --allow-tracing to permit it. (Playwright's context.tracing works without it; browser.startTracing() and Puppeteer page.tracing need it.)`,
    };
  }
  if (method === 'Target.sendMessageToTarget') {
    return { action: 'reject', reason: 'Target.sendMessageToTarget is not allowed by und serve (use flattened sessions)' };
  }
  if (method === 'DOM.setFileInputFiles') {
    return {
      action: 'reject',
      reason:
        'DOM.setFileInputFiles is not allowed by und serve (it would read files from the server\'s disk). Send the file contents instead: Playwright locator.setInputFiles({ name, mimeType, buffer }) works over und serve',
    };
  }
  if (!isAllowedMethod(method)) return { action: 'reject', reason: `${method} is not allowed by und serve` };
  let out: Record<string, unknown> | undefined;
  switch (method) {
    case 'Target.attachToTarget':
    case 'Target.setAutoAttach': {
      if (params.flatten === false) return { action: 'reject', reason: `${method} with flatten: false is not allowed by und serve (only flattened sessions are filtered)` };
      if (params.flatten !== true) out = { ...params, flatten: true };
      break;
    }
    case 'Target.detachFromTarget': {
      if (typeof params.sessionId !== 'string') return { action: 'reject', reason: 'Target.detachFromTarget needs a sessionId under und serve' };
      break;
    }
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
      if (typeof params.url === 'string') {
        const d = await policy.checkUrl(params.url, 'request');
        if (!d.allowed) return { action: 'reject', reason: `blocked by policy (${d.rule}): ${d.reason}` };
      }
      if (method === 'Fetch.continueRequest') {
        const h = honestHeaderArray(params.headers);
        if (h) out = { ...params, headers: h };
      } else if (method === 'Network.continueInterceptedRequest') {
        const h = honestHeaderObject(params.headers);
        if (h) out = { ...params, headers: h };
      }
      break;
    }
    case 'Network.setExtraHTTPHeaders': {
      const h = honestHeaderObject(params.headers);
      if (h) out = { ...params, headers: h };
      break;
    }
    case 'Browser.setDownloadBehavior':
    case 'Page.setDownloadBehavior': {
      const p: Record<string, unknown> = { behavior: 'deny' };
      if (params.browserContextId !== undefined) p.browserContextId = params.browserContextId;
      if (params.eventsEnabled !== undefined) p.eventsEnabled = params.eventsEnabled;
      return { action: 'forward', message: { ...msg, params: p }, note: 'downloads are disabled by und serve' };
    }
    case 'Input.dispatchDragEvent': {
      const data = params.data as { files?: unknown } | undefined;
      if (data && data.files !== undefined && !(Array.isArray(data.files) && data.files.length === 0)) {
        return { action: 'reject', reason: 'Input.dispatchDragEvent with data.files is not allowed by und serve (would read files from the server)' };
      }
      break;
    }
    case 'Target.createBrowserContext': {
      for (const k of ['proxyServer', 'proxyBypassList', 'originsWithUniversalNetworkAccess']) {
        if (params[k] !== undefined && params[k] !== '' && !(Array.isArray(params[k]) && (params[k] as unknown[]).length === 0)) {
          return { action: 'reject', reason: `Target.createBrowserContext: ${k} is not allowed by und serve (all traffic goes through the policy proxy)` };
        }
      }
      break;
    }
    case 'Browser.grantPermissions': {
      // The clipboard is the machine's, not the session's: never granted to served pages.
      if (Array.isArray(params.permissions) && params.permissions.some((p) => CLIPBOARD_PERMISSIONS.has(p as string))) {
        out = { ...params, permissions: params.permissions.filter((p) => !CLIPBOARD_PERMISSIONS.has(p as string)) };
        return { action: 'forward', message: { ...msg, params: out }, note: 'clipboard permissions are not granted by und serve' };
      }
      break;
    }
    case 'Browser.setPermission': {
      const name = (params.permission as { name?: unknown } | undefined)?.name;
      if (typeof name === 'string' && CLIPBOARD_PERMISSIONS.has(name) && params.setting !== 'denied') {
        return { action: 'reject', reason: `Browser.setPermission: ${name} is not allowed by und serve (the clipboard is the server machine's)` };
      }
      break;
    }
    case 'Emulation.setUserAgentOverride':
    case 'Network.setUserAgentOverride': {
      if (typeof params.userAgent === 'string' && params.userAgent !== '') out = { ...params, userAgent: honestUserAgent(params.userAgent) };
      break;
    }
  }
  return { action: 'forward', message: out ? { ...msg, params: out } : msg };
}
