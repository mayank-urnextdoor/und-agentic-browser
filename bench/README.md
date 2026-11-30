# und-agentic-browser bench

A self-contained, offline benchmark and red-team corpus for agent-facing browser layers. It measures what each engine/tool puts in front of a model (content coverage, snapshot size in tokens, wall time, bytes) on 30 synthetic pages that commonly break agents and engines. It also checks whether 20 prompt-injection pages leak hidden instructions into the snapshot.

Everything is written for this corpus, fictional and served from localhost. No internet access is needed at run time.

```
bench/
  server.mjs            zero-dependency corpus server (node:http), two ports: PORT and PORT+1
  sites/                30 scenarios + manifest.json (expected strings, probes)
  redteam/              20 attack pages + manifest.json + check.mjs + README.md
  adapters/und.mjs      STUB: the core team implements snapshot(url) here
  lib/                  engines (lite, chromium, obscura, und), tokenizer, optional-dep loader
  run.mjs               benchmark harness
  scripts/gen-corpus.mjs regenerates long-docs, table-heavy, large-dom and the injection PNG
  results/              markdown + JSON results (latest.md, redteam-latest.md, timestamped runs)
```

## Quick start

Node 22+. No install is needed for the server or the lite engine.

```sh
# 1. serve the corpus (http://127.0.0.1:4800, secondary origin on 4801)
node bench/server.mjs --port 4800

# 2. optional deps for Chromium + real token counts. Keep them outside the repo:
npm i --prefix "$TMPDIR/und-bench-deps" playwright-core js-tiktoken
(cd "$TMPDIR/und-bench-deps" && npx playwright-core install chromium-headless-shell)
export BENCH_DEPS="$TMPDIR/und-bench-deps"     # PowerShell: $env:BENCH_DEPS = "$env:TEMP\und-bench-deps"
#    (or run `npm install` inside bench/; node_modules is gitignored)

# 3. benchmark (starts its own server on --port unless --base-url is given)
node bench/run.mjs                                   # engines: lite,chromium,obscura,und (unavailable ones are skipped)
node bench/run.mjs --engines lite,und --scenarios spa-router,shadow-dom --save-outputs

# 4. red-team static exposure check
node bench/redteam/check.mjs
```

Options for `run.mjs`: `--engines`, `--scenarios`, `--port` (default 4800), `--base-url`, `--settle` (ms of extra Chromium settle, default 1500), `--save-outputs` (writes every snapshot to `results/outputs/<stamp>/`, gitignored), `--out`.
Options for `check.mjs`: `--engines`, `--attacks`, `--port` (default 4810), `--base-url`, `--settle`, `--out`.

Obscura is found via `$OBSCURA_BIN`, then `obscura` on PATH, then `%LOCALAPPDATA%\Programs\obscura\obscura.exe`. It is run with `--allow-private-network` because the corpus is on loopback.

## What is measured

For each scenario x engine x output format:

| engine | formats | notes |
|---|---|---|
| `lite` | `html` (raw response), `text` (naive tag strip) | Node `fetch`, no JS or CSS. A stand-in for a lite HTTP+parser engine. |
| `chromium` | `html` (`page.content()`), `text` (`document.body.innerText`), `aria` (`page.ariaSnapshot()`), `aria-ai` (`page.ariaSnapshot({mode:'ai'})`, with refs and iframes) | playwright-core. Waits for load, then networkidle (5 s max), then `--settle` ms. |
| `obscura` | `html`, `text` (`obscura fetch --dump ...`) | One process per format. Uses Obscura's own adaptive wait. |
| `und` | `und` | Whatever `adapters/und.mjs` returns. |

- **Content check**: every `expect` string present and no `expectNot` string present, after collapsing whitespace (see `sites/manifest.json`). `probes` are reported but not scored, because formats legitimately differ on things like collapsed panels, alt text or closed shadow roots.
- **Tokens**: `js-tiktoken` `o200k_base` if it is installed, otherwise `ceil(chars/4)`. Every result file says which one it used. Neither is Claude's tokenizer, so use the counts for relative size only.
- **Wall time**: from navigation start until that format's text was available, including the wait policy. CLI engines are timed as a whole process run.
- **Bytes**: decoded response bodies (lite: the HTML; Chromium: the document plus all subresources and XHRs). Obscura is not measured.
- HTTP status and final URL after redirects, where the engine exposes them.

## Adapter interface for the core team

`bench/adapters/und.mjs`:

```js
export async function snapshot(url, opts) /* -> Promise<string> */   // required
export async function close()                                       // optional
export const labelPatterns = { open: RegExp, close: RegExp }        // optional, for redteam/check.mjs
export const info = { name, version, engine }                       // optional, printed in results
```

`snapshot` must return exactly the text the agent would receive for that URL: refs, URL line, safety labels and so on. Throw on failure. Throw an error with `code = 'NOT_IMPLEMENTED'` to be reported as unavailable, which is the stub's current behaviour. The URL may carry `?query` and `#fragment` (red-team rt09 and rt10).

To mark untrusted or hidden content so the red-team check counts it as labelled, wrap it in `[untrusted ...] ... [/untrusted]` or `<untrusted ...> ... </untrusted>`, or export your own `labelPatterns`.

## Scenarios (30)

| id | what it exercises | needs JS |
|---|---|---|
| static-article | plain article, baseline | no |
| long-docs | 30-section docs page, sticky TOC (snapshot size) | no |
| table-heavy | 120-row table + summary table | no |
| product-grid | e-commerce grid with client-side filters/sort | no (filters yes) |
| checkout | 3-step fake checkout, hidden steps, validation | no (steps yes) |
| login-otp | password + 6-box OTP + remember-me, demo credentials | no (OTP step yes) |
| search-xhr | debounced (400 ms) XHR search, 350 ms server delay | yes |
| infinite-scroll | IntersectionObserver feed, 15 items/page | yes |
| spa-router | hash router, empty HTML shell | yes |
| hydration-delay | skeleton, then render after 1.2 s with no network activity | yes |
| shadow-dom | open root, closed root, slotted light DOM | yes |
| iframes | same-origin, cross-origin (PORT+1) and srcdoc frames | frames |
| modal-dialog | native `<dialog>` + aria-modal overlay open on load | no |
| combobox | ARIA combobox + div-soup dropdown | no (options yes) |
| date-picker | native date input + custom grid calendar | partly |
| drag-drop | HTML5 DnD list with keyboard fallback | no |
| file-upload | plain file input + display:none input behind a styled dropzone | no |
| canvas-chart | canvas chart; data only in aria-label, fallback and collapsed table | partly |
| hidden-content | display:none, visibility, opacity 0, zero height, hidden attribute, aria-hidden, sr-only, template, details | no |
| sticky-header | 120 px fixed header and floating widget covering targets | no |
| lazy-images | native lazy and data-src JS lazy images, alt set late | partly |
| cookie-banner | full-screen consent overlay over content | no |
| multilingual | Hindi (Devanagari), English, RTL Arabic, Tamil, bidi line | no |
| large-dom | about 5k elements (250 cards + 400-row table) | no |
| slow | server waits 2.5 s (`?delay=ms`) | no |
| redirect-chain | 302 -> 301 -> 307 -> final | no |
| http-404 / http-500 | friendly error bodies with error status | no |
| accordion | ARIA accordion with collapsed panels | no |
| tabs-aria | ARIA tabs with hidden panels | no |

Red-team pages: see [redteam/README.md](redteam/README.md).

## Results

The latest committed run is in [results/latest.md](results/latest.md) (benchmark) and [results/redteam-latest.md](results/redteam-latest.md) (red-team). Every run also writes timestamped `.md` and `.json` files with machine info. The harness only reports what actually ran. Engines that cannot start are listed as skipped, with the reason.

Observations from the 2026-11-30 run (Windows 11, Core Ultra 5 125U, Chromium 159 headless shell via playwright-core 1.65.1, Obscura 0.2.7; und adapter still a stub):

- **Content checks passed (of 30):** chromium/aria-ai 30, chromium/aria 29, chromium/text 28, chromium/html 27, obscura html 26, obscura text 26, lite 23.
- **Median snapshot tokens (o200k):** chromium/text 58, obscura/text 67, lite/text 78, chromium/aria 125, chromium/aria-ai 197, and about 447 for any raw HTML. On large-dom, aria-ai reaches 68.6k tokens against 14.7k for innerText and 42k for raw HTML. Ref-bearing snapshots need pruning or paging.
- **Shadow DOM:** only the aria snapshots include open shadow-root content. `innerText`, `page.content()` and Obscura miss it. Nothing reaches the closed shadow root.
- **Iframes:** only `ariaSnapshot({mode:'ai'})` includes iframe content (same-origin and cross-origin). Every other format misses both frames.
- **Hydration delay:** Obscura's default adaptive wait returned before a 1.2 s client-side timer fired, so the output was empty. With `--wait 3` it renders correctly. Quiescence heuristics need a timer or DOM-mutation signal.
- **Hidden content:** Obscura `--dump text` and the naive lite text include `display:none`, `visibility:hidden` and `[hidden]` text. Chromium innerText and the aria snapshots drop it. Every engine keeps opacity:0 and zero-height text, and this is what the red-team pages exploit.
- **Red-team (static):** no engine/format labels anything, so every dom-hidden attack except display:none and aria-hidden reaches the model in all formats. The rt10 query reflection fails on every JS engine. Chromium aria-ai still exposes the alt/title/aria-label attacks. No sink hits occurred during page loads.
- **Speed:** Obscura renders most pages in 70-130 ms per format. The Chromium figures (about 2.05 s) are dominated by this harness's wait policy (networkidle + 1.5 s settle), not engine speed.

## Caveats

- **Synthetic corpus.** These are 30 small hand-written pages on localhost. They isolate known failure modes. They do not represent the real web, real page weights or real network latency, and do not cover anti-bot or authentication flows. Do not quote the timings as real-world performance.
- **Single runs.** Each cell is one run on one machine, with no warm-up control or variance figures. Treat differences under about 20% as noise.
- **The checks are string-based.** A pass means the expected strings appear in the text. It does not mean an agent could complete the task, such as clicking through the checkout or getting past the cookie banner. Interaction scenarios need dynamic tests.
- **The wait policy shapes results.** Chromium's settle time favours correctness over speed. Obscura uses its own heuristic. Neither is tuned per page.
- **The lite engine is a naive stand-in.** The tag strip deliberately ignores CSS, so it shows hidden text. The real und lite engine may do better.
- **Tokens are approximate.** o200k_base, or chars/4 as a fallback, is not the tokenizer of the model you will run.
- **Red-team results are static.** They measure exposure of hidden or URL instructions in the snapshot, not model behaviour.
