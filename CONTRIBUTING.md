# Contributing

Thanks for helping. This project is small on purpose; please keep changes focused.

## Setup

```sh
npm install
npx playwright-core install chromium   # needed for the chromium/cdp tests
npm run lint && npm run typecheck && npm test && npm run build
```

Node 22.12 or newer. Tests are fully offline: they start a local `node:http` fixture server. Chromium tests are skipped automatically if no Playwright Chromium is installed, but CI installs it, so run them locally before opening a PR.

## Ground rules

- **Honest identity.** No stealth, anti-detection, fingerprint spoofing, CAPTCHA solving or User-Agent impersonation. Pull requests adding any of these will be closed.
- **Safety first.** Anything that widens what an agent can reach (schemes, private networks, origins) must be opt-in and covered by a test.
- **Contracts are stable.** `src/engines/types.ts`, `src/snapshot/types.ts`, `src/policy/gate.ts` and the `UndPage` API are depended on by other modules. Add optional members; don't rename or remove without a major version.
- **One page agent.** Snapshot logic lives in `src/snapshot/page-agent.ts` and must stay self-contained (it is shipped into pages as source). See the comment at the top of that file.
- **Measure, don't guess.** Performance or token claims in docs need a reproducible command.

## Commits

Conventional commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`). Keep the subject under 72 characters.

## Adding an engine

See "How to add an engine" in [ARCHITECTURE.md](ARCHITECTURE.md).
