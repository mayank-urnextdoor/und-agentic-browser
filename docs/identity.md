# Honest identity, Web Bot Auth and robots.txt

und-agentic-browser does no stealth: no fingerprint spoofing, no fake browser identity, no
anti-detection tricks. It tells sites what it is, lets operators prove who they are, and
follows the crawl rules sites publish.

## User-Agent

| Engine | User-Agent sent |
|---|---|
| `lite` (HTTP + parser), robots.txt fetches | `und-agentic-browser/<version> (+https://github.com/mayank-urnextdoor/und-agentic-browser)` |
| `chromium`, `cdp`, `und serve` | Chromium's own UA (says `HeadlessChrome` when headless) followed by the same token |

- `UND_AGENT_CONTACT` adds operator contact details inside the comment:
  `UND_AGENT_CONTACT="+https://mybot.example/about; ops@mybot.example"` gives
  `und-agentic-browser/0.1.0 (+https://github.com/...; +https://mybot.example/about; ops@mybot.example)`.
- A custom `userAgent` (library option, `Emulation.setUserAgentOverride` through `und serve`)
  is accepted, but the product token is appended if it is missing. Where we add the token we
  never present ourselves as a person's regular Chrome. If you need a different identity,
  you are outside what this project supports.

## Web Bot Auth (HTTP Message Signatures for automated traffic)

Specs followed:

- RFC 9421, HTTP Message Signatures: https://www.rfc-editor.org/rfc/rfc9421
- draft-ietf-webbotauth-httpsig-protocol-01 (29 Oct 2026), the IETF webbotauth WG profile
  for bots: https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/
  (it replaced draft-meunier-webbotauth-httpsig-protocol and the older
  draft-meunier-web-bot-auth-architecture / draft-meunier-http-message-signatures-directory).
- RFC 8037 / RFC 7638 for Ed25519 JWKs and the `keyid` thumbprint.
- Cloudflare's verifier: https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/

### Set up

```sh
und identity init --signature-agent https://bot.example    # Ed25519 key, stored owner-only
und identity directory --authority bot.example             # headers + JWKS to serve
```

Host the printed body at `https://bot.example/.well-known/http-message-signatures-directory`
with `Content-Type: application/http-message-signatures-directory+json`. With `--authority`
the command also prints `Content-Digest`, `Signature-Input` and `Signature`: the possession
proof from the draft's Appendix B (one signature per key over `("@authority";req "content-digest")`,
tag `http-message-signatures-directory`). Those signatures expire after 24 h, so regenerate
them daily (cron) or serve the JWKS without them (the proof is RECOMMENDED, not required).

The private key lives in `UND_IDENTITY_DIR` or the per-user config dir
(`%APPDATA%\und\identity`, `~/Library/Application Support/und/identity`,
`$XDG_CONFIG_HOME/und/identity`) as `private-key.jwk`: mode 0600 in a 0700 directory on POSIX,
inheritance removed and owner-only ACL (`icacls`) on Windows. `und identity directory` and
`show` only ever print public members (`kty`, `crv`, `x`, `kid`, `use`, `alg`).

### Sign

```sh
und fetch https://example.com --sign          # or UND_WEB_BOT_AUTH=1 (or =<identity dir>)
UND_WEB_BOT_AUTH_HOSTS=*.partner.example und scrape ... # only sign for these hosts
und identity sign https://example.com/x       # print headers, e.g. for curl
```

Library:

```ts
import { Policy, createBrowser } from 'und-agentic-browser';
import { attachSigner, signerFromIdentity } from 'und-agentic-browser/identity';
const policy = new Policy();
attachSigner(policy, signerFromIdentity(undefined, { hosts: ['*.example.com'] }));
const browser = await createBrowser({ policy });
```

Each signed request carries:

```text
Signature-Agent: sig1="https://bot.example/.well-known/http-message-signatures-directory"
Signature-Input: sig1=("@authority" "signature-agent";key="sig1");created=1764547200;expires=1764547500;keyid="<JWK thumbprint>";alg="ed25519";nonce="<random>";tag="web-bot-auth"
Signature: sig1=:<base64>:
```

- Validity is 300 s by default (the draft recommends at most 24 h); a 32-byte random nonce is included.
- `--format string` (`und identity set --format string`) sends the legacy bare-string form
  `Signature-Agent: "https://bot.example"` covered as `"signature-agent"`. Cloudflare's verifier
  implements that form today (directory draft -03) and rejects the dictionary form; the IETF
  WG draft requires the dictionary form and lets verifiers accept the legacy one. Pick the
  form your verifiers accept.
- Where signing happens: `lite` signs every hop (redirects included) and robots.txt fetches;
  `chromium` injects headers through request interception for navigations and sub-resources
  to the allowed hosts; `und serve` signs plain-HTTP requests in its policy proxy.

Known gaps:

- Chromium: Playwright does not route the follow-up request after a fulfilled redirect, so the
  redirect target of a navigation is policy-checked but not signed.
- `und serve`: HTTPS traffic is tunnelled end to end (CONNECT), so it cannot be signed by the
  proxy. Clients that need signed HTTPS through `und serve` must add the headers themselves
  (e.g. `und identity sign` output via `Fetch.continueRequest`).

## robots.txt (RFC 9309)

Spec: https://www.rfc-editor.org/rfc/rfc9309. `und scrape` checks robots.txt by default
(`--ignore-robots` only for sites you own or may crawl).

- Groups: consecutive `user-agent` lines start a group; groups naming the same agent merge.
  Our token `und-agentic-browser` is matched exactly and case-insensitively (only the
  product-token part of the line counts, so `UND-Agentic-Browser/2.0` matches and `und` does not);
  otherwise the `*` group applies; rules outside any group are ignored.
- `allow`/`disallow` with `*` and a trailing `$`; longest match in octets wins, `allow` wins ties;
  empty `disallow` matches nothing; `/robots.txt` is always allowed. Paths are compared after
  percent-encoding normalisation (`%7E` = `~`, `%2F` stays encoded).
- Fetch: 2xx parsed; up to 5 redirects; 4xx means no restrictions, except 429 which, like 5xx and
  network errors, means "unreachable" = disallow everything. Cached 24 h (10 min for unreachable).
- Politeness in `und scrape`: per-host minimum interval (`--rate-limit-ms`, default 1000) raised to
  `Crawl-delay` (not in RFC 9309 but widely used); per-host concurrency cap
  (`--per-host-concurrency`, default 1); 429/503 responses are retried up to `--max-retries`
  (default 2) after `Retry-After` (seconds or HTTP-date; exponential back-off when absent; a wait
  over 120 s gives up).

## AI preference signals: parsed, exposed, not enforced

Policy: we enforce what is a standard (RFC 9309 allow/disallow) and expose what is not yet.

| Signal | Status (Dec 2026) | What we do |
|---|---|---|
| `Content-Usage` in robots.txt, e.g. `Content-Usage: /ai-ok/ train-ai=y` | IETF AIPREF Internet-Drafts: draft-ietf-aipref-attach-05 (Aug 2026) and draft-ietf-aipref-vocab-08 (Sep 2026, "does not reflect WG consensus") | Parsed per group; longest matching path wins, ties combine most-restrictive. Exposed as `RobotsTxt.aiPreferences(url).contentUsage` and in `und scrape` records (`aiPreferences`). |
| `Content-Signal: search=yes, ai-input=no, ai-train=no` | Cloudflare convention (contentsignals.org), not an IETF document | Parsed and exposed as `contentSignal`. |

Neither changes whether a URL is fetched. Read them and decide what your use of the content
is allowed to be; if the AIPREF drafts become RFCs, enforcement can be added behind an option.
