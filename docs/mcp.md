# MCP server

`und mcp` exposes und-agentic-browser to MCP clients (Claude Code, Claude Desktop, Cursor, VS Code and others). It speaks stdio by default and Streamable HTTP with `--http`.

The server wraps the same `UndPage` the library uses, so it has the same engine router (cheap HTTP engine first, Chromium when a page needs it), the same snapshots with refs, and the same policy layer. On top of that it adds human confirmation for sensitive actions.

## Install and connect

The package is not on npm yet. You can run the prebuilt release package (`npx -y https://github.com/mayank-urnextdoor/und-agentic-browser/releases/download/v0.1.0/und-agentic-browser-0.1.0.tgz mcp`; npm downloads dependencies on first use, so run it once by hand with `--version` first), run it from GitHub source (`npx -y github:mayank-urnextdoor/und-agentic-browser mcp`, which compiles on first use and takes several minutes), or build a clone and point your client at the build:

```sh
git clone https://github.com/mayank-urnextdoor/und-agentic-browser && cd und-agentic-browser
npm ci && npm run build
npx playwright-core install chromium   # optional: JavaScript pages, screenshots, PDF
```

In the configs below, replace `/path/to/und-agentic-browser` with the clone's absolute path. On Windows, JSON configs can use forward slashes (`C:/Users/you/und-agentic-browser/dist/cli/bin.js`); backslashes must be doubled (`C:\\Users\\you\\…`). `node` must be on the PATH the client sees.

Once the package is published, `npx -y und-agentic-browser mcp` runs the same thing (the package's only bin is `und`). On Windows, `npx` is a `.cmd` script that MCP clients cannot start directly: use `"command": "cmd", "args": ["/c", "npx", "-y", "und-agentic-browser", "mcp"]` (Claude Code: `claude mcp add und -- cmd /c npx -y und-agentic-browser mcp`).

### Claude Code

Pick one (they are alternatives; [`claude-code.sh`](https://github.com/mayank-urnextdoor/und-agentic-browser/blob/main/examples/mcp/claude-code.sh) and [`claude-code.ps1`](https://github.com/mayank-urnextdoor/und-agentic-browser/blob/main/examples/mcp/claude-code.ps1) list them with comments):

```sh
# macOS / Linux
claude mcp add --scope user und -- node /path/to/und-agentic-browser/dist/cli/bin.js mcp
# Windows (PowerShell)
claude mcp add --scope user und -- node C:\path\to\und-agentic-browser\dist\cli\bin.js mcp
# with the live view (approvals and hand-offs in your browser; see "Live view" below)
claude mcp add und -- node /path/to/und-agentic-browser/dist/cli/bin.js mcp --live --live-open
# HTTP (start the server first, see below)
claude mcp add --transport http und-http http://127.0.0.1:8931/mcp --header "Authorization: Bearer $UND_MCP_TOKEN"
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "und": { "command": "node", "args": ["/path/to/und-agentic-browser/dist/cli/bin.js", "mcp", "--live", "--live-open"] }
  }
}
```

Windows: [`claude_desktop_config.windows.json`](https://github.com/mayank-urnextdoor/und-agentic-browser/blob/main/examples/mcp/claude_desktop_config.windows.json) (`"C:/path/to/und-agentic-browser/dist/cli/bin.js"`).

### Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "und": { "command": "node", "args": ["/path/to/und-agentic-browser/dist/cli/bin.js", "mcp", "--snapshot-mode", "interactive"] }
  }
}
```

Windows: [`cursor-mcp.windows.json`](https://github.com/mayank-urnextdoor/und-agentic-browser/blob/main/examples/mcp/cursor-mcp.windows.json); HTTP: [`cursor-mcp.http.json`](https://github.com/mayank-urnextdoor/und-agentic-browser/blob/main/examples/mcp/cursor-mcp.http.json).

### VS Code (`.vscode/mcp.json`)

```json
{
  "inputs": [{ "type": "promptString", "id": "und-token", "description": "und mcp bearer token", "password": true }],
  "servers": {
    "und": { "type": "stdio", "command": "node", "args": ["${userHome}/und-agentic-browser/dist/cli/bin.js", "mcp"] },
    "und-http": { "type": "http", "url": "http://127.0.0.1:8931/mcp", "headers": { "Authorization": "Bearer ${input:und-token}" } }
  }
}
```

`${userHome}` assumes the clone is in your home directory; use the absolute path otherwise.

Ready-to-copy files are in [`examples/mcp/`](https://github.com/mayank-urnextdoor/und-agentic-browser/tree/main/examples/mcp).

## Options

```text
und mcp [options]                        stdio (default)
und mcp --http [--port 8931] [options]   Streamable HTTP on http://127.0.0.1:<port>/mcp
```

| Option | Default | Meaning |
|---|---|---|
| `--engine auto\|lite\|obscura\|lightpanda\|cdp\|chromium` | `auto` | Engine; `auto` starts cheap and escalates |
| `--no-escalate` | | Never switch engines automatically |
| `--headed` / `--headless` | headless | Visible window (one way to make `browser_handoff` work; see `--live`) |
| `--live`, `--live-port N`, `--live-open` | off | Loopback live view in the user's browser: watch the pages, hash-chained audit tail, `browser_handoff` (works headless) and, when the client has no elicitation, approvals. Starts with the server; its URL carries an access token and is printed on stderr and written owner-only to `<cache>/live/mcp-<pid>.url` (see [Live view](#live-view)). `--live-open` opens it in the default browser when a hand-off or approval is waiting and nobody has it open. With `--http` there is one live view for all MCP sessions (it lists every session's pages), so a fixed `--live-port` works with any number of sessions |
| `--isolated` / `--profile <dir>` | isolated | Persistent profile keeps the full storage state (cookies and localStorage) in `<dir>/storage-state.json`, written owner-only (file 0600, directory 0700 on POSIX; on Windows it inherits the directory's ACL, so put it in your user profile) |
| `--output-dir <dir>` | `<tmp>/und-mcp-output` | Where screenshots and PDFs are written |
| `--allowed-origins <list>` | any | Navigation allowlist (`example.com`, `*.example.org`, `https://a.com:8443`) |
| `--allowed-write-origins <list>` | any | Clicks, typing and so on only on pages from these origins |
| `--blocked-hosts <list>` | | Never visit these hosts (alias `--block-host`); also matches them written with a trailing dot (`localhost.`) or in Unicode / punycode form |
| `--allow-private-network` | off | Allow localhost and private IPs (turns SSRF protection off) |
| `--confirm auto\|token` | `auto` | `auto`: elicitation if the client supports it, else the live view (with `--live`), else confirm tokens. `token`: always tokens |
| `--snapshot-mode full\|interactive\|viewport` | `full` | Snapshot mode for navigate and snapshot |
| `--snapshot-max-tokens N` | `5000` | Budget for each returned snapshot as a whole: header, envelope and warnings included (`0` = unlimited); interactive elements are kept first |
| `--action-snapshot diff\|interactive\|full\|none` | `diff` | What actions return |
| `--caps pdf,evaluate,upload\|all` | none | Optional tool groups |
| `--upload-root <dir>` | none | Directories `browser_file_upload` may read (repeatable) |
| `--audit <file>` (alias `--audit-log`) | | Redacted, hash-chained JSONL audit log (`und audit verify <file>`). The head hash is printed on stderr at exit; keep it and check later with `und audit verify <file> --expect-head <hash>` to detect deleted newest entries |
| `--scope-read <list>` | none | Task read scope: origins pages may load from (also enforced when page JS navigates) |
| `--scope-write <list>` | none | Task write scope: state changes elsewhere need confirmation (needs `--scope-read`) |
| `--strict-scope` | off | Sub-resources must also be in the read scope |
| `--sensitive <list\|all>` | none | Origins whose logged-in state is sensitive for the Rule of Two; `all` = the whole session |
| `--timeout <s>`, `--cdp-endpoint <url>` | `30` | As in `und fetch` |
| `--http`, `--port`, `--host`, `--token`, `--allowed-http-origin` | | HTTP transport, see below |

The usual environment variables (`UND_ENGINE`, `UND_ALLOW_PRIVATE_NETWORK`, `UND_CDP_ENDPOINT`, `UND_HEADLESS`, `UND_AUDIT_LOG`, `UND_CACHE_DIR`, `UND_OBSCURA_BIN`, `UND_LIGHTPANDA_BIN`) apply. Flags win. An unknown `--engine` (or `UND_ENGINE`) is refused at startup with the list of valid names; usage errors print one line and a pointer to `und mcp --help`.

`und mcp` loads only the MCP layer at startup (about 1 s to `initialize` on a slow laptop); the browser layer, Playwright and the policy load on the first tool call.

## Tools

Refs come from the latest snapshot: `e12` in the main document, `f1e3` inside an iframe. Numbering restarts at `e1` for every new document. Tools that take a ref accept an optional `element` description, as Playwright MCP does, so clients can switch between the two.

| Tool | Arguments | Notes |
|---|---|---|
| `browser_navigate` | `url` | Returns status and a snapshot |
| `browser_back`, `browser_forward`, `browser_reload` | | On a browser engine: the browser's own history (bfcache, form and scroll state). On lite, or for pages from before an engine switch: the tab's own list, re-loading the URL |
| `browser_snapshot` | `mode?` (`full\|interactive\|viewport\|diff`), `max_tokens?` | |
| `browser_click` | `ref`, `element?`, `confirm_token?` | |
| `browser_type` | `ref`, `text`, `submit?`, `element?`, `confirm_token?` | Types key by key; `submit` presses Enter |
| `browser_fill` | `ref`, `value`, `element?`, `confirm_token?` | Replaces the value |
| `browser_fill_form` | `fields[{ref, value, type?, name?}]`, `confirm_token?` | `type`: `textbox`, `checkbox`, `radio`, `select`, `combobox`. Every field is checked (and confirmed if needed) before any field changes |
| `browser_select_option` | `ref`, `values[]`, `element?`, `confirm_token?` | Native `<select>`; label or value |
| `browser_press_key` | `key`, `ref?`, `confirm_token?` | `Enter`, `Escape`, `ArrowDown`, `Control+A` and so on |
| `browser_handle_dialog` | `accept`, `prompt_text?`, `confirm_token?` | Answers the `confirm()` / `prompt()` the page is paused on (Playwright MCP naming); see [Dialogs and popups](#dialogs-and-popups) |
| `browser_hover` | `ref`, `element?` | Real pointer input (Playwright hover): JS handlers run and CSS `:hover` applies; works inside iframes |
| `browser_scroll` | `direction?`, `amount?`, `ref?` | Waits briefly (up to ~2 s) for lazily loaded content before the diff |
| `browser_wait_for` | `text?`, `text_gone?`, `time?`, `timeout?` | |
| `browser_tabs` | `action` (`list\|new\|select\|close`), `id?`, `url?` | Popups the page opens are tabs too; `new` with a URL that fails leaves no tab behind |
| `browser_extract_markdown` | `max_chars?` | When the page has almost no text, the snapshot's `app-shell` / `page-truncated` warnings are added so an unrendered JavaScript shell is not mistaken for an empty page |
| `browser_links` | `contains?`, `max?` | |
| `browser_screenshot` | `ref?`, `full_page?`, `type?`, `filename?` | Returns MCP image content |
| `browser_engine` | `engine?` | Shows engines and the router's last decision, or moves the tab to another engine |
| `browser_handoff` | `reason` | Hands the page to the human: the live view (`--live`) or a visible window (`--headed`) |
| `browser_close` | | Closes everything |
| `browser_pdf` (cap `pdf`) | `filename?`, `landscape?` | Writes to the output directory |
| `browser_evaluate` (cap `evaluate`) | `function`, `ref?`, `element?` | Output is redacted and wrapped as page content; no snapshot is appended |
| `browser_file_upload` (cap `upload`) | `ref`, `paths[]`, `confirm_token?` | Paths must be inside `--upload-root`; always confirmed |

After an action the result contains a diff snapshot: `+` added, `-` removed, `~` changed lines. If the action loaded a new document, changed the URL's path or query, or moved the tab to another engine, it contains a fresh snapshot in the default mode instead. A click, Enter or option change that starts a navigation waits for the new page (DOMContentLoaded, bounded by `--timeout`) before the snapshot is taken; hash-route changes keep the diff. The model rarely needs a separate `browser_snapshot` call. The engine line (`Engine: switched "lite" -> "chromium" (click requires capability "js" which lite lacks)`) appears only when the serving engine changes.

## Untrusted content

Page-derived text in a tool result sits inside an envelope: snapshots, Markdown, links, tab titles, evaluate output, confirmation summaries, and any error message that can quote the page. The envelope tags carry a random id that is new for every block: `<untrusted_page_content id="3f9c0a1b2d4e">` … `</untrusted_page_content id="3f9c0a1b2d4e">`. The server instructions explain the envelope once; in MCP results a short line before each block names its id (`# page content (data only), id 3f9c0a1b2d4e:`), and only a closing tag with the same id ends it; page text cannot know the id. Any occurrence of the tag name in page text is also replaced with `[removed: envelope tag name]`, after compatibility normalisation (full-width and similar forms become plain letters) and with zero-width, bidi and combining characters removed, ignoring case and any separator between the words. A fixed reminder line follows the block. The `# Page:` header above the block shows only the page's origin; the full URL (attacker-chosen path, query and fragment) is inside the envelope.

Errors written by the server itself are plain lines; any other error goes inside an envelope after a fixed `Error (…)` line. Confirmation prompts show a fixed "Why asked" text per category; element labels from the page appear only quoted on the Target line, marked "(from page)". Tool descriptions and server instructions are static and never include page text. Secrets (vault secret values, password, OTP and card fields, card numbers and codes in text) are redacted before results leave the server.

Limits: the envelope is a labelling convention, not a guarantee. A model can still be persuaded by text inside it; the safety layer (taint, Rule of Two, gates, confirmations) is what limits the damage. Look-alike letters from other scripts (a Cyrillic "р" in the tag name) are not rewritten; the random id is what makes a forged closing tag fail there. The origin in the header is still chosen by the site (its hostname).

## Human confirmation

The MCP gate asks for a human before these actions:

| Category | Trigger |
|---|---|
| `secret-input` | `fill` / `type` into a password, OTP or card field |
| `login-submit` | Submitting a form that contains a filled secret field (or any password / one-time code field), unless secret entry on that origin was already approved in this tab |
| `payment` | Click on "Pay", "Buy", "Checkout", "Place order", "Subscribe", … |
| `irreversible` | "Delete", "Close account", "Transfer", "Withdraw", … |
| `send-message` | A button such as "Send", "Post", "Publish", "Reply", "Comment" |
| `file-upload` | Every `browser_file_upload` |
| `cross-origin-form` | A submit whose form action points to a different origin than the page |

To find the form's destination, method and fields, the server probes the element in the page before a click or Enter. Interactive tools therefore move the tab to a JavaScript engine first.

**With elicitation** (the client declares `elicitation.form`), the server asks the user directly. The prompt shows a summary the server builds itself: the action category, why it is asked, the tool and tab, the page origin, the target's role and quoted label, the destination origin and method (flagged when it differs from the page), and the form data. Secret values appear only as `•••••• (N chars, hidden)`. The action runs only on an explicit "approve". If the user declines or does not answer, the tool returns an error saying the action was not performed.

**In the live view** (`--live`, the client has no elicitation, and not `--confirm token`): the approval card appears in the live view and the action waits for a person to click Approve there (a real human click; the model never sees the live view token). If nobody has the live view open, the server waits a few seconds (with `--live-open` it opens it in the default browser), then returns `APPROVAL NEEDED`: the action was not performed, no token is issued, and the model is told to ask the user to open the live view (where to find its URL) and repeat the call. stderr says `waiting for approval in the live view: <url>` while one is pending.

**Without elicitation or a live view** (or with `--confirm token`), the tool does not run the action. It returns `CONFIRMATION REQUIRED` with the same summary (inside the untrusted envelope, because labels come from the page), plus `structuredContent: { status: "confirmation_required", confirm_token, expires_at, categories }`. The model must ask the user. Only if the user approves does it repeat the same call with `confirm_token`. The token:

- comes only from this server. It is 144 random bits; only a hash is stored. Page content cannot create or guess one, and a made-up token is never accepted.
- is single use: it is deleted on first successful use.
- expires after 5 minutes.
- is bound to the exact action: a hash of the tool name, every argument (including the typed value), the tab, the page origin and path, and the gated action (kind, ref, target role and name, category, form destination, file hashes). If anything changes, for example a different value or a ref that now points at "Pay ₹10,000", the token is rejected and a new confirmation is required.

If one call needs several approvals (for example a form with two secret fields), each new token covers everything approved so far in that call, so one retry completes the call.

### How this fits the library's safety layer

The server's Policy uses the MCP gate above first and the library's default `sensitiveActionGate()` as a fallback (consent buttons, downloads, clipboard writes, payment-provider frames), so every action gets exactly one gate verdict. The Policy then adds its own rules (task scope, taint / exfiltration, Rule of Two) and calls the server's confirm handler once with a `ConfirmationSummary`: the broker turns that into one elicitation or one token, and the summary shows the destination, the data that would be sent (secrets masked) and every rule that asked (`Safety rules: ...`). Extra categories: `sensitive`, `write-scope`, `exfiltration`, `rule-of-two`. Because the Rule of Two and taint can apply to navigations, `browser_navigate`, `browser_back` / `forward` / `reload`, `browser_tabs` (new) and `browser_evaluate` accept `confirm_token` too. Requests that an action causes (for example a cross-origin POST) are confirmed at the network layer through the same broker and token. After the human approved typing a password on an origin, submitting that login form back to the same origin is not asked again, unless something other than that secret entry made the session sensitive.

## Hand-off

With `--live`, `browser_handoff` pauses the agent and hands the page to the human in the live view (screencast plus forwarded clicks and keys; works headless); the tool returns when they press Done, with a full snapshot. If nobody has the live view open within a few seconds, the tool returns at once and tells the model what to tell the user (open the live view: its origin, and the file holding the full URL); the hand-off stays open (page actions wait for it) and the next `browser_handoff` call waits for Done. Otherwise `browser_handoff` needs `--headed`. The server moves the tab to a real browser window. If the client supports elicitation, it asks the user to do the step and tick "Done", then returns a snapshot. Without elicitation it tells the model to ask the user in chat. When the server runs headless, the tool explains how to restart with `--headed` (and `--profile` to keep the login).

## Dialogs and popups

JavaScript dialogs used to be dismissed silently. Now:

- `alert()` and "leave this page?" (`beforeunload`) prompts are accepted automatically and reported in the result (`The page showed an alert; it was accepted automatically.` plus the quoted message, inside the envelope).
- `confirm()` and `prompt()` pause the page. The action that opened one returns at once with `Dialog open: confirm "…" (from page)` and asks the model to call `browser_handle_dialog` with `accept: true` (OK; `prompt_text` answers a prompt) or `accept: false` (Cancel). Until then, other page tools answer with the same notice instead of hanging; `browser_tabs`, `browser_engine` (to look) and `browser_close` still work.
- Accepting goes through the gate like a click on the dialog's OK button whose label is the dialog's message: a `confirm("Delete this item?")` or `confirm("Pay ₹499 now?")` needs the user's approval (`irreversible`, `payment`, `send-message`) before it is accepted. Whatever the wording, accepting is a state-changing action: it needs approval while the Rule of Two holds, and on a page outside a declared write scope (`--scope-write`), because the page's script decides what OK does. Cancelling is never gated.
- A `prompt_text` answer is checked like typing into a field on that page: taint (data read on another site, e.g. an account id from your inbox, asks before it reaches this page), the Rule of Two, value and secret-field rules (a prompt asking for a password, PIN or code counts as a secret field). The answer is masked in the confirmation summary.

Pages that open a new tab or window (`target=_blank` links, `window.open`, form targets) get a new tab of their own in the same browser context. The result says `The page opened a new tab: tab N` with its URL (inside the envelope); the current tab does not change, so switch with `browser_tabs` `select`. A popup's requests are policy-checked like any other, and its load is in the audit log.

Dialog and popup handling needs a browser engine (chromium, cdp). In auto mode, actions run there anyway.

## Live view

`--live` starts a loopback web page for the user (see [live-view.md](live-view.md)): it shows the agent's pages, the timeline and the audit tail, takes approvals when the MCP client cannot ask (no elicitation), and is where `browser_handoff` hands the page over. MCP clients usually hide the server's stderr, so the URL is:

- printed on stderr at startup (before the first tool call), and again whenever an approval or hand-off is waiting, and
- written to `<cache>/live/mcp-<pid>.url`, owner-only (file 0600 in a 0700 directory on macOS / Linux; on Windows the per-user `%LOCALAPPDATA%\und\cache\live` directory's ACL applies), kept current and removed at exit. The file is created fresh each time (O_EXCL, plus O_NOFOLLOW on macOS / Linux, where the directory must belong to you). `<cache>` is `UND_CACHE_DIR`, or `~/.cache/und` (Linux), `~/Library/Caches/und` (macOS), `%LOCALAPPDATA%\und\cache` (Windows).

Each link works **once**: opening it swaps its one-time token for a session cookie and a new link is minted (the file and the next stderr notice carry it), so a link left in browser history or a log is useless; opening an old link again in the browser that already has the session just continues it. The session cookie is not the access token and is scoped to a random path the page lives under, so other local servers your browser visits on 127.0.0.1 never receive it. The link is never shown to the model; the model is only told where the user can find it. `--live-open` opens it in the default browser when a hand-off or an approval is waiting and nobody has it open.

Caveat: an agent that can run shell commands as you (Claude Code, Cursor agents) could read that file and approve its own actions in the live view. For a hard human-in-the-loop with such agents, prefer a client with elicitation, or leave out `--live`.

## HTTP transport

```sh
# macOS / Linux
export UND_MCP_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")
und mcp --http --port 8931
```

```powershell
# Windows (PowerShell)
$env:UND_MCP_TOKEN = node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
und mcp --http --port 8931
```

(`und` here is `node /path/to/und-agentic-browser/dist/cli/bin.js` until the package is installed globally.)

- Binds to `127.0.0.1` by default. Any other `--host` prints a warning.
- Every request needs `Authorization: Bearer <token>`. A missing or wrong token gets `401` with `WWW-Authenticate: Bearer`. The token must be at least 16 characters; without `--token` / `UND_MCP_TOKEN` one is generated and printed on stderr.
- On a loopback bind, requests with a non-loopback `Host` header get `403` (DNS rebinding). Requests with a browser `Origin` that isn't the server's own loopback origin or listed in `--allowed-http-origin` also get `403`.
- Each MCP session has its own server and browser. At most 8 sessions run at once, idle sessions close after 30 minutes, and request bodies are limited to 4 MiB.

## Caveats

- Back and forward use the browser's own history only while the tab stays on one browser engine. In auto mode a navigation to a page lite can serve moves the tab back to lite (a new session), so they then replay the URL from the tab's own list (a fresh load; POST results are not resubmitted). Use `--engine chromium` when you need real history throughout.
- Tabs of one MCP session share one browser context per engine (cookies, localStorage, cache), like tabs of one window. Engines do not share with each other: lite tabs share one cookie jar, chromium tabs one context; a new tab starts with the current tab's state, and an engine switch carries cookies and localStorage over (cookies already in the shared context win). Popups opened by pages become tabs in the same context.
- Requests refused at the proxy (connection level) carry no page, so with several tabs they are reported to the action of whichever tab is acting.
- Hover and upload use Playwright on the acting engine (real pointer input, `setInputFiles`), main document and iframes alike. In auto mode they, like every action, never run on the Obscura / Lightpanda read tier: the tab moves to chromium first and the engine change is reported.
- The confirmation probe runs in the page's main world. A hostile page can lie about its own form (for example hide a cross-origin action). Name-based checks (pay, delete, send) and secret-field checks come from the snapshot and still apply. Like the rest of the gate, this is a heuristic and not a guarantee; see [SECURITY.md](../SECURITY.md).
- After a crash (or when the user closes a headed window) the next tool call says so once (`The browser closed or crashed…`), drops the dead tabs and starts a fresh browser on demand.
- In token mode the model sees the token. The server cannot prove the user approved; it guarantees that only an action the server itself described can run, and only once. Use a client with elicitation support for a hard human-in-the-loop.
- `browser_evaluate` can do anything the page can, including submitting forms, without the semantic checks. Keep it off unless needed.
- `browser_file_upload` accepts only regular files inside the upload roots; the path is checked lexically before any file-system access and again after symlinks are resolved, and every failure returns the same message, so the tool cannot be used to probe which files exist.
- With `--sensitive` (Rule of Two), opening a new tab at, or typing into, any origin that is not in `--sensitive <origins>` asks for confirmation once untrusted content has been read. List the sites the agent works on.
