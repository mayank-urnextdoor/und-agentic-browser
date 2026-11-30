/**
 * Self-healing replay: record against one version of a page, replay against versions with
 * renamed ids/classes (recorded fallback locators) and reworded labels (fuzzy role/name).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UndBrowser } from '../src/index.js';
import { allowAll, createBrowser } from '../src/index.js';
import type { Flow } from '../src/record/index.js';
import { formatReport, fuzzyMatch, Recorder, replayFlow, similarity } from '../src/record/index.js';
import { hasChromium } from './helpers.js';

const VERSIONS: Record<string, string> = {
  v1: `<label for="email-field">Work email</label><input id="email-field" class="inp-email" name="email">
       <button id="save-btn" class="btn btn-primary">Save changes</button>`,
  // Developer renamed ids, classes and the name attribute; labels unchanged.
  v2: `<label for="contact-email">Work email</label><input id="contact-email" class="field" name="contact">
       <button id="submit" class="button primary">Save changes</button>`,
  // Copy change on top: the button text no longer matches exactly.
  v3: `<label for="contact-email">Work email</label><input id="contact-email" class="field" name="contact">
       <button id="submit" class="button primary">Save all changes</button>`,
  // The button is gone entirely.
  v4: `<label for="contact-email">Work email</label><input id="contact-email" class="field" name="contact">
       <p>Nothing to press here.</p>`,
};

function page(version: string): string {
  return `<!doctype html><html><head><title>Settings ${version}</title></head><body><main><h1>Settings</h1>
  <form onsubmit="event.preventDefault()">${VERSIONS[version]}</form>
  <p id="out" role="status"></p>
  <script>
    const b = document.querySelector('button');
    if (b) b.addEventListener('click', () => { document.getElementById('out').textContent = 'Saved ' + document.querySelector('input').value; });
  </script></main></body></html>`;
}

describe('fuzzy matching', () => {
  it('scores similar names and same-family roles', () => {
    expect(similarity('Save changes', 'Save changes')).toBe(1);
    expect(similarity('Save changes', 'Save all changes')).toBeGreaterThan(0.7);
    const entries = [
      { ref: 'e1', role: 'link', name: 'Save all changes' },
      { ref: 'e2', role: 'button', name: 'Cancel' },
    ];
    expect(fuzzyMatch(entries, 'button', 'Save changes')?.entry.ref).toBe('e1');
    expect(fuzzyMatch(entries, 'button', 'Delete account')).toBeNull();
  });
});

describe.skipIf(!hasChromium)('self-healing replay', () => {
  let server: http.Server;
  let base = '';
  let version = 'v1';
  let browser: UndBrowser;
  let flow: Flow;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page(version));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await createBrowser({ engine: 'chromium', memory: false, policy: { allowPrivateNetwork: true, confirm: allowAll } }); // not a safety test: approve the default gate's confirmations

    const p = await browser.newPage();
    const rec = new Recorder(p, { name: 'settings' });
    await p.goto(`${base}/settings`);
    const s = await p.snapshot();
    const ref = (role: string, name: string) => Object.values(s.refs).find((r) => r.role === role && r.name === name)!.ref;
    await p.fill(ref('textbox', 'Work email'), 'ops@example.test');
    await p.click(ref('button', 'Save changes'));
    await p.snapshot();
    rec.stop();
    await p.close();
    flow = rec.flow();
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const run = (opts: { heal?: boolean } = {}) => replayFlow(flow, { browser, env: {}, stepTimeoutMs: 3000, ...opts });

  it('records id first, then class, name, role and text fallbacks', () => {
    const click = flow.steps.find((s) => s.type === 'click');
    expect(click?.type === 'click' && click.target.locators.map((l) => l.kind)).toEqual(['css', 'css', 'role', 'text']);
    expect(click?.type === 'click' && click.target.locators[0]).toEqual({ kind: 'css', selector: '#save-btn', source: 'id' });
    expect(flow.steps.at(-1)).toEqual({ type: 'assert', text: 'Saved ops@example.test' });
  });

  it('replays unchanged with no healing', async () => {
    version = 'v1';
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.healed).toBe(0);
  });

  it('heals renamed id/class through recorded fallbacks', async () => {
    version = 'v2';
    const r = await run();
    expect(r.ok, formatReport(r)).toBe(true);
    const healed = r.steps.filter((s) => s.status === 'healed');
    expect(healed.map((s) => s.type)).toEqual(['fill', 'click']);
    expect(healed[1]).toMatchObject({ healedBy: 'fallback', healedFrom: 'css #save-btn', locator: 'role button "Save changes"' });
    expect(formatReport(r)).toContain('healed by fallback');
  });

  it('heals a reworded button with fuzzy role/name matching', async () => {
    version = 'v3';
    const r = await run();
    expect(r.ok, formatReport(r)).toBe(true);
    const click = r.steps.find((s) => s.type === 'click')!;
    expect(click).toMatchObject({ status: 'healed', healedBy: 'fuzzy', locator: 'fuzzy button "Save all changes"' });
    expect(click.score).toBeGreaterThan(0.6);
  });

  it('fails clearly when healing is disabled or the element is gone', async () => {
    version = 'v2';
    const strict = await run({ heal: false });
    expect(strict.ok).toBe(false);
    expect(strict.steps.find((s) => s.status === 'failed')?.error).toMatch(/could not find textbox "Work email"/);
    expect(strict.steps.at(-1)?.status).toBe('skipped');

    version = 'v4';
    const gone = await run();
    expect(gone.ok).toBe(false);
    expect(gone.steps.find((s) => s.status === 'failed')).toMatchObject({ type: 'click' });
  });
});
