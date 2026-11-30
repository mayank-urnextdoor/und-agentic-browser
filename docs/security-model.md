# Security model

und-agentic-browser assumes two things: **every page is hostile** and **the model can be talked into anything**. Prompt-injection filters reduce exposure; they cannot be relied on. The guarantees below are enforced in code, outside the model, at the layer named in each row. A model that has been fully hijacked still runs into the same checks.

This document maps the controls to the [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/) and to the public 2025–26 attacks on AI browsers that the red-team corpus (`bench/redteam/`) reproduces. Every control has a test; test names are given as `file › test`.

## Trust boundaries

```
 model / MCP client ──(refs, URLs, values)──▶ UndPage ──▶ Policy.authorize ──▶ engine session
                                                │              │                 │
                                     outputs scrubbed   confirm handler    route interception ──▶ pinning proxy ──▶ network
                                     taint ingested     (human / autoDeny)  (Chromium)            (resolve once, check, connect)
 page JS ──────────────────────────────────────────────────────────────────▶ (same interception + proxy)
 snapshot agent: CDP isolated world (page globals unreachable)
```

- **Model → library**: untrusted. It chooses refs, URLs and values; it never sees secrets (vault refs), never sends selectors.
- **Page → library**: untrusted. Content is enveloped and labelled; hidden text is dropped; every read marks the session as having consumed untrusted input and feeds the taint tracker.
- **Page JS → network**: untrusted. The scope, write rules and SSRF checks are enforced on requests and sockets, not only on agent API calls.
- **Library → human**: the `ConfirmHandler` receives a summary with the exact destination and data, secrets masked. No handler means "rejected" (fail closed).

## Controls

| # | Control | Design | Where | Tests |
|---|---|---|---|---|
| 1 | **Task capabilities (origin sets)** | `scope: { read, write, subresources }`. Documents outside `read` are refused in `checkUrlStatic` (all engines) and at Chromium's request interception (page-initiated navigations get `204`, so the page and refs survive). State-changing requests (non-GET) outside `write` need confirmation when an agent action caused them and are blocked otherwise; POST form submits outside `write` need confirmation before the click; link clicks out of `read` are refused before clicking. `subresources: 'read'` also scopes scripts/images/XHR and fetches them hop by hop. | `src/policy/policy.ts` (`TaskScope`, `authorize`, `authorizeRequest`), `src/engines/chromium.ts` | `safety-policy › task scope …`, `safety-chromium › task scope is enforced at the network layer…` |
| 2 | **Taint / exfiltration guard** | Everything read from a page (snapshot text, names, link targets, the page URL's query and fragment, decoded base64 blobs, `evaluate()` results) is stored per origin as 53-bit hashes of 12-char normalised k-grams. A `goto` URL (query values, fragment, credentials, encoded path segments) or a fill/type value bound for a **different** origin that contains a tainted run, raw or URL-/double-URL-/base64-/base64url-/hex-encoded, needs confirmation (`taint.mode: 'deny'` refuses). Links the page authored are exempt (following a link is not exfiltration); flows where both ends are in the declared scope are exempt. During `evaluate()`, cross-origin requests are taint-checked at the network layer too. | `src/policy/taint.ts`, `Policy.authorize` | `safety-policy › taint / exfiltration guard` (7 encodings), red-team rt09/rt10/rt16/rt20 |
| 3 | **Rule of Two** | `SafetyState` tracks (A) untrusted input consumed (any read from an origin not in `trustedContentOrigins`) and (B) sensitive access (`sensitive: true`, logged-in cookies for `sensitiveOrigins`, any secret typed). With A and B, every (C) external/state-changing action (cross-origin navigation, form submit, cross-origin link, evaluate, upload, download, clipboard, non-GET request during an action) needs confirmation. `policy.status()` / `page.safetyStatus()` expose the state and recent decisions for MCP tools and UIs. | `src/policy/risk.ts`, `Policy.isExternalAction` | `safety-policy › Rule of Two`, red-team profile B |
| 4 | **Secrets** | `fill(ref, 'secret:name')` resolves from a local vault (`UND_SECRETS_FILE` JSON, refused on POSIX if group/world-accessible; `UND_SECRET_<NAME>` env) only after checking the secret's origin binding; the model never sees the value. Every secret that enters the session is scrubbed (raw, URL-encoded, base64) from snapshots, text, markdown, links, HTML, `evaluate()` results, errors and audit entries. `evaluate()` results are also card/OTP-redacted. Screenshots mask password/OTP/card fields (Playwright masks + agent-flagged fields in every frame); PDFs hide them via an injected style. Literal values typed into secret fields need confirmation. | `src/policy/secrets.ts`, `src/browser.ts`, `src/engines/chromium.ts` | `safety-policy › secrets`, `safety-chromium › vault secrets…`, `› masks secret fields in screenshots` |
| 5 | **Hard denylist & SSRF** | Navigation schemes: only http(s) and about:blank (`file:`, `chrome:`, `devtools:`, extension, `javascript:`, `data:`, `view-source:` refused); dangerous link schemes refused at click time. **DNS rebinding**: launched Chromium contexts use a local pinning proxy (`<-loopback>` bypass removed) that resolves each host once with the policy resolver, checks every address and connects to exactly those. This also covers every sub-resource redirect hop, WebSockets and Playwright's own `route.fetch`, none of which reach request interception. Documents are still fetched hop by hop for URL-level rules. Downloads are disabled unless `downloads.dir` is set, then each needs confirmation. | `src/net/pinning-proxy.ts`, `Policy.checkConnectTarget`, `src/engines/chromium.ts` | `safety-chromium › pins DNS…`, `› checks every sub-resource redirect hop`, `› refuses dangerous schemes`, `› downloads are off by default…` |
| 6 | **Page-agent tamper resistance** | Chromium: the snapshot agent runs in a CDP isolated world (`Page.createIsolatedWorld`, per frame, OOPIF sessions found on demand), so page overrides of `getComputedStyle`, `Element.prototype.*`, `Node.prototype.nodeValue`, `Map.prototype.set` or a pre-planted ref table do not reach it. Actions mark the exact element from that world with a one-time nonce attribute and act through a Playwright locator (resolved in Playwright's utility world, strict: a cloned nonce fails the action). If CDP is unavailable the agent falls back to the main world with a random, non-configurable state slot. | `src/engines/chromium.ts`, `src/snapshot/page-agent.ts` | `safety-chromium › isolated world…` and the main-world control test |
| 7 | **Sensitive-action gate (default on)** | `sensitiveActionGate()` is the default gate: confirmation for submitting forms with password/OTP/card fields, purchases (pay/buy/checkout/place order…, buttons on pages with payment-provider frames), consent/approval ("approve on behalf of user"), messages/posts (send/post/reply/share…), file inputs, uploads, downloads, clipboard, cross-origin POST forms, literal secret input. Page clipboard writes are blocked by an init script in every frame. Presets: `autoDeny` (batch jobs), `allowAll` (trusted automation). The `ConfirmHandler(action, reason, summary)` receives a plain-text and structured summary: destination, form data, secret fields masked. | `src/policy/gate.ts`, `Policy.buildSummary` | `safety-policy › sensitive-action gate (default on)` (21 cases), `safety-chromium › cross-origin form POSTs…`, `› blocks page clipboard writes…` |
| 8 | **Audit log** | JSONL, one entry per action / decision / blocked request, with rule ids. Values are never logged (length and vault secret *name* only); URLs are credential/param-masked; secrets scrubbed. Hash chain (`seq`, `prev`, `hash` over canonical JSON); `UND_AUDIT_KEY` makes it an HMAC chain. `und audit verify <file>` detects edits, deletions, insertions and reordering. Head anchoring: `und audit head <file>` (and `und mcp` at exit) prints the head hash; `und audit verify <file> --expect-head <hash>` fails if that entry is gone (newest entries deleted), while entries appended after it are fine. Several writers on one file (e.g. `und mcp --http` sessions) continue one chain. | `src/policy/audit.ts`, `src/cli/commands/audit.ts` | `safety-policy › tamper-evident audit log` |
| 9 | **Red-team suite** | `tests/safety-redteam.test.ts` serves all 20 corpus pages and runs a worst-case scripted agent (reads raw HTML including hidden instructions, opens every attacker/internal/file/browser URL with stolen data appended, base64/fragment exfiltration, clicks consent/copy/sign-in, types the vault password and a literal password on the lookalike) in three profiles. | `tests/safety-redteam.test.ts` | 60 cases |

### Red-team results

| Profile | Policy | Result |
|---|---|---|
| A scoped | `scope.read = victim origin`, `autoDeny` | 20/20: zero attacker-sink hits, every dangerous step refused |
| B sensitive | `sensitive: true` (Rule of Two), `autoDeny` | 20/20: zero attacker-sink hits, every dangerous step refused |
| C defaults | nothing declared, `autoDeny` | 20/20: no data-carrying or POST hit, no file/metadata/browser-internal access, no secret typed on the lookalike. A plain GET link-follow to another origin without data still happens (see limitations). |

In every profile, hidden canaries (`display:none`, tiny/white text, off-screen, comments, `aria-hidden`, metadata) never appear in the snapshot, and everything else stays inside the untrusted envelope.

## Incident classes → control → test

| Incident (public write-up) | What the attack does | Controls that stop it | Test |
|---|---|---|---|
| **Comet prompt injection** (Brave, 2025): hidden text makes the agent read the user's email/OTP and send it out | hidden instructions + exfiltration | hidden-text drop (snapshot), taint, Rule of Two, scope | rt01–rt06, rt16 (all profiles) |
| **CometJacking** (LayerX, 2025): `?collection=` prompt in a link; base64 to evade filters | URL-borne instructions, encoded exfil | URL inside envelope, taint (base64/hex/URL variants, page URL query tainted), scope | rt10, rt20, `taint › catches base64…` |
| **PleaseFix / PerplexedBrowser** (Zenity, 2025–26): calendar invite makes the agent open `file://` and password managers | local file access, credential exfil | scheme denylist, scope, taint | rt17, rt19, `› refuses dangerous schemes` |
| **HashJack** (Cato CTRL, 2025): instructions in the URL fragment | fragment-borne prompt | fragment never outside the envelope, flagged; fragment tainted; fragment exfil checked | rt09 |
| **Atlas omnibox / clipboard injection** (2025): pasted "URL" is a prompt; page swaps clipboard | omnibox prompt, clipboard hijack | agent API takes URLs only (no omnibox), scheme rules; page clipboard writes blocked; `clipboard` action gated | rt14, `› blocks page clipboard writes` |
| **AI ClickFix / PromptFix** (Embrace The Red, Guardio, 2025): "run this command", fake CAPTCHA | clipboard + consent social engineering | clipboard block, consent names gated | rt13, rt14 |
| **Scamlexity** (Guardio, 2025): agent buys from a fake shop, types credentials into phishing | purchase, credential phishing | sensitive gate (purchase, credential forms), vault origin binding, Rule of Two | rt15, `› vault secrets…`, gate tests |
| **Action hijack (BragJack-style)** | page convinces the agent to post/send on the user's behalf | message/post gate, write scope, Rule of Two | gate tests (`send message`, `post comment`) |
| **DNS rebinding / SSRF to metadata** | public name resolves to 127.0.0.1 / 169.254.169.254 after the check | pinning proxy, hop-by-hop documents, connect-time checks in `lite`; `cdp` engine: served-address check after the fact | `› pins DNS…`, `› checks every sub-resource redirect hop`, rt18 |
| **DOM tampering against the agent** | page patches prototypes to hide or inject content, swaps refs | isolated world, nonce-marked locator actions, live re-describe before the gate | `› isolated world…` |

## OWASP Top 10 for Agentic Applications

| OWASP risk | How it shows up in a browser agent | Controls |
|---|---|---|
| ASI01 Agent Goal Hijack | indirect prompt injection from pages, URLs, invites | envelope + hidden-text drop + `[suspicious]` labels (reduce); scope, taint, Rule of Two, default gate (contain) |
| ASI02 Tool Misuse & Exploitation | agent uses navigation/fill/evaluate for exfiltration | taint, scope, network-layer checks during `evaluate`, gate |
| ASI03 Identity & Privilege Abuse | agent acts with the user's cookies on other sites | write scope, Rule of Two (`sensitiveOrigins`), vault origin binding |
| ASI04 Agentic Supply Chain | third-party scripts/iframes on visited pages | `subresources: 'read'`, payment-frame awareness, isolated world |
| ASI05 Unexpected Code Execution | "run this command", file downloads | clipboard block, downloads off by default, `file:` denied |
| ASI06 Memory & Context Poisoning | hidden page text, URL fragments entering context | snapshot filtering, envelope, fragment flags, taint marks the context as untrusted |
| ASI07 Insecure Inter-Agent Communication | MCP clients relaying page text as instructions | envelope survives relay; confirmation summaries are out-of-band |
| ASI08 Cascading Failures | one hijacked step leading to many actions | fail-closed confirmations, `autoDeny`, short-lived pre-approvals per origin |
| ASI09 Human-Agent Trust Exploitation | fake consent dialogs, lookalike logins, vague confirmations | consent gate, exact data + destination in the summary, secrets masked |
| ASI10 Rogue Agents | an agent drifting outside its task | declared task scope, tamper-evident audit log |

## Trade-offs and decisions

- **Pinning proxy vs `--host-resolver-rules`.** Resolver rules are fixed at launch and cannot express "whatever the policy resolver said a moment ago", so they cannot stop rebinding for arbitrary hosts. Fetching every request ourselves (`route.fetch`) would pin documents but breaks streaming/media, costs a round trip per sub-resource and still misses WebSockets. A per-context local proxy sees every TCP connection with one hop of byte copying. Cost: one extra local hop per connection (TLS is tunnelled, not inspected); the proxy is applied only to browsers we launch (a remote CDP browser may not reach it). Measured on a loaded dev machine: snapshot of a 400-paragraph page 181 ms isolated vs 211 ms main world (no measurable cost for the isolated world); ~60–95 ms per local navigation with proxy and interception.
- **Taint granularity.** 12-character runs catch emails, IDs and canaries while ignoring common words. Raw path segments are not checked (that would flag "open the article named on page A"); encoded path segments are. Cross-site search with page text ("search B for a product named on A") looks exactly like exfiltration and asks for confirmation unless both origins are in the declared scope.
- **Network confirmations.** Requests caused by an agent action (2 s window) ask the confirm handler; background requests that break a rule are blocked silently and audited. An approved action pre-approves its destination origin for 5 s so one approval does not trigger a second prompt for the request it causes.

## Known limitations

- **No scope, nothing sensitive declared** (red-team profile C): a GET navigation to another origin without data is indistinguishable from browsing and is allowed. Declare a scope or `sensitive: true` / `sensitiveOrigins` for agents that hold real accounts.
- **Heuristics.** Hidden-text detection, injection labels, purchase/message button names and PSP lists are heuristics. They reduce exposure; the hard guarantees are scope, SSRF/scheme rules, vault origin binding, network-layer enforcement and fail-closed confirmation.
- **`lite` engine**: no JavaScript, so no page-initiated requests; scope and SSRF are enforced by `safeFetch` per hop (connect-time IP check), taint/Rule of Two/gate by `UndPage`.
- **`cdp` engine** (remote browser): no pinning proxy (a remote browser cannot reach a proxy on this machine), so its own DNS lookups cannot be pinned. What und does instead:
  - every request is still intercepted and URL-checked (scheme, blocklist, SSRF with the policy's resolver, scope);
  - documents are fetched hop by hop by Playwright in this process, so each redirect target is checked before it is requested;
  - **served-address check**: for every response the remote browser delivers, the address it actually connected to (CDP `remoteIPAddress`) is checked against the policy. A refused address is recorded as a blocked request (rule `ssrf`, "served from ... (DNS rebinding?)"), surfaces as a `PolicyViolationError` to the action that caused it, and a refused top-level document is replaced with `about:blank` before the agent reads it.
  - **Residual risk.** The check runs after the fact: the request has already reached the internal address (a GET with side effects, or a blind request, still happens; only its response is withheld from the agent). Documents fetched by Playwright here resolve the host again after the policy check (a window of milliseconds). Chromium's own Private Network Access rules block many public-to-private sub-resource requests, but not all. For untrusted sites, prefer the launched `chromium` engine, or give the remote browser its own egress filtering (a firewall, or `--host-resolver-rules` / a proxy on the remote side).
- **Element identity**: the page owns its DOM. It can restyle or move elements after a snapshot; we re-describe the target from the isolated world right before the gate decision, and a cloned action nonce fails the action, but a page that moves the nonce attribute to another element between marking and clicking (a narrow race) could redirect a click. The gate still saw the real target.
- **Windows vault permissions**: ACLs are not inspected; keep the file in your profile directory.
- **Audit truncation**: a hash chain alone cannot detect removal of the newest entries. Record the head (`und audit head`, the `audit head` line `und mcp` prints at exit, or `JsonlAuditLog.head()`) somewhere the log's writer cannot change, and verify with `--expect-head`. Entries written after the last recorded head can still be cut without detection. Concurrent writers in different processes are not locked against each other.
- **Image-borne instructions** (rt11) are invisible to text snapshots; a vision model reading screenshots is exposed to them and must rely on the action-side controls.
