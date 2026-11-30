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

```
client ──WS──▶ und serve: token, Host/Origin checks, CDP filter ──pipe──▶ Chromium (fresh per connection)
                                                                          │ all HTTP(S), WS
                         loopback policy proxy (SSRF, schemes, blocklist) ◀┘
```

- **One fresh Chromium per WebSocket connection**, with its own temporary profile, deleted
  afterwards. Connections never share cookies, storage, cache, service workers or targets.
  This costs a browser launch per connection (about 0.5-2 s) and memory per session; it buys
  isolation that does not depend on filtering every Target/Browser-context method correctly.
- **No DevTools port.** Chromium is driven over `--remote-debugging-pipe`, so local processes
  cannot bypass the proxy by connecting to Chromium directly.
- **Network-layer policy.** Chromium runs with `--proxy-server` pointing at a loopback proxy
  and `--proxy-bypass-list=<-loopback>` (so localhost is proxied too). The proxy checks every
  plain-HTTP URL and every CONNECT target (HTTPS, WS, WSS) with the same `Policy` as the
  library (SSRF ranges with DNS resolution, re-checked at connect time; blocked hosts) and
  dials the checked address itself. WebRTC is limited to proxied UDP
  (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`). Clients cannot change this:
  `Target.createBrowserContext` with `proxyServer` is refused.
- **Policy options**: `--allow-private-network`, `--trusted-host host[:port]`, `--block-host`,
  `--allow-origin` (navigation allowlist; checked on `Page.navigate`/`Target.createTarget`,
  the proxy enforces SSRF/blocklist for every request).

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

HTTP endpoints: `/json/version` (token; `webSocketDebuggerUrl` points back at us),
`/json` and `/json/list` (token; always `[]`, each connection gets its own browser),
`/healthz` (no token; `{"status":"ok"}` only).

## Filtered CDP methods

Default is to forward: Puppeteer and Playwright use a large part of the protocol and most of
it only affects the client's own pages. Blocked or rewritten (`src/serve/cdp-filter.ts`):

| Method | Action | Why |
|---|---|---|
| `Page.navigate`, `Target.createTarget` (`url`) | policy check (navigation) | `file:`, `chrome:`, `javascript:`, `data:`, private IPs, blocklist, origin allowlist |
| `Network.loadNetworkResource`, `Fetch.continueRequest`, `Network.continueInterceptedRequest` (`url`) | policy check (request) | browser-side loads / URL rewrites to `file:` or private targets |
| `Browser.setDownloadBehavior`, `Page.setDownloadBehavior` | rewritten to `behavior: "deny"` | would write files to arbitrary server paths |
| `DOM.setFileInputFiles` | refused | uploads files from the server's disk into a page |
| `Target.createBrowserContext` with `proxyServer`, `proxyBypassList` or `originsWithUniversalNetworkAccess` | refused | bypasses the policy proxy or the same-origin policy |
| `Target.exposeDevToolsProtocol` | refused | gives page JavaScript a CDP channel that skips this filter |
| `Target.setRemoteLocations` | refused | makes the browser dial arbitrary host:port |
| `Browser.crash`, `Browser.crashGpuProcess`, `Browser.executeBrowserCommand` | refused | process control |
| `Browser.getBrowserCommandLine`, `SystemInfo.getProcessInfo` | refused | leaks server paths, flags and processes |
| `Tethering.*` | refused | binds ports on the server |
| `Extensions.*`, `PWA.*` | refused | loads unpacked extensions / installs apps from server paths |
| `Emulation.setUserAgentOverride`, `Network.setUserAgentOverride` | rewritten | product token appended (honest identity) |

Refusals come back as normal CDP errors (`und serve: ... is not allowed by und serve` or
`und serve: blocked by policy (rule): reason`), so client libraries throw a clear error.

Not filtered, by decision: `Runtime.*`, `Input.*`, `Emulation.*`, `DOM.*` (other than
`setFileInputFiles`): they act on the client's own pages. `Fetch.*` interception: traffic
still goes through the proxy. `Network.setBypassServiceWorker`: only changes whether service
workers see requests, the proxy still sees them. `Security.setIgnoreCertificateErrors`: only
affects the client's own view of TLS. `Browser.close`: ends the client's own browser and session.

Defence in depth: a private browser-level CDP session (never forwarded to the client)
watches target URLs and closes any target that ends up on `file:`, `chrome:`,
`chrome-untrusted:`, `chrome-extension:`, `devtools:`, `view-source:`, `edge:` or
`filesystem:` however it got there.

## Limits and caveats

- Chromium's OS sandbox is off by default (`--no-sandbox`), matching Playwright's default; it
  fails on some Windows setups and needs extra privileges in containers. Use `und serve --sandbox`
  where it works (most Linux and macOS hosts outside containers).
- DNS rebinding: the proxy resolves and checks the address it dials, so rebinding between
  check and connect is not possible for proxied traffic.
- HTTPS bodies are opaque to the proxy (CONNECT tunnel): policy is per host:port, and Web Bot
  Auth signatures are only added to plain-HTTP requests.
- `--allow-origin` (navigation allowlist) is checked on navigation commands; sub-resources to
  other origins are allowed as long as they pass SSRF/blocklist checks.
- No per-session CPU/memory quotas beyond `--max-sessions`; run it in a container with limits.

## Task scope and audit

`und serve` uses the same Policy as the other commands. `--scope-read <origins>` refuses CDP navigations (`Page.navigate`, `Target.createTarget`) outside the read scope; with `--strict-scope` the policy proxy refuses every request outside it. `--scope-write <origins>` refuses plain-HTTP state-changing requests (POST, PUT, ...) outside the write scope; HTTPS tunnels only expose host and port, so their method is not visible to the proxy. There is no human in the loop here, so anything that would need confirmation is refused. `--audit <file>` writes requests refused by the policy proxy to a hash-chained JSONL log (refused CDP commands go to the server log).
