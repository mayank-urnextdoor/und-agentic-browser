/**
 * Live view server: authentication, headers, CSRF/Host guards, SSE, and confirmation
 * approve / deny / timeout flows end to end (lite engine, no browser needed).
 */
import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GateAction } from '../src/index.js';
import { ConfirmationRequiredError, createBrowser, MemoryAuditLog } from '../src/index.js';
import { LIVE_CSP, LiveHub, LiveServer, startLiveView, summarizeAction } from '../src/live/index.js';
import type { LiveView } from '../src/live/index.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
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

/** Exchange the token for the session cookie, like a browser opening the printed URL. */
async function login(live: { url: string }): Promise<string> {
  const r = await request(live.url);
  expect(r.status).toBe(303);
  const c = r.headers['set-cookie']?.[0] ?? '';
  return c.split(';')[0]!;
}

function post(origin: string, path: string, cookie: string, body: unknown, extra: Record<string, string> = {}): Promise<Res> {
  return request(origin + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin, ...extra }, body: JSON.stringify(body) });
}

/** Read an SSE stream until `until` matches the accumulated text. */
function readEvents(url: string, cookie: string, until: (text: string) => boolean, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const req = http.get(url, { headers: { cookie } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        text += c;
        if (until(text)) {
          req.destroy();
          resolve(text);
        }
      });
    });
    req.on('error', (e) => (text && until(text) ? resolve(text) : reject(e)));
    setTimeout(() => {
      req.destroy();
      reject(new Error(`timed out waiting for events; got:\n${text.slice(0, 2000)}`));
    }, timeoutMs).unref();
  });
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('live view server security', () => {
  let live: LiveView;
  beforeAll(async () => {
    live = await startLiveView();
  });
  afterAll(async () => {
    await live.close();
  });

  it('refuses non-loopback bind addresses', () => {
    expect(() => new LiveServer(new LiveHub(), { host: '0.0.0.0' })).toThrow(/loopback/);
    expect(live.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(live.token.length).toBeGreaterThanOrEqual(32);
  });

  it('requires the token: 401 without credentials, 403 with wrong ones', async () => {
    for (const p of ['/', '/assets/app.js', '/api/state', '/api/events']) {
      const r = await request(live.origin + p);
      expect(r.status, p).toBe(401);
      expect(r.body).not.toContain(live.token);
    }
    expect((await request(`${live.origin}/?token=nope`)).status).toBe(403);
    expect((await request(`${live.origin}/api/state`, { headers: { authorization: 'Bearer nope' } })).status).toBe(403);
    expect((await request(`${live.origin}/api/state`, { headers: { cookie: `und_live_${new URL(live.origin).port}=nope` } })).status).toBe(403);
    expect((await request(`${live.origin}/api/state`, { headers: { authorization: `Bearer ${live.token}` } })).status).toBe(200);
  });

  it('swaps the URL token for an HttpOnly SameSite=Strict cookie and redirects', async () => {
    const r = await request(live.url);
    expect(r.status).toBe(303);
    // The UI lives under a random path; the session cookie is scoped to it (not sent to other loopback ports' "/").
    expect(r.headers.location).toMatch(/^\/s\/[\w-]{16,}\/$/);
    expect(r.headers['set-cookie']?.[0]).toMatch(/^und_live_\d+=[\w-]+; HttpOnly; SameSite=Strict; Path=\/s\/[\w-]{16,}$/);
    expect(r.headers['set-cookie']?.[0]).not.toContain(live.token);
    const cookie = await login(live);
    const page = await request(`${live.origin}/`, { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.body).not.toContain(live.token);
  });

  it('sends a strict CSP and hardening headers; no inline script or style', async () => {
    const cookie = await login(live);
    const r = await request(`${live.origin}/`, { headers: { cookie } });
    expect(r.headers['content-security-policy']).toBe(LIVE_CSP);
    expect(LIVE_CSP).toContain("default-src 'none'");
    expect(LIVE_CSP).toContain("script-src 'self'");
    expect(LIVE_CSP).toContain("frame-ancestors 'none'");
    expect(LIVE_CSP).not.toMatch(/unsafe-inline|unsafe-eval|https?:/);
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(r.body).not.toMatch(/\sstyle=|<style/);
    expect(r.body).not.toMatch(/https?:\/\//);
    const js = await request(`${live.origin}/assets/app.js`, { headers: { cookie } });
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.body).not.toContain('innerHTML');
    const unauth401 = await request(`${live.origin}/`);
    expect(unauth401.headers['content-security-policy']).toBe(LIVE_CSP);
  });

  it('rejects a foreign Host header (DNS rebinding)', async () => {
    const cookie = await login(live);
    const r = await request(`${live.origin}/api/state`, { headers: { cookie, host: `evil.example:${new URL(live.origin).port}` } });
    expect(r.status).toBe(403);
  });

  it('guards POSTs: JSON only, same origin, same site', async () => {
    const cookie = await login(live);
    const form = await request(`${live.origin}/api/confirm`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'id=x&decision=approve' });
    expect(form.status).toBe(415);
    expect((await post(live.origin, '/api/confirm', cookie, { id: 'x', decision: 'approve' }, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await post(live.origin, '/api/confirm', cookie, { id: 'x', decision: 'approve' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post(live.origin, '/api/confirm', cookie, { id: 'x', decision: 'maybe' })).status).toBe(400);
    expect((await post(live.origin, '/api/confirm', cookie, { id: 'x', decision: 'approve' })).status).toBe(404);
    expect((await post(live.origin, '/api/handoff/input', cookie, { id: 'x', event: { type: 'text', text: 'hi' } })).status).toBe(409);
    expect((await post(live.origin, '/api/handoff/input', cookie, { id: 'x', event: { type: 'key', key: 'F12' } })).status).toBe(400);
    expect((await post(live.origin, '/api/handoff/input', cookie, { id: 'x', event: { type: 'click', x: 2, y: 0 } })).status).toBe(400);
    expect((await request(`${live.origin}/api/state`, { method: 'DELETE', headers: { cookie } })).status).toBe(405);
  });

  it('streams state over server-sent events', async () => {
    const cookie = await login(live);
    const text = await readEvents(`${live.origin}/api/events`, cookie, (t) => t.includes('event: state'));
    const data = /event: state\ndata: (.*)\n/.exec(text)![1]!;
    expect(JSON.parse(data)).toMatchObject({ page: null, timeline: [], confirmations: [], handoff: null });
  });
});

describe('confirmation summaries', () => {
  it('never include typed values; mark page-controlled text; redact URLs', () => {
    const action: GateAction = {
      kind: 'fill',
      sessionId: 's1',
      pageUrl: 'https://bank.example/login?session=abc123&x=1',
      engine: 'chromium',
      ref: 'e4',
      valueLength: 11,
      target: { ref: 'e4', role: 'textbox', tag: 'input', name: 'Password', secret: true },
    };
    const s = summarizeAction(action, 'entering data into a secret field (Password)');
    expect(s.headline).toBe('Fill in a field on https://bank.example');
    expect(s.origin).toBe('https://bank.example');
    const json = JSON.stringify(s);
    expect(json).not.toContain('abc123');
    expect(s.fields).toEqual(
      expect.arrayContaining([
        { label: 'Element', value: 'textbox "Password"', fromPage: true },
        { label: 'Field type', value: 'Secret field (password, one-time code or card data)' },
        { label: 'Data', value: '11 characters (value hidden)' },
      ]),
    );
  });
});

describe('confirmation flows end to end (lite engine)', () => {
  let srv: FixtureServer;
  let live: LiveView;
  let cookie: string;
  const audit = new MemoryAuditLog();
  const askOnGoto = { beforeAction: (a: GateAction) => (a.kind === 'goto' && a.url?.includes('/static') ? { decision: 'needsConfirmation' as const, reason: 'opening the static page needs approval' } : { decision: 'allow' as const }) };

  beforeAll(async () => {
    srv = await startServer();
  });
  afterAll(async () => {
    await srv.close();
  });
  afterEach(async () => {
    await live?.close();
  });

  async function setup(confirmTimeoutMs = 60_000) {
    live = await startLiveView({ confirmTimeoutMs });
    cookie = await login(live);
    const browser = await createBrowser({ engine: 'lite', memory: false, policy: live.policyOptions({ allowPrivateNetwork: true, gate: askOnGoto, audit }) });
    live.attach(browser);
    const page = await browser.newPage();
    return { browser, page };
  }

  it('approve: the action proceeds and is shown as confirmed', async () => {
    const { browser, page } = await setup();
    const nav = page.goto(`${srv.url}/static`);
    nav.catch(() => undefined); // asserted below
    const pending = await waitFor(() => live.hub.pendingConfirmations()[0]);
    expect(pending.summary.headline).toBe('Open a URL');
    expect(pending.summary.reason).toBe('opening the static page needs approval');
    const state = JSON.parse((await request(`${live.origin}/api/state`, { headers: { cookie } })).body);
    expect(state.confirmations).toHaveLength(1);
    expect((await post(live.origin, '/api/confirm', cookie, { id: pending.id, decision: 'approve' })).status).toBe(200);
    const res = await nav;
    expect(res.status).toBe(200);
    expect((await post(live.origin, '/api/confirm', cookie, { id: pending.id, decision: 'deny' })).status).toBe(404);
    const s = live.hub.state();
    const goto = s.timeline.find((t) => t.kind === 'goto')!;
    expect(goto).toMatchObject({ actor: 'agent', outcome: 'ok', verdict: 'confirmed' });
    expect(s.timeline.some((t) => t.kind === 'confirm' && t.title === 'Approved' && t.actor === 'human')).toBe(true);
    expect(s.audit.some((e) => e.outcome === 'confirmed')).toBe(true);
    expect(audit.entries.some((e) => e.outcome === 'confirmed')).toBe(true);
    expect(s.page?.engine).toBe('lite');
    expect(s.page?.decision?.engine).toBe('lite');
    await browser.close();
  });

  it('deny: the agent gets ConfirmationRequiredError', async () => {
    const { browser, page } = await setup();
    const nav = page.goto(`${srv.url}/static`);
    nav.catch(() => undefined); // asserted below
    const pending = await waitFor(() => live.hub.pendingConfirmations()[0]);
    expect((await post(live.origin, '/api/confirm', cookie, { id: pending.id, decision: 'deny' })).status).toBe(200);
    await expect(nav).rejects.toBeInstanceOf(ConfirmationRequiredError);
    const s = live.hub.state();
    expect(s.timeline.find((t) => t.kind === 'goto')).toMatchObject({ outcome: 'rejected', verdict: 'rejected' });
    expect(s.timeline.some((t) => t.title === 'Denied')).toBe(true);
    await browser.close();
  });

  it('timeout: unanswered confirmations are denied', async () => {
    const { browser, page } = await setup(300);
    const t0 = Date.now();
    await expect(page.goto(`${srv.url}/static`)).rejects.toBeInstanceOf(ConfirmationRequiredError);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(live.hub.pendingConfirmations()).toHaveLength(0);
    expect(live.hub.state().timeline.some((t) => t.title === 'Timed out (denied)')).toBe(true);
    await browser.close();
  });

  it('closing the live view denies anything still pending', async () => {
    const { browser, page } = await setup();
    const nav = page.goto(`${srv.url}/static`);
    nav.catch(() => undefined); // asserted below
    await waitFor(() => live.hub.pendingConfirmations()[0]);
    await live.close();
    await expect(nav).rejects.toBeInstanceOf(ConfirmationRequiredError);
    await browser.close();
  });

  it('hand-off without a live view fails clearly', async () => {
    const browser = await createBrowser({ engine: 'lite', memory: false, policy: { allowPrivateNetwork: true } });
    const page = await browser.newPage();
    await page.goto(`${srv.url}/static`);
    await expect(page.handoff('captcha')).rejects.toThrow(/hand-off handler/);
    await browser.close();
  });

  it('lite pages show the snapshot and explain why there is no picture', async () => {
    const { browser, page } = await setup();
    await page.goto(`${srv.url}/docs`).catch(() => undefined);
    await page.goto(`${srv.url}/login`);
    await page.snapshot();
    const s = await waitFor(() => {
      const st = live.hub.state();
      return st.snapshot && st.page?.mirror.mode === 'none' ? st : undefined;
    });
    expect(s.page?.mirror.detail).toMatch(/no rendering/);
    expect(s.snapshot?.text).toContain('untrusted_page_content');
    // Secret values never reach the live view: the snapshot redacts them.
    expect(JSON.stringify(s)).not.toContain('hunter2-secret');
    expect(JSON.stringify(s)).not.toContain('493817');
    await browser.close();
  });
});
