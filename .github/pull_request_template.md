## What and why

<!-- One or two sentences. Link the issue if there is one. -->

## How it was tested

<!-- Commands you ran and what they showed. -->

- [ ] `npm run lint && npm run typecheck && npm run build && npm test`
- [ ] New or changed behaviour has a test (offline: local `node:http` fixtures only)
- [ ] Bench / red-team re-run if snapshots, routing or the safety layer changed (`node bench/run.mjs`, `node bench/redteam/check.mjs`)

## Checklist

- [ ] No stealth, fingerprint spoofing, CAPTCHA solving or User-Agent impersonation
- [ ] Anything that widens what an agent can reach (schemes, private networks, origins, actions) is opt-in and tested
- [ ] Public contracts (`src/engines/types.ts`, `src/snapshot/types.ts`, `src/policy/gate.ts`, `UndPage`) only gained optional members
- [ ] Docs updated, and any numbers in them come from a command someone can re-run
- [ ] `CHANGELOG.md` updated under "Unreleased" for user-visible changes
