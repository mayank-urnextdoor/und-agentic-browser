/**
 * Live view with Chromium: screencast frames, confirmations for secret fields, and human
 * hand-off (agent paused, simulated human input via CDP, Done resumes with a fresh
 * snapshot). Human-typed text must never reach the live view state, the agent or a flow.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UndBrowser, UndPage } from '../src/index.js';
import { sensitiveActionGate } from '../src/index.js';
import { createLiveBrowser } from '../src/live/index.js';
import type { LiveView } from '../src/live/index.js';
import { Recorder } from '../src/record/index.js';
import { hasChromium } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe.skipIf(!hasChromium)('live view with chromium', { timeout: 120_000 }, () => {
  let srv: FixtureServer;
  let browser: UndBrowser;
  let live: LiveView;
  let cookie = '';
  /** Every SSE byte the UI received during the suite. */
  let stream = '';
  let sse: http.ClientRequest | undefined;

  const post = (path: string, body: unknown) =>
    request(live.origin + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: live.origin }, body: JSON.stringify(body) });

  beforeAll(async () => {
    srv = await startServer();
    ({ browser, live } = await createLiveBrowser({
      engine: 'chromium',
      memory: false,
      policy: { allowPrivateNetwork: true, gate: sensitiveActionGate() },
      live: { confirmTimeoutMs: 30_000 },
    }));
    const r = await request(live.url);
    cookie = r.headers['set-cookie']![0]!.split(';')[0]!;
    sse = http.get(`${live.origin}/api/events`, { headers: { cookie } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => (stream += c));
    });
    sse.on('error', () => undefined);
  });
  afterAll(async () => {
    sse?.destroy();
    await live?.close();
    await browser?.close();
    await srv?.close();
  });

  const refOf = async (page: UndPage, role: string, name: string) => {
    const s = await page.snapshot();
    return Object.values(s.refs).find((r) => r.role === role && r.name === name)!.ref;
  };

  it('streams screencast frames of the agent page', async () => {
    const page = await browser.newPage();
    await page.goto(`${srv.url}/dynamic`);
    await waitFor(() => stream.includes('event: frame'));
    const m = /event: frame\ndata: (.*)\n/.exec(stream)!;
    const f = JSON.parse(m[1]!) as { data: string; width: number; height: number };
    expect(Buffer.from(f.data, 'base64').subarray(0, 3).toString('hex')).toBe('ffd8ff'); // JPEG
    expect(f.width).toBeGreaterThan(100);
    const st = live.hub.state();
    expect(st.page?.mirror).toMatchObject({ mode: 'screencast', input: true });
    expect(st.page?.engine).toBe('chromium');
    // A page change produces new frames.
    const before = stream.split('event: frame').length;
    await page.click(await refOf(page, 'button', 'Increment'));
    await waitFor(() => stream.split('event: frame').length > before);
    await page.close();
  });

  it('secret-field entry needs approval; the value never reaches the live view', async () => {
    const page = await browser.newPage();
    await page.goto(`${srv.url}/login`);
    const pw = await refOf(page, 'textbox', 'Password');
    const fill = page.fill(pw, 'Hunter2-NEW-pass');
    const pending = await waitFor(() => live.hub.pendingConfirmations()[0]);
    expect(pending.summary.fields).toEqual(expect.arrayContaining([{ label: 'Data', value: '16 characters (value hidden)' }]));
    expect((await post('/api/confirm', { id: pending.id, decision: 'approve' })).status).toBe(200);
    await fill;
    const click = page.click(await refOf(page, 'button', 'Sign in'));
    // "Sign in" is not risky; it runs without approval.
    await click;
    expect(live.hub.state().timeline.filter((t) => t.kind === 'fill').at(-1)).toMatchObject({ verdict: 'confirmed', outcome: 'ok' });
    await new Promise((r) => setTimeout(r, 200));
    expect(stream).not.toContain('Hunter2-NEW-pass');
    expect(JSON.stringify(live.hub.state())).not.toContain('Hunter2-NEW-pass');
    await page.close();
  });

  it('hand-off pauses the agent, forwards human input, and resumes with a fresh snapshot', async () => {
    const page = await browser.newPage();
    const rec = new Recorder(page, { name: 'handoff', human: live.hub.events });
    await page.goto(`${srv.url}/dynamic`);
    await page.snapshot();
    const session = page.activeSession()!;
    const box = (sel: string) =>
      session.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight }; })()`) as Promise<{ x: number; y: number }>;

    const handoff = page.handoff('Enter the one-time code sent to your phone');
    // Input is available once the CDP mirror for this page is attached.
    const h = await waitFor(() => (live.hub.activeHandoff()?.input ? live.hub.activeHandoff() : null));
    expect(h).toMatchObject({ reason: 'Enter the one-time code sent to your phone', input: true });
    expect(page.handoffActive).toBe(true);

    // The agent is paused: its next action waits for the human.
    let agentDone = false;
    const agentAction = page.evaluate('document.getElementById("msg").textContent').then((v) => {
      agentDone = true;
      return v;
    });

    const input = async (event: unknown) => {
      const r = await post('/api/handoff/input', { id: h.id, event });
      expect(r.status, r.body).toBe(200);
    };
    // Simulated human: click Increment, click the Notes field, type, press Enter.
    const inc = await box('#inc');
    await input({ type: 'click', ...inc });
    const field = await box('#field');
    await input({ type: 'click', ...field });
    await input({ type: 'text', text: 'otp-778899-typed' });
    await input({ type: 'key', key: 'Backspace' });
    await input({ type: 'scroll', dy: 200 });
    expect(await session.evaluate('document.getElementById("field").value')).toBe('otp-778899-type');
    expect(await session.evaluate('document.getElementById("msg").textContent')).toBe('Count is 1');
    expect(agentDone).toBe(false);

    const timeline = live.hub.state().timeline.filter((t) => t.actor === 'human' && t.pageId === page.id && t.kind !== 'handoff');
    expect(timeline.map((t) => t.kind)).toEqual(['click', 'click', 'type', 'press']);
    expect(timeline[0]!.target).toBe('button "Increment"');
    expect(timeline[2]).toMatchObject({ target: 'textbox "Notes"', detail: 'value not shown or recorded' });

    expect((await post('/api/handoff/done', { id: h.id })).status).toBe(200);
    const res = await handoff;
    expect(res.outcome).toBe('done');
    expect(res.snapshot.text).toMatch(/button "Reset" \[ref=e\d+\]/);
    expect(await agentAction).toBe('Count is 1');
    expect(page.handoffActive).toBe(false);
    expect((await post('/api/handoff/done', { id: h.id })).status).toBe(404);

    // The typed text went to the page only.
    rec.stop();
    const flow = rec.flow();
    const ho = flow.steps.find((s) => s.type === 'handoff');
    expect(ho).toMatchObject({ type: 'handoff', reason: 'Enter the one-time code sent to your phone' });
    expect(ho?.type === 'handoff' && ho.humanSteps?.map((s) => s.type)).toEqual(['click', 'click', 'fill', 'press']);
    await new Promise((r) => setTimeout(r, 200));
    for (const where of [stream, JSON.stringify(live.hub.state()), JSON.stringify(flow), res.snapshot.text]) {
      expect(where).not.toContain('otp-778899');
    }
    await page.close();
  });

  it('a hand-off times out if nobody finishes it', async () => {
    const page = await browser.newPage();
    await page.goto(`${srv.url}/static`);
    const res = await page.handoff('consent dialog', { timeoutMs: 300 });
    expect(res.outcome).toBe('timeout');
    await page.close();
  });

  it('the UI shell and client load with the session cookie', async () => {
    const html = await request(`${live.origin}/`, { headers: { cookie } });
    expect(html.body).toContain('Needs your approval');
    expect(html.body).toContain('You have control');
    const css = await request(`${live.origin}/assets/app.css`, { headers: { cookie } });
    expect(css.body).toContain('prefers-color-scheme: dark');
    expect(css.body).toContain('max-width: 960px');
  });
});
