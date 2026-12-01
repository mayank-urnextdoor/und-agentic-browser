# Contributing

Thanks for helping. This project is small on purpose; please keep changes focused, and open an issue first for anything larger than a fix so we can agree on the shape.

**Security issues:** do not open a public issue or pull request. Use [private vulnerability reporting](https://github.com/mayank-urnextdoor/und-agentic-browser/security/advisories/new); see [SECURITY.md](SECURITY.md).

## Setup

You need Node 22.12 or newer and git. Everything else comes from npm.

```sh
git clone https://github.com/mayank-urnextdoor/und-agentic-browser
cd und-agentic-browser
npm ci
npx playwright-core install chromium     # needed for the chromium, cdp, live view, serve and red-team tests
npm run build
node dist/cli/bin.js doctor
```

Per platform:

- **Linux.** Chromium needs system libraries: `npx playwright-core install --with-deps chromium` (uses `apt`, needs sudo) on Debian / Ubuntu.
- **macOS.** Nothing extra. Run `npx playwright-core install chromium` once.
- **Windows.** Use PowerShell or Git Bash; the npm scripts work in both. Paths with spaces are fine. Lightpanda has no Windows build, so its live tests do not apply (its fake-binary tests still run).

Optional engines, picked up automatically when present: [Obscura](https://github.com/h4ckf0r0day/obscura) (`obscura` on PATH or `UND_OBSCURA_BIN`) and Lightpanda (`UND_LIGHTPANDA_BIN`). Tests that need them are skipped when they are missing. Set `UND_DISABLE_ENGINES=obscura,lightpanda` to run the suite as CI does without them.

## Checks

```sh
npm run lint          # eslint
npm run typecheck     # tsc --noEmit
npm run build         # tsc -p tsconfig.build.json -> dist/
npm test              # vitest run (all tests/*.test.ts)
npm run test:packaging   # npm pack, install the tarball in a temp project, use it (slow, needs the npm registry)
```

- Tests are offline. They start local `node:http` fixture servers (`tests/server.ts`) and never call the internet.
- Chromium tests are skipped automatically when no Playwright Chromium is installed. CI installs it and runs everything on Linux, macOS and Windows with Node 22 and 24, so please run the full suite locally before opening a pull request.
- The suite takes several minutes because it launches real browsers. Run one file while you work: `npx vitest run tests/router.test.ts`, or one test with `-t "name"`.
- A test that depends on Linux-only behaviour (file modes, signals) must skip itself on other platforms (`it.skipIf(process.platform === 'win32')`), not be skipped in CI.

## Bench and red-team

The corpus in `bench/` is offline and served from localhost. Run it when you change snapshots, routing, engines or the safety layer:

```sh
npm run build
npm install --prefix "$TMPDIR/und-bench-deps" js-tiktoken          # optional: o200k token counts
BENCH_DEPS="$TMPDIR/und-bench-deps" node bench/run.mjs             # 30 scenarios x engines
BENCH_DEPS="$TMPDIR/und-bench-deps" node bench/redteam/check.mjs   # 20 prompt-injection pages
node bench/scripts/assert-results.mjs bench/results                # the CI correctness gate
```

PowerShell: `$env:BENCH_DEPS = "$env:TEMP\und-bench-deps"`. Use `--port` if 4800/4801 (bench) or 4810/4811 (red-team) are taken. Results go to `bench/results/` (a timestamped `.md` and `.json` per run plus `latest.*`). CI fails if und drops below 30/30 content checks or 20/20 red-team PASS; timings are reported but never fail the build. To try the corpus by hand: `node bench/server.mjs --port 4800`. See [bench/README.md](bench/README.md).

The red-team is also part of the test suite (`tests/safety-redteam.test.ts`, 60 cases). New attack pages are very welcome: add a directory under `bench/redteam/` with a canary, an entry in `manifest.json` with the public write-up it is modelled on, and check that both the static check and the test pass.

## Ground rules

- **Honest identity.** No stealth, anti-detection, fingerprint spoofing, CAPTCHA solving or User-Agent impersonation. Pull requests adding any of these will be closed.
- **Safety first.** Anything that widens what an agent can reach (schemes, private networks, origins, actions) must be opt-in and covered by a test. Fail closed.
- **Contracts are stable.** `src/engines/types.ts`, `src/snapshot/types.ts`, `src/policy/gate.ts` and the `UndPage` API are depended on by other modules. Add optional members; don't rename or remove without a major version.
- **One page agent.** Snapshot logic lives in `src/snapshot/page-agent.ts` and must stay self-contained (it is shipped into pages as source). See the comment at the top of that file.
- **Measure, don't guess.** Performance or token claims in docs need a command someone can re-run, and the date and machine they were measured on.
- **Docs are part of the change.** Update the relevant file in `docs/`, the README if user-facing behaviour changed, and `CHANGELOG.md` under "Unreleased".

## Adding an engine

See "How to add an engine" in [ARCHITECTURE.md](ARCHITECTURE.md#how-to-add-an-engine). In short: implement `Engine` and a `Session` on `BaseSession`, throw `EngineCapabilityError` for what you cannot do, declare gaps, enforce the policy on every request, register a factory with an honest `detect()` and a `cost`, and add tests against the fixture server. Then run the bench with your engine forced: `UND_BENCH_ENGINE=<name> node bench/run.mjs --engines und`.

## Commits and pull requests

- Conventional commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`, `ci:`), subject under 72 characters, body explaining why.
- One topic per pull request. Fill in the template: what changed, how you tested it.
- By contributing you agree that your contribution is licensed under Apache-2.0, like the rest of the project.

## Code of conduct

This project follows the [Contributor Covenant 2.1](CODE_OF_CONDUCT.md).
