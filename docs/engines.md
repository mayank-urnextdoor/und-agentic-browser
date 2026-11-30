# Engines: the fast tier

und routes every navigation to the cheapest engine that renders the page correctly, and escalates when it does not. This page covers the managed fast engines (`obscura`, `lightpanda`), the process pool, routing, and measured results.

| engine | cost | js | layout | screenshot | pdf | how it runs | status |
|---|---|---|---|---|---|---|---|
| `lite` | 0 | no | no | no | no | in-process HTTP + linkedom | built in |
| `obscura` | 5 | yes | yes | yes | yes | managed `obscura serve` process, CDP | tested live (Obscura 0.2.7) |
| `lightpanda` | 6 | yes | no | no | no | managed `lightpanda serve` process, CDP | **untested live** (fake binary only; Linux, macOS, Windows via WSL2 only) |
| `cdp` | 10 | yes | yes | yes | no | any CDP endpoint you run (`UND_CDP_ENDPOINT`) | built in |
| `chromium` | 20 | yes | yes | yes | yes | Playwright Chromium | built in |

`auto` tries them in cost order: lite, then obscura, lightpanda, cdp, chromium. Engines whose binary is not found are skipped. `und engines` shows what is available here. `UND_DISABLE_ENGINES=obscura,lightpanda` hides engines from detection.

## Managed engines

### Binary lookup

1. explicit path: `UND_OBSCURA_BIN` / `UND_LIGHTPANDA_BIN` (or `EngineConfig.obscuraBinary` / `lightpandaBinary`). If that path is missing, und does not fall back.
2. `PATH`, using `PATHEXT` on Windows.
3. Common install directories: `%LOCALAPPDATA%\Programs\<name>\<name>.exe`, `%LOCALAPPDATA%\<name>\`, `%ProgramFiles%\<name>\`, `~/.local/bin`, `~/.cargo/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `/opt/<name>/`.

A `.js`/`.mjs`/`.cjs` path runs under the current Node, so a wrapper script can stand in for the binary. The tests use this for fake engines.

### Obscura

```
obscura serve --host 127.0.0.1 --port 0 --ready-file <tmp>.json --quiet \
  --user-agent "Mozilla/5.0 (compatible; Obscura/<v>) und-agentic-browser/<v> (+repo)" \
  [--allow-private-network]
env: OBSCURA_CDP_TOKEN=<32 random bytes, hex>
```

- **Auth.** Obscura refuses CDP and `/json/*` requests without `Authorization: Bearer <token>` (tested: anonymous `/json/version` returns 401). und generates a new token for each process and passes it to `connectOverCDP` as a header.
- **Port.** `--port 0` lets the OS pick a port. Obscura reports it in the ready file (`{"port":...}`), so there is no race over a free port.
- **Readiness.** The ready file appears once V8 is initialised.
- **User-Agent.** Obscura's default UA claims to be Chrome on Linux, so und replaces it with an honest one that names Obscura and our product token.

### Lightpanda (untested live)

```
lightpanda serve --host 127.0.0.1 --port <free port> \
  --user-agent-suffix "und-agentic-browser/<v> (+repo)" [--block-private-networks]
```

This is built from Lightpanda's documented CLI (`serve --host --port`, `--block-private-networks`, `--user-agent-suffix`). It is tested only with a fake binary that fronts Chromium: launch plan, private-network flag, readiness polling, one CDP connection per session, isolation, and the read-tier routing (it declares the same `actions` / `file-upload` / `css-hover` / `iframes` gaps as Obscura, so in auto mode it only reads). Lightpanda ships builds for Linux and macOS only; on Windows run und and Lightpanda inside WSL2. It has not been run live on this project's Windows development machine for that reason and no CDP auth token, so und binds it to loopback on a random port and opens one CDP connection per session. Readiness is detected by polling `/json/version`. It declares no layout, screenshot or PDF support, so the router escalates for those.

### Safety

- **No stealth, ever.** Project policy is honest identity. und never passes `--stealth` (fingerprint and TLS impersonation) or `--allow-file-access`, even inside caller-supplied extra args. It strips `OBSCURA_STEALTH`, `OBSCURA_PROFILE`, `OBSCURA_ROTATE_PROFILE`, `OBSCURA_USER_AGENT`, `OBSCURA_ALLOW_PRIVATE_NETWORK` and the CDP token, origin and forwarding variables from the inherited environment (case-insensitively).
- **Private networks.** Processes are pooled by network mode. A session gets a `--allow-private-network` process only when its Policy has `allowPrivateNetwork: true`. Otherwise it uses a process with the engine's own private-network block on (Obscura's default; Lightpanda `--block-private-networks`). With only `trustedHosts`, the fast engine cannot reach the trusted private host, so the navigation fails and the router moves on to chromium. That is safe, but slower.
- **Our Policy still applies on top.** Every request goes through Playwright Fetch interception and `Policy.checkUrl`, and blocked requests are aborted.
- **Redirect hops on Obscura.** Obscura does not re-intercept redirect hops. It also blocks other CDP commands (such as cookie reads) while a navigation is paused, so Playwright's `route.fetch` hop-by-hop mode hangs. Obscura sessions therefore use the `navigation: 'continue'` quirk (`PlaywrightQuirks` in `chromium.ts`). The requested URL is checked before the request is sent and the landed URL after the load; a disallowed landing is replaced with `about:blank` and raises `PolicyViolationError`. On intermediate hops, Obscura's own private-network block covers SSRF in strict mode. **Known gap:** non-SSRF rules (`blockedHosts`, `allowedOrigins`) are not checked on intermediate hops, only on the final URL. Chromium still checks every hop. Checking hops through CDP events is not possible either: with `Network.enable`, Obscura 0.2.7 reports only `Network.requestWillBeSent` for the first URL and `Network.responseReceived` for the final one, with no `redirectResponse` events for the hops in between (verified against a two-hop 302 chain), and Playwright sees no `redirectedFrom` chain. Where a hop must never be visited, use chromium (`--engine chromium`), or rely on Obscura's own private-network block for SSRF.

## Pool and warm start

| setting | default | env |
|---|---|---|
| `pool.size`: max processes per network mode | 1 | `UND_POOL_SIZE` |
| `pool.idleMs`: keep an idle process warm this long | 30000 | `UND_POOL_IDLE_MS` |
| `pool.maxSessionsPerProcess`: spawn another process (up to `size`) after this many | 16 | (config only) |

- One process and one CDP connection are reused across sessions, so later pages skip process start. `prewarm(mode)` starts a process up front.
- **Isolation.** Every session gets a fresh browser context, with its own cookies, localStorage and cache, which is closed with the session. Tests check that cookies and localStorage do not bleed between concurrent sessions on one process, or to a later session.
- **Teardown.** Processes are killed as a whole tree (`taskkill /T /F` on Windows, process group `SIGKILL` elsewhere) on `close()`, on idle timeout, and on Node `exit`. `SIGINT`/`SIGTERM`/`SIGHUP` get the same handling only when no other handler is installed; und then re-raises the signal.
- **Crash recovery.** When an engine process exits or the connection drops, it is removed from the pool and the next session spawns a fresh process. Sessions that were on the dead process fail fast, and `close()` does not hang on a dead connection.
- **`und scrape`** shares the one browser (and therefore the warm pool) across its `--concurrency` workers. Per-host rate limits and robots.txt handling are unchanged.

## Routing

- **Cost order and escalation.** As before: lite, then fast JS engines, then chromium. A page escalates when it looks broken, when an operation needs a missing capability, or when an engine fails.
- **Declared gaps.** `EngineFactory.gaps` (type `EngineGap`) lists what an engine cannot do; `knownGaps` holds the human-readable list.
  - *Page gaps* are detected at navigation: `iframes` (Obscura, Lightpanda: frame content is not stitched in) and `frameset` (lite reads iframes one level deep, so `<frameset>` pages, frames of frames, escalate). A page that hits one counts as broken on that engine.
  - *Operation gaps*: `actions`, `file-upload`, `css-hover`. Obscura and Lightpanda declare all three: in auto mode they are a **read tier**. Snapshots, Markdown, links, text, scrolling, screenshots and PDF stay on them; click, fill, type, press, select, hover, upload, page functions (`evaluate`) and hand-offs first move the page to the cheapest engine that can act (chromium, or `cdp`), re-loading the URL and carrying cookies and refs over, so a ref from the Obscura snapshot keeps working. With `--engine obscura` actions run on Obscura, and its known failures come back as clear errors that name the gap and suggest `--engine chromium` (`DataTransfer is not defined`, `execution terminated`, action timeouts).
  - Measured on Obscura 0.2.7 (local fixtures and real sites): open shadow roots are read correctly but a click inside one times out; form-submit clicks can time out (the-internet `/login`, httpbin `/forms/post`); `DataTransfer` is missing and `DOM.setFileInputFiles` needs `--allow-file-access`, which und never passes, so there is no upload; Playwright hover fires JS `mouseenter` handlers but CSS `:hover` does not apply; screenshots and PDF work.
- **Headed browsers.** `--headed` (or `headless: false`) in auto mode leaves the read tier out entirely: those engines have no window to watch or take over. An explicit `--engine obscura` is kept.
- **Settle.** JS engines poll render signals for up to `settleMs` (default 3000) before calling a page broken. This covers Obscura's load event firing before late hydration (the `hydration-delay` scenario renders at about 1.2 s).
- **Per-route memory.** Keyed by host plus first path segment (`shop.test/app`), so one SPA route no longer pins the whole site to a heavy engine. The file format is v2; v1 whole-host caches are ignored.
- **Decay and retry.** An entry is trusted for `retryAfterMs × 2^(strikes−1)` (default 6 h, capped at the 7-day TTL). After that the router retries the cheapest engine. If the retry renders fine, the entry is dropped. If it escalates again, the entry comes back with one more strike, so the back-off is exponential.
- **Stats.** `router.stats()` returns per-engine `attempts / ok / broken / escalatedTo / successRate`, counted once per navigation attempt (after settling).

### Render heuristics (lite)

A page counts as broken on lite when it shows real evidence of client-side rendering: an empty SPA mount point, a "JavaScript is required" message, only `<noscript>` content, near-empty body text with scripts, a tiny HTML shell, and, **on pages with little server-rendered text (under 1500 characters)**, empty web components or empty script-populated containers. The latter are feeds, logs, listboxes and grids, or anything `aria-busy="true"`, that are rendered and empty. Not counted, because they are empty by design: bare live regions and status announcers (WAI-ARIA wants them present and empty), hidden containers, and the listbox of a collapsed combobox that holds no query yet. Long server-rendered pages with empty widgets (Wikipedia's search suggestions and notification area, GitHub's lazy `include-fragment`s) stay on lite. JS engines use the same rules to decide whether to wait for content that is still arriving. Tests: `router › empty script-populated containers`.

### Obscura compatibility profile (0.2.7, measured)

- Matches Chromium on 29 of the 30 bench scenarios for reading, including the open shadow root, the hash-router SPA, XHR search, infinite scroll, `<dialog>`, combobox, the red-team hidden-text pages (all 20 results identical to chromium), cookies, screenshots and PDF. Simple clicks and fills work, but form submits, clicks inside shadow roots, uploads and CSS hover do not reliably, hence the read tier (see *Declared gaps*).
- **iframes.** Same-origin and cross-origin frame content is missing from snapshots, so it is declared as a gap.
- **Large DOMs are slow.** On the ~5k-element `large-dom` page, Obscura took 13.8 s against 1.1 s for chromium and 0.6 s for lite. In auto mode, lite serves that page.
- Upstream notes: long-tail CSS and layout, media and some Web APIs are incomplete, and the load event can fire before late hydration (handled by the settle loop).

## Measured results

Setup: the bench corpus (`bench/sites`, 30 scenarios), Windows 11, Core Ultra 5 125U, Node 22.23, Obscura 0.2.7, Chromium 1255 via playwright-core 1.65. The machine was shared with other jobs, so treat differences under about 20% as noise. Each configuration ran 3 passes over all 30 scenarios in one browser (warm processes). Time is `goto` plus a full snapshot. "Pass" means every manifest `expect` string is present and no `expectNot` string is. The script mirrors `bench/run.mjs`'s content check through the library API. `bench/run.mjs --engines und` with `UND_BENCH_ENGINE=<engine>` reproduces the pass counts.

| configuration | scenarios passed | median ms (pass 0 / 1 / 2) | total ms (pass 0 / 1 / 2) | served by |
|---|---|---|---|---|
| lite only | 25/30 | 22 / 17.5 / 9 | 4410 / 3537 / 3170 | lite 30 |
| obscura only | 29/30 (iframes) | 361.5 / 424 / 293 | 37847 / 45245 / 30478 | obscura 30 |
| chromium only | 30/30 | 386.5 / 339.5 / 322 | 19121 / 18324 / 17862 | chromium 30 |
| **before**: auto = lite → chromium (fast engines disabled, no memory) | 30/30 | 91 / 27.5 / 24.5 | 14775 / 12452 / 12728 | lite 23, chromium 7 |
| **after**: auto = lite → obscura → chromium (route memory on) | **30/30** | **38.5 / 24 / 41.5** | **12415 / 10991 / 11465** | **lite 23, obscura 7, chromium 0** |

Auto passes 30/30 with a median about 10× lower than chromium-only (24–41.5 ms against 322–386.5 ms). Every scenario goes to the cheapest engine that passes: lite for the 23 server-rendered pages, and obscura for the 7 that need JavaScript. Router stats after the 3 auto passes: lite 76 attempts (69 ok, 7 broken, all on pass 0); obscura 21 attempts (21 ok). From pass 1 on, route memory starts the 7 JS routes on obscura directly.

The 7 JS scenarios (ms):

| scenario | before: lite → chromium (pass 0) | after: lite → obscura (pass 0) | after, memory warm (pass 2) | lite only | obscura only | chromium only |
|---|---|---|---|---|---|---|
| search-xhr | 2247 | 1574 | 1025 | MISS | 1240 | 1105 |
| infinite-scroll | 639 | 539 | 502 | MISS | 633 | 527 |
| spa-router | 469 | 357 | 251 | MISS | 267 | 255 |
| hydration-delay | 1711 | 1596 | 1644 | MISS | 1631 | 1641 |
| shadow-dom | 2000 | 1784 | 1887 | MISS | 2008 | 1812 |
| combobox | 1935 | 1959 | 1999 | ok (16) | 1934 | 1911 |
| date-picker | 547 | 384 | 441 | ok (18) | 551 | 264 |
| **total** (pass 0 / 1 / 2) | 9548 / 8855 / 9336 | 8193 / 7601 / 7749 | | | | |

Cold start, from `createBrowser` to the first snapshot of `spa-router` (3 runs each): obscura 836, 558, 863 ms; chromium 964, 1106, 1013 ms.

What the numbers say:

- Most of auto's win over chromium-only comes from lite serving 23 of 30 pages. The fast tier then removes chromium from the remaining 7: total time on those 7 drops by about 14–17%, and cold start is about 25–45% faster.
- Once both are warm, Obscura and Chromium take about the same time per JS page on this corpus. The time is dominated by the router's settle waits (for example the 1.2 s hydration timer and empty live regions), not by engine speed. Obscura is slower on very large DOMs.
- `combobox` and `date-picker` were escalated in this run although lite renders them: the heuristic then counted every empty live region and listbox as "needs JavaScript". It is now precise (see *Render heuristics* below) and both stay on lite (about 90-170 ms instead of about 2 s), so auto serves 25 of the 30 scenarios on lite. The table above is from before that change.

## Tests

- `tests/engines-process.test.ts`: binary lookup (explicit / PATH / install dirs), JS wrappers, ports, tokens, ready files, launch plans (no stealth, env stripping, private-network flag only on request, honest UA), detection with fake and missing binaries, spawn, readiness, timeout, early exit, and process-tree kill including a grandchild.
- `tests/engines-pool.test.ts` (needs Chromium): a fake engine binary that fronts Chromium. Covers warm reuse, cookie and localStorage isolation, network-mode separation, idle teardown, crash recovery, concurrent sessions with pool growth, and the Lightpanda spec (explicit port, a connection per session).
- `tests/engines-routing.test.ts`: per-route memory, decay, retry and strikes, v1 files ignored, gap reasons, stats, and routing decisions. Also live Obscura tests, skipped when the binary is absent: auto routing over fixture pages, click on obscura, bearer-token enforcement, honest UA, the landed-URL policy check, SSRF in strict mode, isolation, crash recovery, and `und scrape` concurrency with a per-host rate limit.
