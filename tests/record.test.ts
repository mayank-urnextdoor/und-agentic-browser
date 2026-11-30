/**
 * Record -> replay round trips on the offline bench scenarios. A scripted "agent" drives
 * each scenario through the normal page API while a Recorder listens; the flow is then
 * replayed in a fresh browser without any agent and must pass with no healing needed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Snapshot, UndBrowser, UndPage } from '../src/index.js';
import { allowAll, createBrowser } from '../src/index.js';
import type { Flow } from '../src/record/index.js';
import { parseFlow, Recorder, replayFlow } from '../src/record/index.js';
import { hasChromium } from './helpers.js';

interface Corpus {
  origin: string;
  start(): Promise<unknown>;
  stop(): Promise<void>;
}

/** Start the bench corpus server (two ports: N and N+1) on a random free pair. */
async function startCorpus(): Promise<Corpus> {
  const mod = (await import(new URL('../bench/server.mjs', import.meta.url).href)) as { createCorpusServer(o: { port: number; quiet: boolean }): Corpus };
  for (let i = 0; i < 20; i++) {
    const port = 20_000 + 2 * Math.floor(Math.random() * 10_000);
    const s = mod.createCorpusServer({ port, quiet: true });
    try {
      await s.start();
      return s;
    } catch {
      await s.stop().catch(() => undefined);
    }
  }
  throw new Error('could not start the bench corpus server');
}

export function refOf(snap: Snapshot, role: string, name: string | RegExp): string {
  const hit = Object.values(snap.refs).find((r) => r.role === role && (typeof name === 'string' ? r.name === name : name.test(r.name ?? '')));
  if (!hit) throw new Error(`no ${role} ${String(name)} in snapshot:\n${snap.text}`);
  return hit.ref;
}

describe.skipIf(!hasChromium)('record and replay round trip (bench scenarios)', { timeout: 120_000 }, () => {
  let corpus: Corpus;
  let browser: UndBrowser;

  beforeAll(async () => {
    corpus = await startCorpus();
    browser = await createBrowser({ engine: 'chromium', memory: false, policy: { allowPrivateNetwork: true, confirm: allowAll } }); // not a safety test: approve the default gate's confirmations
  });
  afterAll(async () => {
    await browser?.close();
    await corpus?.stop();
  });

  async function record(name: string, script: (page: UndPage, rec: Recorder) => Promise<void>): Promise<Flow> {
    const page = await browser.newPage();
    const rec = new Recorder(page, { name });
    try {
      await script(page, rec);
    } finally {
      rec.stop();
      await page.close();
    }
    // Round-trip through JSON like a file on disk would.
    return parseFlow(JSON.stringify(rec.flow()));
  }

  async function replay(flow: Flow, vars: Record<string, string> = {}) {
    // Same browser process, fresh page and context: nothing carries over from recording.
    const report = await replayFlow(flow, { browser, vars, env: {} });
    if (!report.ok) throw new Error(JSON.stringify(report.steps.filter((s) => s.status !== 'ok'), null, 2));
    return report;
  }

  it('login-otp: secret values are variables, never stored; replay signs in', async () => {
    const flow = await record('login-otp', async (page) => {
      await page.goto(`${corpus.origin}/login-otp/`);
      let s = await page.snapshot();
      await page.fill(refOf(s, 'textbox', 'Email address'), 'demo@example.test');
      await page.fill(refOf(s, 'textbox', 'Password'), 'correct-horse-demo');
      await page.click(refOf(s, 'button', 'Sign in'));
      s = await page.snapshot();
      const code = '246810';
      for (let i = 0; i < 6; i++) await page.fill(refOf(s, 'textbox', `Digit ${i + 1}`), code[i]!);
      await page.click(refOf(s, 'button', 'Verify'));
      s = await page.snapshot();
      expect(s.text).toContain('Signed in as demo user');
    });
    const json = JSON.stringify(flow);
    expect(json).not.toContain('correct-horse-demo');
    expect(flow.vars.password).toEqual({ secret: true });
    expect(flow.vars.email_address?.default).toBe('demo@example.test');
    expect(flow.steps.filter((s) => s.type === 'assert').map((s) => (s as { text: string }).text)).toEqual(expect.arrayContaining([expect.stringContaining('Signed in as demo user')]));
    const email = flow.steps.find((s) => s.type === 'fill')!;
    expect(email.type === 'fill' && email.target.locators[0]).toMatchObject({ kind: 'css', selector: '#email' });

    // One-time-code digit boxes are secrets too: no recorded defaults, one variable per box.
    expect(json).not.toMatch(/"default":"[2468]"/);
    for (let i = 1; i <= 6; i++) expect(flow.vars[`digit_${i}`]).toEqual({ secret: true });
    await expect(replayFlow(flow, { env: {} })).rejects.toThrow(/password/);
    const digits = Object.fromEntries([...'246810'].map((c, i) => [`digit_${i + 1}`, c]));
    const report = await replay(flow, { password: 'correct-horse-demo', ...digits });
    expect(report.healed).toBe(0);
  });

  it('checkout: multi-step form with radio and a secret card field', async () => {
    const flow = await record('checkout', async (page) => {
      await page.goto(`${corpus.origin}/checkout/`);
      let s = await page.snapshot();
      await page.fill(refOf(s, 'textbox', 'Full name'), 'Ira Venkataraman');
      await page.fill(refOf(s, 'textbox', 'PIN code'), '560001');
      await page.fill(refOf(s, 'textbox', 'Address line'), '12 Lantern Lane');
      await page.click(refOf(s, 'button', 'Continue to delivery'));
      s = await page.snapshot();
      await page.click(refOf(s, 'radio', /Express/));
      await page.click(refOf(s, 'button', 'Continue to payment'));
      s = await page.snapshot();
      await page.fill(refOf(s, 'textbox', 'Card number'), '4000 0000 0000 0002');
      await page.click(refOf(s, 'button', 'Place test order'));
      await new Promise((r) => setTimeout(r, 300));
      s = await page.snapshot();
      expect(s.text).toContain('FAKE-ORDER-0042');
    });
    expect(JSON.stringify(flow)).not.toContain('4000 0000 0000 0002');
    // "PIN code" matches the secret-field heuristic too, so it is a required variable.
    expect(flow.vars.pin_code).toEqual({ secret: true });
    expect(flow.vars.full_name?.default).toBe('Ira Venkataraman');
    const report = await replay(flow, { card_number: '4000 0000 0000 0002', pin_code: '560001' });
    expect(report.steps.some((s) => s.type === 'assert' && s.status === 'ok')).toBe(true);
  });

  it('combobox: type to filter, pick an option', async () => {
    const flow = await record('combobox', async (page) => {
      await page.goto(`${corpus.origin}/combobox/`);
      let s = await page.snapshot();
      await page.fill(refOf(s, 'combobox', 'Delivery town'), 'megh');
      s = await page.snapshot();
      await page.click(refOf(s, 'option', 'Meghpur'));
      s = await page.snapshot();
      expect(s.text).toContain('Meghpur');
    });
    expect(flow.steps.map((s) => s.type)).toEqual(['goto', 'fill', 'click', 'assert']);
    await replay(flow);
  });

  it('tabs: switch to another tab panel', async () => {
    const flow = await record('tabs', async (page) => {
      await page.goto(`${corpus.origin}/tabs-aria/`);
      let s = await page.snapshot();
      await page.click(refOf(s, 'tab', 'Specifications'));
      s = await page.snapshot();
      expect(s.text).toContain('TAB-SPECS');
    });
    expect(flow.steps.some((s) => s.type === 'assert' && s.text.includes('TAB-SPECS'))).toBe(true);
    await replay(flow);
  });

  it('iframe: element inside a same-origin frame is located through the frame', async () => {
    const flow = await record('iframe', async (page, rec) => {
      await page.goto(`${corpus.origin}/iframes/`);
      const s = await page.snapshot();
      await page.click(refOf(s, 'button', 'Buy pass'));
      rec.assertText('IFRAME-SAME-8080');
    });
    const click = flow.steps.find((s) => s.type === 'click');
    expect(click && click.type === 'click' && click.target.frame).toEqual({ title: 'Same-origin fare table' });
    await replay(flow);
  });

  it('shadow-dom: button inside an open shadow root', async () => {
    const flow = await record('shadow', async (page, rec) => {
      await page.goto(`${corpus.origin}/shadow-dom/`);
      const s = await page.snapshot();
      await page.click(refOf(s, 'button', 'Refresh Tilakpur'));
      rec.assertText('SHADOW-OPEN-3141');
    });
    const click = flow.steps.find((s) => s.type === 'click');
    // CSS cannot pierce shadow roots: the primary locator is role + name.
    expect(click && click.type === 'click' && click.target.locators[0]).toMatchObject({ kind: 'role', role: 'button', name: 'Refresh Tilakpur' });
    await replay(flow);
  });
});
