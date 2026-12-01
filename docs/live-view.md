# Live view, confirmations and human hand-off

The live view is a small local web page that shows what an agent is doing in its browser and lets a person step in. It runs inside your process, binds to `127.0.0.1` only, and has no external dependencies (no CDN, no frontend build).

![Live view, desktop, light](images/live-desktop-light.png)

What it shows:

- **The page**, live. Chromium and `cdp` engines stream frames with CDP `Page.startScreencast`. Engines that can only take screenshots are polled once a second. `lite` has no rendering, so the view says so and you read the snapshot instead.
- **Current URL, title, engine and router decision** (which engine served the page and why, including escalations).
- **Timeline** of every agent action: target element, result, and the policy verdict (`allowed`, `confirmed`, `denied`, `not approved`). Typed values never appear, only their length.
- **Audit log tail** (the same redacted entries the JSONL audit log gets).
- **Snapshot**: the exact text the agent last read.
- **Approvals** waiting for you, and the **hand-off** controls when the agent asks for help.

It works on phone screens (single column, approvals first) and follows the system light/dark setting (the Theme button cycles system, light, dark).

## Start it

From the CLI:

```sh
und live https://example.com            # opens the page and hands it to you; Done prints the snapshot
und replay flow.json --live             # watch a replay; hand-off steps wait for you
und record https://example.com --out flow.json
```

Each prints a URL such as `http://127.0.0.1:53817/?token=...`. Open it on the same machine. The link works once: opening it starts a session in that browser and a new link is minted, so a copy left in history or a log is dead. `und mcp --live` prints the current link again (and keeps its URL file up to date) whenever an approval or hand-off is waiting.

From code:

```ts
import { createBrowser, sensitiveActionGate, startLiveView } from 'und-agentic-browser';

const live = await startLiveView();                      // { port?, host?, confirmTimeoutMs?, handoffTimeoutMs? }
const browser = await createBrowser({
  engine: 'chromium',
  policy: live.policyOptions({ gate: sensitiveActionGate() }),  // confirmations + audit tail
});
live.attach(browser);                                     // timeline, screencast, hand-off handler
console.error(`live view: ${live.url}`);
```

`createLiveBrowser(browserOptions)` does the three steps in one call and returns `{ browser, live }`.

## Confirmations

`LiveHub.confirm` implements the `ConfirmHandler` contract from `src/policy/gate.ts`. When the gate returns `needsConfirmation` (for example `sensitiveActionGate()` before "Place order" or before typing into a password field), the action waits and the live view shows a card with:

- what will happen (`Click an element on https://shop.example`), built by und from the `GateAction`, not from the page;
- the gate's reason;
- the page URL and element name, **labelled "from page"** because a page controls those strings;
- for typed data, only the number of characters. Gates never receive values, so the live view cannot show them;
- a countdown. **Approve** runs the action; **Deny** or the timeout (default 120 s) makes it fail with `ConfirmationRequiredError`. Closing the live view denies anything pending.

The card is rendered by the live view's own page, outside the screencast image, with `textContent` only. Page content cannot draw over it, inject markup into it or click it: the screencast is a picture, and the approve endpoint only accepts same-origin JSON POSTs carrying the session cookie and the confirmation's random id.

<img src="images/live-mobile-dark.png" alt="Approval card on a phone, dark theme" width="300">

## Human hand-off

![Hand-off in progress, desktop, dark](images/live-handoff-dark.png)

```ts
const { outcome, snapshot } = await page.handoff('Solve the CAPTCHA, then press Done');
// outcome: 'done' | 'timeout' | 'cancelled'; snapshot: fresh interactive snapshot for the agent
```

While a hand-off is active:

- the agent is paused: any other `goto` / action on that page waits until the hand-off ends;
- the live view shows "You have control". Clicks and taps on the picture, keys typed while it is focused, wheel scrolling, the Enter/Tab/Backspace/Esc buttons and the "Send text" field are forwarded with CDP `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent` and `Input.insertText`;
- network policy still applies to everything the page loads (SSRF rules, blocked hosts);
- **Done** resumes the agent, which receives a new snapshot of wherever you left the page (refs from before the hand-off may be stale).

Use it for CAPTCHAs, MFA / OTP codes, logins, consent screens, anything a person must do. **und never tries to solve CAPTCHAs automatically**, and does not ship or integrate CAPTCHA-solving services.

What you type is sent to the page and nowhere else. It is not stored, not logged, not on the timeline (which only says "typed into textbox "Email"") and not recorded into flows; the recorder turns it into a `{{variable}}` with no value. The "Send text" field is a password-type input so it is not shown on your screen either. The agent only sees the page afterwards through a snapshot, which redacts password, OTP and card fields.

Without a CDP engine (screenshots only, or `lite`) input cannot be forwarded; the live view says so. Run the agent with `engine: 'chromium'` (or `headless: false` / `UND_HEADLESS=false` for a visible window you can use directly) when you expect to hand off.

## Security of the live view

| Measure | Detail |
|---|---|
| Loopback only | Binds `127.0.0.1` (or `::1`); other addresses are refused. |
| Token | The printed URL carries a single-use link token. The first request swaps it for a fresh random `HttpOnly; SameSite=Strict` session cookie scoped to a random path (`/s/<random>/`, because cookies are not port-specific) and redirects there, so the token leaves the address bar; a new link token is minted for the next person. Scripts use `Authorization: Bearer <token>` with the separate API token (`LiveView.token`), which never appears in a URL. No credentials: `401`; wrong ones: `403`. |
| DNS rebinding | Requests whose `Host` is not the loopback address and port are rejected (`403`). |
| CSRF | State changes are `POST` with `application/json`, a same-origin `Origin`, and `Sec-Fetch-Site` same-origin; plus the SameSite cookie. |
| CSP | `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. No inline script or style, no third-party origins. Also `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, `no-store`, COOP/CORP same-origin. |
| Rendering | All dynamic text is inserted with `textContent`; page-derived strings are clipped and labelled. |
| Redaction | URLs pass through `redactUrl` (credentials and sensitive query parameters masked), names and errors through `redact` (card numbers, OTP-like codes). The audit tail uses the same redaction as the JSONL log. |
| Input | Only whitelisted key names; text is capped at 1000 characters per event; coordinates must be fractions of the frame; input is only accepted for the active hand-off id. |

Treat the URL like a password while the process runs: anyone who can open it on your machine can approve actions. Other local processes that can already read your memory or cookies are out of scope.

## API reference

- `startLiveView(opts)` -> `LiveView { url, origin, token, hub, policyOptions(base), attach(browserOrPage), close() }`
- `createLiveBrowser(browserOptions & { live? })` -> `{ browser, live }`
- `LiveHub`: `confirm` (ConfirmHandler), `ask(action, reason, safety?)` (same, resolving `approved` / `denied` / `timeout` / `shutdown`), `handoff` (HandoffHandler), `auditSink`, `decide(id, approve)`, `finishHandoff(id)`, `input(handoffId, event)`, `state()`, `events` (`state`, `frame`, `human`, `pending` when an approval starts waiting, `handoff` when a hand-off starts).
- `LiveServer`: `url`, `origin`, `token`, `watching` (someone has the view open: an event stream, or a poll in the last 10 s).
- `UndPage` additions: `handoff(reason, { timeoutMs?, snapshot? })`, `handoffActive`, `events` (`action`, `navigate`, `snapshot`, `handoff`, `engine`, `close`), `onBeforeAction(hook)`, `handoffHandler`. `UndBrowser`: `events` (`page`), `handoffHandler`, `openPages()`.

HTTP routes (all need the session cookie or bearer token; in a browser they live under `/s/<random>/`): `GET /`, `GET /assets/app.js`, `GET /assets/app.css`, `GET /api/state`, `GET /api/events` (server-sent events: `state`, `frame`), `GET /api/frame` (latest frame, for polling), `POST /api/confirm {id, decision: 'approve'|'deny'}`, `POST /api/handoff/done {id}`, `POST /api/handoff/input {id, event}`.

## Limitations

- The screencast and input forwarding need a Chromium CDP session (`chromium` or `cdp` engines). The live view reads the Playwright page behind a session structurally (`playwrightPageOf`) so the engine contract did not change; a future `Session.cdp()` hook would make that explicit.
- Human clicks inside cross-origin iframes reach the page but are not described on the timeline or recorded as steps.
- One hand-off per page at a time. The view follows the most recently active page.
- Browsers without `EventSource` (some embedded or agent browsers), or where the event stream keeps failing, fall back to polling `/api/state` and `/api/frame` once a second; the status pill then reads "Live (polling)".

## With the safety layer

The live view's confirm handler is a regular `ConfirmHandler`: it receives the Policy's `ConfirmationSummary` and shows the destination, the data a form or request would send (secret fields masked, typed values only as lengths) and the safety rules that asked (`gate`, `write-scope`, `taint`, `rule-of-two`, ...). The Policy asks once per action with every reason combined.

The audit tail shows the hash-chained entries exactly as the JSONL log wrote them (`#seq` and the start of each entry's hash); without a log file the hub chains them in memory the same way. `und audit verify <file>` checks the file.

`und mcp --live` starts the same live view next to an MCP server, at startup: watch the agent, read the audit tail, and take over for `browser_handoff`. Approvals go to the MCP client when it supports elicitation; otherwise they appear here (a person clicks Approve), and confirm tokens are the last resort. The URL is printed on stderr and written owner-only to `<cache>/live/mcp-<pid>.url` because MCP clients usually hide stderr; `--live-open` opens it in the default browser when something is waiting. While an approval waits, the console prints `waiting for approval in the live view: <url>` (also for `und live`). See [mcp.md](mcp.md#live-view).
