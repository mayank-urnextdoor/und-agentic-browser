# How und compares

Researched on 2026-12-01 from each project's README and official docs (links below). A cell says **yes** only where the project documents it. **partial** means documented with real limits, or only in a paid or cloud tier. **no** means the docs say otherwise or the product category excludes it. **unclear** means we did not find it in the sources we checked. That is not proof it is missing. Projects change quickly, so check their docs before you decide. Corrections are welcome as issues or pull requests with a source link.

The und column describes what und implements. Nobody has audited it independently. und is new, and none of the projects here has as little adoption or production use.

## Summary

| | und | Playwright MCP | Browser Use | Stagehand | Obscura | Lightpanda |
|---|---|---|---|---|---|---|
| What it is | Browser layer: library, MCP server, CLI, CDP endpoint | MCP server over Playwright | Agent library and cloud | Agent SDK (plus Browserbase) | Headless engine with CDP and MCP | Headless engine with CDP and MCP |
| Language | TypeScript (Node 22.12+) | Node.js 20+ (TypeScript) | Python (TypeScript also mentioned) | TypeScript, Python, Go | Rust (V8) | Zig |
| License | Apache-2.0 | Apache-2.0 | MIT | MIT | Apache-2.0 | AGPL-3.0 |
| MCP server | yes | yes | yes | yes (Browserbase MCP) | yes | yes |
| Ref-based snapshots | yes | yes | partial | yes (a11y tree) | yes (refs) | yes (semantic tree, node IDs) |
| Token budget / diff snapshots | yes (budget and diff) | partial (depth, find; no diff) | unclear | partial (a11y trimming) | unclear | partial (token-efficient Markdown; no budget option) |
| Several engines | yes, routed per page (lite, Obscura, Lightpanda, CDP, Chromium) | partial (Chromium, Firefox or WebKit, one per run, no routing) | no (CDP / Chromium) | unclear | no | no |
| Untrusted-content labelling / injection defences | yes (heuristic, see [security model](security-model.md)) | no (README: "not a security boundary") | partial (domain limits; "not a sandbox") | unclear | unclear | unclear |
| Human confirmation for sensitive actions | yes (MCP elicitation, live view, single-use tokens) | unclear | partial (enterprise only) | unclear | unclear | no (destructive hint is an annotation only) |
| Domain allowlist / task scope | yes (read/write scope, enforced at the network layer) | partial ("not a security boundary") | yes (allowed/prohibited domains; "not a sandbox") | unclear | unclear (private-network block only) | unclear |
| Secrets handling | yes (origin-bound vault; values never returned) | partial ("convenience, not security") | yes (`sensitive_data`, domain-scoped) | yes (variables not sent to the LLM) | unclear | partial (`$LP_*` placeholders) |
| SSRF / private-network blocking | yes (DNS pinning for launched Chromium) | partial (`--allowed-hosts` protects its own server) | unclear | unclear | yes (on by default) | unclear |
| Audit log | yes (hash-chained JSONL, HMAC with a key) | unclear (tracing and session save) | partial (enterprise audit logging) | unclear | unclear | unclear |
| Record / replay or code export | yes (flows, self-healing replay, Playwright Test export) | yes (`--codegen`, recording to Playwright code in 4 languages) | unclear | yes (action caching, self-healing) | unclear | partial (save/run scripts) |
| Live view / human hand-off | yes (local live view, hand-off) | partial (headed browser / `--extension`) | yes (cloud live-view link) | partial (via Browserbase) | unclear | unclear |
| Stealth / anti-bot | **no, by policy** | no (none documented) | yes (cloud: stealth, CAPTCHA solving) | partial (via Browserbase) | yes (`--stealth` build) | unclear |
| Web Bot Auth (signed identity) | yes (RFC 9421, Ed25519) | unclear | unclear | partial (via Browserbase) | unclear | yes (RFC 9421 signing) |
| robots.txt | yes (`und scrape`, on by default) | unclear | unclear | unclear | yes (`--obey-robots`, off by default) | yes (`--obey-robots`) |
| Serves a CDP endpoint for Puppeteer / Playwright | yes (`und serve`, filtered and policy-proxied) | partial (connects *to* CDP; does not serve one) | n/a | n/a | yes | yes |

## Where the others are better

- **Maturity and adoption.** Every project here has years of use or tens of thousands of GitHub stars and real users (star counts on 2026-12-01: Playwright MCP 40.4k, Browser Use 122.4k, Stagehand 26.2k, Obscura 38.4k, Lightpanda 42.8k). und has none of that track record yet.
- **Playwright MCP** is backed by Microsoft and the Playwright ecosystem. It drives three real engines (Chromium, Firefox, WebKit), generates code in four languages, and has tracing and video tools. Its docs say plainly that its origin filters and secrets are not security features. und puts safety at the centre instead.
- **Browser Use** is a full agent loop (planning, not just a browser), Python-first, and has a cloud with live view. und is a browser layer for your agent and is TypeScript only.
- **Stagehand** has SDKs in three languages and proven action caching and self-healing. und's record/replay overlaps with that but is newer and less proven.
- **Obscura and Lightpanda** are engines: much lighter and faster than Chromium. und does not compete with them; it runs them as a managed read tier and escalates to Chromium when they cannot render a page or need to act.
- **Engine fidelity.** und renders nothing itself. Its fidelity is that of the engine that served the page.

## Overlaps worth knowing

- **Lightpanda** also signs requests with Web Bot Auth (RFC 9421) and honours robots.txt (`--obey-robots`).
- **Obscura** also blocks private networks by default, requires a CDP token, and supports robots.txt (off by default). und uses those protections when it runs Obscura, and never enables its stealth mode.
- **Playwright MCP** also exports recorded actions as Playwright code. und exports flows to Playwright Test (TypeScript only).
- **Browser Use** also has domain allowlists and domain-scoped secrets, and documents them as "not a sandbox". und enforces scope at the network layer, but its injection heuristics are not a sandbox either. See the [security model](security-model.md).

## Sources

- Playwright MCP: README, https://github.com/microsoft/playwright-mcp (accessibility snapshots, `--snapshot-mode`, `browser_find`, `--browser`, `--allowed-origins` / `--blocked-origins` "does not serve as a security boundary", `--secrets` "a convenience and not a security feature", `--allowed-hosts`, `--codegen`, tracing, video).
- Browser Use: README, https://github.com/browser-use/browser-use (`allowed_domains` / `prohibited_domains` "a guard for an aligned model, not a sandbox", cloud stealth and live view, enterprise approvals and audit logging); sensitive data: https://docs.browser-use.com/open-source/examples/templates/sensitive-data.md; a past allowlist bypass: https://osv.dev/vulnerability/GHSA-x39x-9qw5-ghrf.
- Stagehand: README, https://github.com/browserbase/stagehand; MCP: https://docs.stagehand.dev/v3/integrations/mcp/introduction.md; caching: https://docs.stagehand.dev/v3/best-practices/caching; variables: https://docs.stagehand.dev/v3/basics/act.
- Obscura: README, https://github.com/h4ckf0r0day/obscura (CDP server, MCP, `--stealth`, private-network block, `--obey-robots`, `OBSCURA_CDP_TOKEN`).
- Lightpanda: README, https://github.com/lightpanda-io/browser; MCP tools: https://lightpanda.io/docs/reference/mcp-tools; Markdown and AXTree: https://lightpanda.io/docs/guides/markdown-axtree; Web Bot Auth: https://lightpanda.io/blog/posts/web-bot-auth-support.
