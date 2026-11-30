# MCP server

`und mcp` exposes und-agentic-browser to MCP clients (Claude Code, Claude Desktop, Cursor, VS Code and others). It speaks stdio by default and Streamable HTTP with `--http`.

The server wraps the same `UndPage` the library uses, so it has the same engine router (cheap HTTP engine first, Chromium when a page needs it), the same snapshots with refs, and the same policy layer. On top of that it adds human confirmation for sensitive actions.

## Install and connect

The package is not on npm yet. Until it is, build it locally and use the "local build" variants below:

```sh
git clone https://github.com/mayank-urnextdoor/und-agentic-browser && cd und-agentic-browser
npm ci && npm run build
npx playwright-core install chromium   # optional: JavaScript pages, screenshots, PDF
```

The package's only bin is `und`, so `npx -y und-agentic-browser mcp` runs `und mcp` once the package is published.

### Claude Code

```sh
claude mcp add --scope user und -- npx -y und-agentic-browser mcp
# local build
claude mcp add und -- node /path/to/und-agentic-browser/dist/cli/bin.js mcp
# HTTP (start the server first, see below)
claude mcp add --transport http und-http http://127.0.0.1:8931/mcp --header "Authorization: Bearer $UND_MCP_TOKEN"
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "und": { "command": "npx", "args": ["-y", "und-agentic-browser", "mcp"] },
    "und-local": { "command": "node", "args": ["/path/to/und-agentic-browser/dist/cli/bin.js", "mcp", "--headed", "--profile", "/path/to/und-profile"] }
  }
}
```

### Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "und": { "command": "npx", "args": ["-y", "und-agentic-browser", "mcp"] },
    "und-http": { "url": "http://127.0.0.1:8931/mcp", "headers": { "Authorization": "Bearer ${env:UND_MCP_TOKEN}" } }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "inputs": [{ "type": "promptString", "id": "und-token", "description": "und mcp bearer token", "password": true }],
  "servers": {
    "und": { "type": "stdio", "command": "npx", "args": ["-y", "und-agentic-browser", "mcp"] },
    "und-http": { "type": "http", "url": "http://127.0.0.1:8931/mcp", "headers": { "Authorization": "Bearer ${input:und-token}" } }
  }
}
```

Ready-to-copy files are in [`examples/mcp/`](../examples/mcp).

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
| `--live`, `--live-port N` | off | Loopback live view: watch the pages, hash-chained audit tail, `browser_handoff` in the browser tab (works headless). The URL carries an access token and is printed on stderr only. With `--http` there is one live view for all MCP sessions (it lists every session's pages), so a fixed `--live-port` works with any number of sessions |
| `--isolated` / `--profile <dir>` | isolated | Persistent profile keeps the full storage state (cookies and localStorage) in `<dir>/storage-state.json`, written owner-only (file 0600, directory 0700 on POSIX; on Windows it inherits the directory's ACL, so put it in your user profile) |
| `--output-dir <dir>` | `<tmp>/und-mcp-output` | Where screenshots and PDFs are written |
| `--allowed-origins <list>` | any | Navigation allowlist (`example.com`, `*.example.org`, `https://a.com:8443`) |
| `--allowed-write-origins <list>` | any | Clicks, typing and so on only on pages from these origins |
| `--blocked-hosts <list>` | | Never visit these hosts |
| `--allow-private-network` | off | Allow localhost and private IPs (turns SSRF protection off) |
| `--confirm auto\|token` | `auto` | `auto`: elicitation if the client supports it, else confirm tokens. `token`: always tokens |
| `--snapshot-mode full\|interactive\|viewport` | `full` | Snapshot mode for navigate and snapshot |
| `--snapshot-max-tokens N` | `5000` | Budget for returned snapshots (`0` = unlimited); interactive elements are kept first |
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

The usual environment variables (`UND_ENGINE`, `UND_ALLOW_PRIVATE_NETWORK`, `UND_CDP_ENDPOINT`, `UND_HEADLESS`, `UND_AUDIT_LOG`, `UND_CACHE_DIR`) apply. Flags win.

## Tools

Refs come from the latest snapshot: `e12` in the main document, `f1e3` inside an iframe. Tools that take a ref accept an optional `element` description, as Playwright MCP does, so clients can switch between the two.

| Tool | Arguments | Notes |
|---|---|---|
| `browser_navigate` | `url` | Returns status and a snapshot |
| `browser_back`, `browser_forward`, `browser_reload` | | On a browser engine: the browser's own history (bfcache, form and scroll state). On lite, or for pages from before an engine switch: the tab's own list, re-loading the URL |
| `browser_snapshot` | `mode?` (`full\|interactive\|viewport\|diff`), `max_tokens?` | |
| `browser_click` | `ref`, `element?`, `confirm_token?` | |
| `browser_type` | `ref`, `text`, `submit?`, `element?`, `confirm_token?` | Types key by key; `submit` presses Enter |
| `browser_fill` | `ref`, `value`, `element?`, `confirm_token?` | Replaces the value |
| `browser_fill_form` | `fields[{ref, value, type?, name?}]`, `confirm_token?` | `type`: `textbox`, `checkbox`, `radio`, `select`, `combobox` |
| `browser_select_option` | `ref`, `values[]`, `element?`, `confirm_token?` | Native `<select>`; label or value |
| `browser_press_key` | `key`, `ref?`, `confirm_token?` | `Enter`, `Escape`, `ArrowDown`, `Control+A` and so on |
| `browser_hover` | `ref`, `element?` | Real pointer input (Playwright hover): JS handlers run and CSS `:hover` applies; works inside iframes |
| `browser_scroll` | `direction?`, `amount?`, `ref?` | |
| `browser_wait_for` | `text?`, `text_gone?`, `time?`, `timeout?` | |
| `browser_tabs` | `action` (`list\|new\|select\|close`), `id?`, `url?` | |
| `browser_extract_markdown` | `max_chars?` | |
| `browser_links` | `contains?`, `max?` | |
| `browser_screenshot` | `ref?`, `full_page?`, `type?`, `filename?` | Returns MCP image content |
| `browser_engine` | `engine?` | Shows engines and the router's last decision, or moves the tab to another engine |
| `browser_handoff` | `reason` | Hands the visible browser to the human |
| `browser_close` | | Closes everything |
| `browser_pdf` (cap `pdf`) | `filename?`, `landscape?` | Writes to the output directory |
| `browser_evaluate` (cap `evaluate`) | `function`, `ref?`, `element?` | Output is redacted and wrapped as page content |
| `browser_file_upload` (cap `upload`) | `ref`, `paths[]`, `confirm_token?` | Paths must be inside `--upload-root`; always confirmed |

After an action the result contains a diff snapshot: `+` added, `-` removed, `~` changed lines. If the action navigated, it contains a fresh snapshot in the default mode. The model rarely needs a separate `browser_snapshot` call. The engine line (`Engine: switched "lite" -> "chromium" (click requires capability "js" which lite lacks)`) appears only when the serving engine changes.

## Untrusted content

Page-derived text in a tool result sits inside an envelope: snapshots, Markdown, links, tab titles, evaluate output, confirmation summaries, and any error message that can quote the page. The envelope tags carry a random id that is new for every result: `<untrusted_page_content id="3f9c0a1b2d4e">` … `</untrusted_page_content id="3f9c0a1b2d4e">`. A notice line before the block names the id, and only a closing tag with the same id ends it; page text cannot know the id. Any occurrence of the tag name in page text is also replaced with `[removed: envelope tag name]`, after compatibility normalisation (full-width and similar forms become plain letters) and with zero-width, bidi and combining characters removed, ignoring case and any separator between the words. A fixed reminder line follows the block. The `# Page:` header above the block shows only the page's origin; the full URL (attacker-chosen path, query and fragment) is inside the envelope.

Errors written by the server itself are plain lines; any other error goes inside an envelope after a fixed `Error (…)` line. Confirmation prompts show a fixed "Why asked" text per category; element labels from the page appear only quoted on the Target line, marked "(from page)". Tool descriptions and server instructions are static and never include page text. Secrets (vault secret values, password, OTP and card fields, card numbers and codes in text) are redacted before results leave the server.

Limits: the envelope is a labelling convention, not a guarantee. A model can still be persuaded by text inside it; the safety layer (taint, Rule of Two, gates, confirmations) is what limits the damage. Look-alike letters from other scripts (a Cyrillic "р" in the tag name) are not rewritten; the random id is what makes a forged closing tag fail there. The origin in the header is still chosen by the site (its hostname).

## Human confirmation

The MCP gate asks for a human before these actions:

| Category | Trigger |
|---|---|
| `secret-input` | `fill` / `type` into a password, OTP or card field |
| `login-submit` | Submitting a form that contains a filled secret field, unless secret entry on that origin was already approved in this tab |
| `payment` | Click on "Pay", "Buy", "Checkout", "Place order", "Subscribe", … |
| `irreversible` | "Delete", "Close account", "Transfer", "Withdraw", … |
| `send-message` | A button such as "Send", "Post", "Publish", "Reply", "Comment" |
| `file-upload` | Every `browser_file_upload` |
| `cross-origin-form` | A submit whose form action points to a different origin than the page |

To find the form's destination, method and fields, the server probes the element in the page before a click or Enter. Interactive tools therefore move the tab to a JavaScript engine first.

**With elicitation** (the client declares `elicitation.form`), the server asks the user directly. The prompt shows a summary the server builds itself: the action category, why it is asked, the tool and tab, the page origin, the target's role and quoted label, the destination origin and method (flagged when it differs from the page), and the form data. Secret values appear only as `•••••• (N chars, hidden)`. The action runs only on an explicit "approve". If the user declines or does not answer, the tool returns an error saying the action was not performed.

**Without elicitation** (or with `--confirm token`), the tool does not run the action. It returns `CONFIRMATION REQUIRED` with the same summary (inside the untrusted envelope, because labels come from the page), plus `structuredContent: { status: "confirmation_required", confirm_token, expires_at, categories }`. The model must ask the user. Only if the user approves does it repeat the same call with `confirm_token`. The token:

- comes only from this server. It is 144 random bits; only a hash is stored. Page content cannot create or guess one, and a made-up token is never accepted.
- is single use: it is deleted on first successful use.
- expires after 5 minutes.
- is bound to the exact action: a hash of the tool name, every argument (including the typed value), the tab, the page origin and path, and the gated action (kind, ref, target role and name, category, form destination, file hashes). If anything changes, for example a different value or a ref that now points at "Pay ₹10,000", the token is rejected and a new confirmation is required.

If one call needs several approvals (for example a form with two secret fields), each new token covers everything approved so far in that call, so one retry completes the call.

### How this fits the library's safety layer

The server's Policy uses the MCP gate above first and the library's default `sensitiveActionGate()` as a fallback (consent buttons, downloads, clipboard writes, payment-provider frames), so every action gets exactly one gate verdict. The Policy then adds its own rules (task scope, taint / exfiltration, Rule of Two) and calls the server's confirm handler once with a `ConfirmationSummary`: the broker turns that into one elicitation or one token, and the summary shows the destination, the data that would be sent (secrets masked) and every rule that asked (`Safety rules: ...`). Extra categories: `sensitive`, `write-scope`, `exfiltration`, `rule-of-two`. Because the Rule of Two and taint can apply to navigations, `browser_navigate`, `browser_back` / `forward` / `reload`, `browser_tabs` (new) and `browser_evaluate` accept `confirm_token` too. Requests that an action causes (for example a cross-origin POST) are confirmed at the network layer through the same broker and token. After the human approved typing a password on an origin, submitting that login form back to the same origin is not asked again, unless something other than that secret entry made the session sensitive.

## Hand-off

With `--live`, `browser_handoff` pauses the agent and hands the page to the human in the live view (screencast plus forwarded clicks and keys; works headless); the tool returns when they press Done. Otherwise `browser_handoff` needs `--headed`. The server moves the tab to a real browser window. If the client supports elicitation, it asks the user to do the step and tick "Done", then returns a snapshot. Without elicitation it tells the model to ask the user in chat. When the server runs headless, the tool explains how to restart with `--headed` (and `--profile` to keep the login).

## HTTP transport

```sh
export UND_MCP_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")
und mcp --http --port 8931
```

- Binds to `127.0.0.1` by default. Any other `--host` prints a warning.
- Every request needs `Authorization: Bearer <token>`. A missing or wrong token gets `401` with `WWW-Authenticate: Bearer`. The token must be at least 16 characters; without `--token` / `UND_MCP_TOKEN` one is generated and printed on stderr.
- On a loopback bind, requests with a non-loopback `Host` header get `403` (DNS rebinding). Requests with a browser `Origin` that isn't the server's own loopback origin or listed in `--allowed-http-origin` also get `403`.
- Each MCP session has its own server and browser. At most 8 sessions run at once, idle sessions close after 30 minutes, and request bodies are limited to 4 MiB.

## Caveats

- Back and forward use the browser's own history only while the tab stays on one browser engine. In auto mode a navigation to a page lite can serve moves the tab back to lite (a new session), so they then replay the URL from the tab's own list (a fresh load; POST results are not resubmitted). Use `--engine chromium` when you need real history throughout.
- Tabs of one MCP session share one browser context per engine (cookies, localStorage, cache), like tabs of one window. Engines do not share with each other: lite tabs share one cookie jar, chromium tabs one context; a new tab starts with the current tab's state, and an engine switch carries cookies and localStorage over (cookies already in the shared context win). Popups opened by pages are policy-checked but not driven.
- Requests refused at the proxy (connection level) carry no page, so with several tabs they are reported to the action of whichever tab is acting.
- Hover and upload use Playwright on the acting engine (real pointer input, `setInputFiles`), main document and iframes alike. In auto mode they, like every action, never run on the Obscura / Lightpanda read tier: the tab moves to chromium first and the engine change is reported.
- The confirmation probe runs in the page's main world. A hostile page can lie about its own form (for example hide a cross-origin action). Name-based checks (pay, delete, send) and secret-field checks come from the snapshot and still apply. Like the rest of the gate, this is a heuristic and not a guarantee; see [SECURITY.md](../SECURITY.md).
- In token mode the model sees the token. The server cannot prove the user approved; it guarantees that only an action the server itself described can run, and only once. Use a client with elicitation support for a hard human-in-the-loop.
- `browser_evaluate` can do anything the page can, including submitting forms, without the semantic checks. Keep it off unless needed.
- `browser_file_upload` accepts only regular files inside the upload roots; the path is checked lexically before any file-system access and again after symlinks are resolved, and every failure returns the same message, so the tool cannot be used to probe which files exist.
- With `--sensitive` (Rule of Two), opening a new tab at, or typing into, any origin that is not in `--sensitive <origins>` asks for confirmation once untrusted content has been read. List the sites the agent works on.
