# Record and replay

Record what an agent (or a person in the live view) did on a site as a portable JSON **flow**, then replay it deterministically without an LLM, with self-healing locators. Flows can be exported to Playwright Test.

```sh
und record https://app.example/login --out login.flow.json     # you drive the page in the live view
und replay login.flow.json --var password=... --var otp=...     # no LLM, self-healing
und record export --to playwright login.flow.json > login.spec.ts
```

## Recording an agent session

```ts
import { createBrowser, Recorder, replayFlow } from 'und-agentic-browser';

const page = await browser.newPage();
const rec = new Recorder(page, { name: 'login' });
// ... the agent works: goto, snapshot, fill, click ...
rec.assertText('Welcome back');            // optional explicit assertion
fs.writeFileSync('login.flow.json', JSON.stringify(rec.flow(), null, 2));
```

The recorder listens to the page's action events and records every **successful** `goto`, `click`, `fill`, `type`, `select`, `press` and `scroll`. Denied, rejected and failed actions are not recorded. Use a JS engine (`chromium` / `cdp`) while recording: on `lite` there is no DOM to inspect, so only role / name / path locators are captured.

Recording with a person: `und record <url>` opens a live view and hands the page over; your clicks, typing and keys become steps (`actor: "human"`). During an agent session, a `page.handoff()` is recorded as one `handoff` step with the human's actions attached for reference; replay pauses there for a person (see below) instead of re-clicking a CAPTCHA.

## The flow format

```json
{
  "version": 1,
  "name": "login-otp",
  "engine": "chromium",
  "vars": {
    "email_address": { "default": "demo@example.test" },
    "password": { "secret": true }
  },
  "steps": [
    { "type": "goto", "url": "http://127.0.0.1:4800/login-otp/", "actor": "agent" },
    { "type": "fill", "value": "{{email_address}}", "target": {
        "description": "textbox \"Email address\"", "role": "textbox", "name": "Email address",
        "locators": [
          { "kind": "css", "selector": "#email", "source": "id" },
          { "kind": "css", "selector": "input[name=\"email\"]", "source": "attr" },
          { "kind": "role", "role": "textbox", "name": "Email address" }
        ] } },
    { "type": "fill", "value": "{{password}}", "target": { "...": "..." } },
    { "type": "click", "target": { "description": "button \"Sign in\"", "...": "..." } },
    { "type": "assert", "text": "Enter the 6-digit code" }
  ]
}
```

Step types: `goto`, `click`, `fill`, `type`, `select`, `press`, `scroll`, `wait` (`ms` or `text`), `assert` (visible text, optionally inside a `frame`), `assertUrl`, `handoff`. Files are validated with a zod schema (`parseFlow`), so a hand-edited flow fails early with the path of the bad field.

### Locators

Each element target has an ordered list. The first is the **primary** locator; the rest are fallbacks:

1. `css` from a test id (`data-testid`, `data-test`, `data-qa`)
2. `css` from the `id` (skipped when it looks generated, such as `:r3:` or `ember123`)
3. `css` from classes (`button.btn.btn-primary`)
4. `css` from the `name` attribute (`input[name="email"]`)
5. `role` + accessible name, with `nth` when several elements share them
6. `text` (buttons, links, tabs)
7. `path`: the structural path from the snapshot agent

CSS candidates are only recorded if they matched exactly that element at record time. Elements inside shadow roots or iframes get no CSS locators (CSS does not cross those boundaries); they rely on role/name, and iframe targets carry `frame: { title }`.

### Variables and secrets

Typed values are stored as `{{variables}}`. Names come from the field label (`Email address` -> `email_address`).

- Non-secret fields typed by the agent get a `default` (the recorded value).
- **Secret fields** (password, OTP, card number, PIN, CVV; the same heuristic the snapshot uses) get `"secret": true` and no value. The value never reaches the recorder: `UndPage` only emits values for known non-secret targets.
- **Anything a person typed** in the live view becomes a variable with no value, secret or not.

At replay, values come from `--var name=value`, then `UND_VAR_<NAME>` environment variables, then defaults. A missing value stops the replay before it starts, listing every missing name. Reports never print values.

### Assertions

When the agent takes a snapshot after acting, the recorder compares it with the previous one and records the most telling new text (status and alert regions first, then headings, then other text) as an `assert` step. Replay waits up to the step timeout for that text, so assertions double as waits for slow pages. Add your own with `rec.assertText()` or by editing the file.

## Replay and self-healing

```sh
und replay flow.json --var password=correct-horse-demo [--engine chromium] [--timeout 10] [--no-heal] [--json]
```

```ts
const report = await replayFlow(flow, { vars: { password }, browserOptions: { policy: { ... } } });
```

For every element step the replayer takes a fresh snapshot and:

1. tries each recorded locator in order (CSS is resolved in the page and mapped back to the snapshot ref, so the gate still sees the element's role and name);
2. if none matches, after giving the page up to 2 s to render, tries a **fuzzy role/name match**: same role (or the same family: button/link/tab, textbox/searchbox/combobox) and a similar name (edit distance or word overlap, threshold 0.6);
3. otherwise retries until the step timeout and fails with the list of locators it tried.

A step that needed anything but its primary locator is reported as `healed`, with how (`fallback` or `fuzzy`), the score for fuzzy matches and the primary locator that failed:

```
replay "settings": passed in 2210 ms (4 steps, 2 healed, 0 failed)
    1. ok     goto http://127.0.0.1:61022/settings
    2. healed fill textbox "Work email" with {{work_email}}  [role textbox "Work email"]
        healed by fallback; primary locator failed: css #email-field
    3. healed click button "Save changes"  [fuzzy button "Save all changes"]
        healed by fuzzy (score 0.75); primary locator failed: css #save-btn
    4. ok     assert text "Saved ops@example.test"
```

Update the flow when healing becomes routine; healing is a safety net, not a substitute for stable locators.

Replay goes through the normal page API: the policy (SSRF, origins), gates, confirmations and audit apply exactly as for an agent. Exit code is `0` when every step passed or healed and `1` otherwise; steps after a failure are reported as `skipped`.

`handoff` steps: `--on-handoff fail` (default) stops with a message; `skip` continues; `human` (the default with `--live`) opens the live view and waits for a person to press Done.

## Export to Playwright

```sh
und record export --to playwright flow.json > flow.spec.ts
UND_VAR_PASSWORD=... npx playwright test flow.spec.ts
```

The spec uses `getByRole(role, { name, exact: true })` when a role locator exists (falling back to the primary CSS locator or text), `frameLocator('iframe[title="..."]')` for frame targets, `toContainText` for assertions, and reads variables from `UND_VAR_<NAME>` with the recorded defaults. Secret variables have no default and fail fast. Hand-off steps become `test.skip(process.env.UND_HANDOFF_DONE !== '1', ...)`. The exported spec for the `login-otp` bench scenario is run with `@playwright/test` in the test suite (`tests/record-export.test.ts`).

## Tested scenarios

`tests/record.test.ts` records and replays the bench scenarios `login-otp`, `checkout`, `combobox`, `tabs-aria`, `iframes` (same-origin frame) and `shadow-dom` (open shadow root). `tests/record-heal.test.ts` renames ids, classes and `name` attributes, rewords a button, and removes it.

## Limitations

- Human clicks inside cross-origin iframes or on canvas are not described, so they are not recorded as element steps.
- Closed shadow roots cannot be targeted at all (the snapshot cannot see inside them either).
- Fuzzy healing can pick the wrong element when a page has several similar controls; check `healed` steps in the report, and use `--no-heal` in CI if you prefer hard failures.
- Recorded assertions are heuristic; dynamic text (times, counters) may need editing.
