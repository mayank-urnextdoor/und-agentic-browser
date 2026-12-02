# `und serve`: a policy-enforcing CDP endpoint

`und serve` exposes a Chrome DevTools Protocol endpoint that Puppeteer and Playwright can
connect to, with und's safety layer in front of it.

```sh
und serve                                    # http://127.0.0.1:9222, no token (loopback only)
und serve --host 0.0.0.0 --token generate    # prints a random token; required off loopback
UND_SERVE_TOKEN=... und serve --host 0.0.0.0 --max-sessions 8 --idle-timeout 120
```

```ts
// Puppeteer
const browser = await puppeteer.connect({ browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser?token=TOKEN' });
// or: puppeteer.connect({ browserURL: 'http://127.0.0.1:9222', headers: { Authorization: 'Bearer TOKEN' } })

// Playwright
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222', { headers: { Authorization: 'Bearer TOKEN' } });
```

## Design

```text
client ──WS──▶ und serve: token, Host/Origin checks, CDP filter ──pipe──▶ Chromium (fresh per connection)
                                                                          │ all HTTP(S), WS
                         loopback policy proxy (SSRF, schemes, blocklist) ◀┘
```

- **One fresh Chromium per WebSocket connection**, with its own temporary profile, deleted
  afterwards. Connections never share cookies, storage, cache, service workers or targets.
  This costs a browser launch per connection (about 0.5-2 s) and memory per session; it buys
  isolation that does not depend on filtering every Target/Browser-context method correctly.
  Chromium is started with a scrubbed environment: `UND_SERVE_TOKEN`, `UND_SECRET_*`,
  `UND_SECRETS_FILE`, `UND_AUDIT_KEY` and credential-looking variables (`*_API_KEY`,
  `*_TOKEN`, `*_SECRET`, `AWS_*`, `ANTHROPIC_*`, `OPENAI_*`, ...) are not passed to it.
- **No DevTools port.** Chromium is driven over `--remote-debugging-pipe`, so local processes
  cannot bypass the proxy by connecting to Chromium directly.
- **Network-layer policy.** Chromium runs with `--proxy-server` pointing at a loopback proxy
  and `--proxy-bypass-list=<-loopback>` (so localhost is proxied too). The proxy checks every
  plain-HTTP URL and every CONNECT target (HTTPS, WS, WSS) with the same `Policy` as the
  library (SSRF ranges with DNS resolution, re-checked at connect time; blocked hosts) and
  dials the checked address itself. WebRTC is limited to proxied UDP
  (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`). Clients cannot change this:
  `Target.createBrowserContext` with `proxyServer` is refused, on the root connection and on
  every session. The proxy only sees what Chromium sends to the network: `file:` and other
  local schemes never reach it, which is why the CDP allowlist and the watchdog below matter
  as much as the proxy.
- **Policy options**: `--allow-private-network`, `--trusted-host host[:port]`, `--block-host`
  (alias `--blocked-hosts`), `--allow-origin` (alias `--allowed-origins`; top-level navigation
  allowlist, enforced on every document load, see "Task scope" below; the proxy enforces
  SSRF/blocklist for every request). Both list flags are repeatable and comma-separated.
  Host names are compared in canonical form (lowercase, punycode, no trailing dot), so
  `--block-host localhost` also stops `localhost.` and a Unicode pattern matches its punycode.
  `--allow-tracing` forwards the CDP `Tracing` domain (off by default, see below).
  A host that does not resolve is a network error (the connection fails, audited as `error`),
  not a policy refusal.

## Access control

- **Token.** `Authorization: Bearer <token>` or `?token=<token>` on `/json/*` and the WebSocket
  upgrade, compared in constant time. Required (and at least 16 characters) for any
  non-loopback bind; `--host 0.0.0.0` without a token refuses to start.
- **Origin.** WebSocket upgrades that carry an `Origin` header come from a web page (Node
  clients do not send one) and are refused unless listed with `--allow-ws-origin`. This stops
  a website from driving your browser through `ws://127.0.0.1:9222`.
- **Host.** The `Host` header must be an IP literal, `localhost`, or a name given with
  `--allow-host` / `UND_SERVE_ALLOW_HOSTS` (DNS-rebinding protection, as Chrome does).
- **Limits.** `--max-sessions` (default 4; extra upgrades get HTTP 503), `--idle-timeout`
  seconds without CDP traffic (default 300; the WebSocket is closed with 1001).
- **Shutdown.** SIGINT/SIGTERM: stop accepting, close every session with 1001, close the
  browsers (Browser.close, then kill the process tree), delete profiles, stop the proxy.
  A server that was killed cannot clean up: each profile records the server's pid, and the
  next `und serve` removes profiles in the temp directory whose server is gone (real
  directories owned by you, untouched for 10 minutes; 24 hours for profiles from older
  versions without that record).

HTTP endpoints: `/json/version` (token; `webSocketDebuggerUrl` points back at us),
`/json` and `/json/list` (token; always `[]`, each connection gets its own browser),
`/healthz` (no token; `{"status":"ok"}` only).

## CDP allowlist

The filter (`src/serve/cdp-filter.ts`) is **deny-by-default** and applies the same rules to
the root connection and to every flattened target session (messages carrying `sessionId`).
Only flattened sessions can exist: `Target.sendMessageToTarget` is refused, and
`Target.attachToTarget` / `Target.setAutoAttach` with `flatten: false` are refused (a missing
`flatten` is forced to `true`). Without that, a client could tunnel any command inside
`sendMessageToTarget` past the filter.

Allowed domains (page-scoped; every method unless listed below): `Accessibility`, `Animation`,
`Audits`, `CSS`, `CacheStorage`, `Console`, `DOM`, `DOMDebugger`, `DOMSnapshot`, `DOMStorage`,
`Debugger`, `DeviceOrientation`, `Emulation`, `EventBreakpoints`, `Fetch`,
`HeadlessExperimental`, `HeapProfiler`, `IO`, `IndexedDB`, `Input`, `Inspector`, `LayerTree`,
`Log`, `Media`, `Network`, `Overlay`, `Page`, `Performance`, `PerformanceTimeline`, `Profiler`,
`Runtime`, `Schema`, `Security`, `ServiceWorker`, `Storage`, `WebAuthn`, `WebMCP`.

`Tracing` is refused unless the server runs with `--allow-tracing`: a trace read back with
`Tracing.start` (`ReturnAsStream`) and `IO.read` contains Chromium's command line, which
reveals the server's user name, home and temp profile paths and the loopback proxy port.
Playwright's `context.tracing` (its own trace viewer format) does not use it; Puppeteer
`page.tracing` and Playwright `browser.startTracing()` get the error
`und serve: Tracing.start is not allowed by und serve: ... Start und serve with --allow-tracing`.

Allowed browser-wide methods: `Target.activateTarget`, `attachToTarget`, `autoAttachRelated`,
`closeTarget`, `createBrowserContext`, `createTarget`, `detachFromTarget`,
`disposeBrowserContext`, `getBrowserContexts`, `getTargetInfo`, `getTargets`, `setAutoAttach`,
`setDiscoverTargets`; `Browser.cancelDownload`, `close`, `getVersion`, `getWindowBounds`,
`getWindowForTarget`, `grantPermissions`, `resetPermissions`, `setContentsSize`,
`setDownloadBehavior` (rewritten), `setPermission`, `setWindowBounds`. Clipboard permissions
are never granted: `clipboardReadWrite` / `clipboardSanitizedWrite` are removed from
`Browser.grantPermissions` (the rest is granted) and `Browser.setPermission` refuses granting
`clipboard-read` / `clipboard-write`. A granted clipboard is the server machine's real
clipboard (headed, and headless on some platforms), not the session's.

Everything else is refused, for example `Target.sendMessageToTarget`,
`Target.exposeDevToolsProtocol`, `Target.setRemoteLocations`, `Target.openDevTools`,
`Target.attachToBrowserTarget`, `Browser.getBrowserCommandLine`, `Browser.executeBrowserCommand`,
`Browser.crash`, `SystemInfo.*`, `Tethering.*`, `Extensions.*`, `PWA.*`, `Cast.*`,
`FileSystem.*`, `Memory.*`, and any domain Chromium adds in the future. The allowlist was
checked against puppeteer-core and playwright-core (navigation, selectors, evaluate,
screenshots, PDF, new pages and contexts, request interception and routing, cookies,
emulation, init scripts, bindings) in `tests/serve-security.test.ts`.

Checked or rewritten inside the allowlist:

| Method | Action | Why |
|---|---|---|
| `Page.navigate` (any `frameId`), `Target.createTarget` (`url`) | policy check (navigation) | `file:`, `chrome:`, `javascript:`, `data:`, private IPs, blocklist, origin allowlist |
| `Network.loadNetworkResource`, `Fetch.continueRequest`, `Network.continueInterceptedRequest` (`url`) | policy check (request) | browser-side loads / URL rewrites to `file:` or private targets |
| `Browser.setDownloadBehavior`, `Page.setDownloadBehavior` | rewritten to `behavior: "deny"` | would write files to arbitrary server paths |
| `DOM.setFileInputFiles`, `DOM.getFileInfo` | refused | upload files from the server's disk into a page / reveal server paths |
| `Input.dispatchDragEvent` with non-empty `data.files` | refused | drops files from the server's disk into a page |
| `ServiceWorker.inspectWorker` | refused | opens DevTools |
| `Target.createBrowserContext` with `proxyServer`, `proxyBypassList` or `originsWithUniversalNetworkAccess` | refused | bypasses the policy proxy or the same-origin policy |
| `Target.attachToTarget`, `Target.setAutoAttach` | `flatten: false` refused, missing `flatten` set to `true` | non-flattened sessions would bypass the filter |
| `Target.detachFromTarget` | `sessionId` required | the server's private sessions can't be detached |
| `Emulation.setUserAgentOverride`, `Network.setUserAgentOverride`, a `User-Agent` header in `Network.setExtraHTTPHeaders`, `Fetch.continueRequest` or `Network.continueInterceptedRequest` | rewritten | product token appended (honest identity) |

Refusals come back as normal CDP errors (`und serve: ... is not allowed by und serve` or
`und serve: blocked by policy (rule): reason`), so client libraries throw a clear error.
Message ids from 2,100,000,000 up are reserved for the server and refused.

Attaching to the browser target with `Target.attachToTarget` (Puppeteer's
`browser.target().createCDPSession()`) is allowed: the session is flattened and filtered like
the root connection, so it grants nothing the root connection doesn't.

**Downloads.** Before the client can send anything, downloads are denied for the default
browser context; each context the client creates gets the same before the client sees its id,
and client calls to `setDownloadBehavior` are rewritten to `deny`. The profile's download
directory points inside the throwaway profile, so a download that slipped through would be
deleted with the session and never land in the server user's folders. Every attempt is logged
(`download denied: <url>`) and, with `--audit`, recorded as `action: download, outcome: denied`
(rule `downloads-disabled`). Clients see the download canceled; fetch the file with a request
of your own (e.g. Playwright's `page.request.get(url)`) if you need its bytes.

**Uploads.** `DOM.setFileInputFiles` is refused because it reads paths on the *server's* disk.
Send file contents instead: Playwright's `locator.setInputFiles({ name, mimeType, buffer })`
works over `und serve` (it builds the files in the page). Puppeteer's `elementHandle.uploadFile()`
uses the refused method.

**Request interception.** A `Fetch.continueRequest` the filter refuses (e.g. rewriting the URL
to `file:` or a private address) is answered with an error *and* the paused request is failed
(`net::ERR_BLOCKED_BY_CLIENT`), so the page does not hang until its timeout.

**Watchdog.** A private browser-level CDP session (never forwarded to the client) discovers
every target and auto-attaches every page; each page and out-of-process iframe session watches
`Page` frame navigation events and auto-attaches its iframes and workers. When a target, a
frame (same-process or not) or a worker shows up on `file:`, `chrome:`, `chrome-untrusted:`,
`chrome-extension:`, `chrome-search:`, `devtools:`, `view-source:`, `edge:`, `filesystem:` (or a
`blob:` URL of one of those), the page it belongs to is closed. This is defence in depth: the
filter and Chromium itself refuse the known ways onto those URLs, and the watchdog reacts to
events, so it cannot stop a script that runs in the milliseconds before the close.

## Limits and caveats

- Chromium's OS sandbox is off by default (`--no-sandbox`), matching Playwright's default; it
  fails on some Windows setups and needs extra privileges in containers. Use `und serve --sandbox`
  where it works (most Linux and macOS hosts outside containers).
- DNS rebinding: the proxy resolves and checks the address it dials, so rebinding between
  check and connect is not possible for proxied traffic.
- HTTPS bodies are opaque to the proxy (CONNECT tunnel): policy is per host:port, and Web Bot
  Auth signatures are only added to plain-HTTP requests.
- `--allow-origin` (navigation allowlist) is checked on every top-level document load (CDP
  navigations, link clicks, form posts, script navigations, popups, redirects); sub-resources
  and iframes on other origins are allowed as long as they pass SSRF/blocklist checks.
- No per-session CPU/memory quotas beyond `--max-sessions`; run it in a container with limits.
- The allowed domains still give the client full control of its own pages, including
  `Runtime.evaluate` in any frame, `Fetch.fulfillRequest` (serve any response body),
  `Security.setIgnoreCertificateErrors` (the client's own view of TLS), and with
  `--allow-tracing`, `Tracing` (trace metadata includes Chromium's command line: user name,
  the temp profile path and the loopback proxy port). The guarantees are about the server: no local files read or written, no network
  access around the proxy, no DevTools, extension or process control.
- A future Chromium could add a dangerous method to an allowed domain; review the allowlist
  when upgrading Chromium.

## Task scope and audit

`und serve` uses the same Policy as the other commands. `--scope-read <origins>` refuses every document outside the read scope, however the navigation starts: CDP navigations (`Page.navigate`, `Target.createTarget`) are refused by the filter, and the watchdog intercepts the document requests of every page and iframe (`Fetch` with resource type `Document`) and fails those outside the scope with `net::ERR_BLOCKED_BY_CLIENT`: link clicks, form submissions, `location = ...` from page script, `window.open` popups, redirects and iframes. New targets are attached paused and resumed only once interception is on, so a popup cannot load before the check. Sub-resources (scripts, images, XHR, WebSockets) are not limited unless you add `--strict-scope`, which makes the policy proxy refuse every request outside the read scope. Refused documents are logged and audited (`outcome: blocked`, rule `read-scope`). `--scope-write <origins>` refuses plain-HTTP state-changing requests (POST, PUT, ...) outside the write scope; HTTPS tunnels only expose host and port, so their method is not visible to the proxy. There is no human in the loop here, so anything that would need confirmation is refused. `--audit <file>` writes requests refused by the policy proxy to a hash-chained JSONL log (refused CDP commands go to the server log).
