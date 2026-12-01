# Security

und-agentic-browser lets AI agents read and act on web pages. Pages are untrusted input and agents are easy to manipulate, so the library treats the network, page content, page JavaScript and the model itself as hostile, and enforces its rules in code outside the model. The full threat model, the mapping to the OWASP Top 10 for Agentic Applications and to real 2025–26 attacks on AI browsers, and the test for each control are in [docs/security-model.md](docs/security-model.md).

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability). Include a minimal reproduction (a page or URL pattern plus the `und` command or API calls) and which guarantee below it breaks. We aim to acknowledge within 7 days and to fix guarantee-breaking issues before anything else. There is no bug bounty.

**In scope**: anything that breaks a guarantee below: a request or connection reaching a target the policy refuses, a page or model getting a vault secret, a secret value appearing in output or the audit log, a state-changing action running without the confirmation the policy requires, page JavaScript influencing the snapshot agent in Chromium, an undetected modification of a keyed (`UND_AUDIT_KEY`) audit log, a `und serve` client reading or writing server files, reaching a network target around the policy proxy, or controlling the browser process.
**Out of scope**: a model obeying visible page text (that is what the confirmation layer is for), heuristic misses that a guarantee still contains, attacks that require control of the machine running the library, and the `cdp` engine's DNS behaviour (documented below).

## What we guarantee

Enforced in code, covered by tests (`tests/safety-*.test.ts`):

- **Navigation rules.** Only `http(s)` and `about:blank` navigations; `file:`, `chrome:`, `devtools:`, extension, `javascript:`, `data:`, `view-source:` are refused, also for link clicks.
- **SSRF.** Loopback, private, link-local and metadata addresses are refused unless explicitly allowed (`allowPrivateNetwork`, `trustedHosts` with port). Launched Chromium connects only to addresses the policy resolved and checked (DNS-pinning proxy), so DNS rebinding and sub-resource redirect hops cannot reach them; `lite` checks at connect time.
- **Task scope.** With `scope`, documents outside the read set are never loaded, whether the agent or page JavaScript asks, and state-changing requests outside the write set never run without confirmation.
- **Secrets.** Vault secrets (`secret:name`) are typed only on their bound origins and never returned to the agent; secret values are scrubbed from every output, error, page URL, confirmation summary and audit entry; password/OTP/card values are not in snapshots, HTML or screenshots (masked), and `evaluate()` results are redacted on a best-effort basis only (secret values the session knows and recognisable formats; code you run can transform a value, e.g. reverse or encode it, past the redaction). Browser processes never inherit und's secrets or API credentials from the environment.
- **`und serve`.** CDP clients get a deny-by-default allowlist of protocol methods on flattened sessions only (no tunnelled `Target.sendMessageToTarget`), cannot read or upload server files, cannot download to the server, and all their web traffic goes through the policy proxy. See [docs/serve.md](docs/serve.md) for the allowlist and its residual limits.
- **Fail closed.** Every action passes `Policy.authorize`. Anything that needs confirmation (default gate: credentials, payments, consent, messages/posts, uploads, downloads, clipboard, cross-origin POST; plus write scope, taint, Rule of Two) is refused unless a `confirm` handler approves it.
- **Tamper evidence (keyed logs).** The JSONL audit log is hash-chained. With `UND_AUDIT_KEY` set (and kept away from the log), it is an HMAC chain and `und audit verify <file>` detects edits, deletions, insertions and reordering by anyone without the key; with `--expect-head <hash>` (a head recorded earlier with `und audit head`, or printed by `und mcp` at exit) it also detects deletion of the newest entries. Without a key the chain only detects accidental corruption (anyone who can write the file can recompute it); und warns about this on stderr and `und audit verify` reports "unkeyed".
- **Honest identity.** We never spoof a browser: `lite` sends `und-agentic-browser/<version> (+repo URL)`; Chromium keeps its real UA and appends the same token. robots.txt is honoured by `und scrape` by default.

## What we do not guarantee

- **Injection detection is heuristic.** Hidden-text removal, `[suspicious]` labels, purchase/message button names, payment-provider lists and the taint threshold reduce exposure; they do not decide safety. Keep a human (or `autoDeny`) behind `confirm`.
- **Without a declared scope or sensitivity**, a plain GET navigation to another origin without data is allowed (it looks like browsing). Declare `scope`, `sensitive` or `sensitiveOrigins` for agents with real accounts.
- **`cdp` engine** (remote browser over CDP) has no DNS pinning; request interception still applies, and the address each response came from is checked afterwards (a rebound page is blanked and reported), but the request itself has already been sent. See docs/security-model.md.
- **Main-world fallback.** Chromium we launch always uses an isolated world (the session fails otherwise). Engines without isolated worlds (some remote `cdp` browsers, managed non-Chromium engines) run the snapshot agent in the page's main world (random non-configurable ref slot, but page prototypes are reachable).
- **The taint guard is a heuristic.** It catches verbatim and simply encoded copies (URL, base64, hex, reversed, split across parameters or DNS labels) of 12+ character runs and OTP-like digit runs; it does not catch paraphrased or slowly leaked data. The Rule of Two is the backstop: declare `sensitive` / `sensitiveOrigins`.
- **Element identity** belongs to the page; a narrow race between marking and clicking exists (see the security model).
- **Vault file permissions** are checked on POSIX only (not Windows ACLs). Audit truncation of the newest entries is detectable only against a head hash you recorded outside the log (`und audit head`, `und audit verify --expect-head`).
- **`evaluate()`** is a programmatic escape hatch: its results are redacted and its cross-origin requests taint-checked, but code you pass runs with page privileges.
- **Screenshots** mask secret fields (and fields a vault secret was typed into), not secrets the page itself draws as ordinary text or images.
