# Security

und-agentic-browser lets AI agents read and act on web pages. Pages are untrusted input and agents are easy to manipulate, so the library treats both the network and page content as hostile by default.

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability). Include a minimal reproduction (a page or URL pattern plus the `und` command or API calls). We aim to acknowledge within 7 days. There is no bug bounty.

## Threat model (summary)

| Threat | What we do | Where |
|---|---|---|
| **SSRF**: an agent (or a redirect, iframe, sub-resource) reaches localhost, private ranges, link-local / cloud metadata (169.254.169.254) | Hostnames are resolved and every address must be public unicast (ipaddr.js range check, IPv4-mapped IPv6 unwrapped). Off unless `allowPrivateNetwork` or a port-specific `trustedHosts` entry. `lite` re-checks the IP at socket connect time (defeats DNS rebinding). Chromium intercepts every request; main-frame navigations are fetched hop by hop so each redirect target is checked before it is requested. | `src/policy/ssrf.ts`, `src/policy/policy.ts`, `src/net/http.ts`, `src/engines/chromium.ts` |
| **Dangerous schemes**: `file:`, `chrome:`, `chrome-extension:`, `edge:`, `about:` (except `about:blank`), `view-source:`, `devtools:`, `javascript:`, `data:` for navigation | Navigation allows only `http`, `https` and `about:blank`. | `Policy.checkUrlStatic` |
| **Prompt injection via page content** | All page content (including URL, title, query string and fragment) is wrapped in an `<untrusted_page_content>` envelope that page text cannot close. Non-rendered text (display/visibility/opacity, `hidden`, `aria-hidden`, 0-2 px fonts, off-screen, clipped / sr-only, zero-height overflow, text in the background colour) is dropped and counted. Instruction-like text is marked `[suspicious]` and warned about. Text-carrying URL fragments are flagged. | `src/snapshot/page-agent.ts`, `src/snapshot/render.ts`, `src/policy/untrusted.ts` |
| **Secret leakage** into model context or logs | Values of password, OTP (`autocomplete=one-time-code`, name hints), card and similar fields are never collected. Luhn-valid card numbers and OTP-like codes in text are redacted in snapshots, text, markdown and HTML. The audit log never stores typed values (only their length) and masks credentials and sensitive query parameters. | `src/policy/redact.ts`, `src/policy/audit.ts` |
| **Unwanted actions** | Every action goes through `Policy.authorize`: write-origin allowlist, then a `Gate` (`allow` / `deny` / `needsConfirmation`), then an optional `confirm` handler. `sensitiveActionGate()` asks before payments/deletions and secret entry. Everything is audited. | `src/policy/gate.ts` |
| **Impersonation** | We never spoof a browser. `lite` sends `und-agentic-browser/<version> (+repo URL)`; Chromium keeps its real UA and appends the same token. robots.txt is honoured by `und scrape` by default. | `src/version.ts`, `src/net/robots.ts` |

## Known limitations

- **Heuristics, not guarantees.** Hidden-text and injection detection are heuristics. They reduce exposure; they do not make an agent safe on their own. Keep a human in the loop for consequential actions (see `sensitiveActionGate`).
- **Page-controlled JavaScript.** In Chromium the snapshot agent runs in the page's main world, so a hostile page can tamper with built-ins or the agent's ref table. It can only change what the agent sees of *that page* (which it controls anyway), not escape the policy layer, which runs in Node.
- **DNS rebinding in Chromium.** Browser engines check the resolved address before letting a request continue, but Chromium resolves again itself. `lite` is not affected. Sub-resource redirects inside Chromium are not re-checked hop by hop (main-frame navigations are).
- **No-layout engine.** `lite` decides visibility from attributes, inline styles and simple `<style>` rules only; external stylesheets and media queries are not evaluated.
- **`evaluate()` output is not redacted.** It is a programmatic escape hatch; gate it (`kind: 'evaluate'`) if agents can reach it.
- **Popups and downloads.** Downloads are disabled; popups opened by pages are not driven but their requests are still policy-checked.
