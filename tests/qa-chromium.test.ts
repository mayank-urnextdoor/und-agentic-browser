/**
 * QA regressions that need Chromium: network failures behind the pinning proxy are
 * NetworkErrors (not fake 403/502 pages or policy violations), engine errors are wrapped in
 * UndError subclasses, one-time-code boxes are recorded as secrets, and a recorded login
 * replays non-interactively with `und replay --approve-origin`.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import { ActionError, allowAll, createBrowser, EvaluationError, NetworkError, PolicyViolationError, Recorder } from '../src/index.js';
import type { Snapshot, UndBrowser } from '../src/index.js';
import { describeElement } from '../src/advanced.js';
import { hasChromium, memoryIO, tmpDir } from './helpers.js';

interface Corpus {
  origin: string;
  start(): Promise<unknown>;
  stop(): Promise<void>;
}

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

const refOf = (snap: Snapshot, role: string, name: string) => Object.values(snap.refs).find((r) => r.role === role && r.name === name)!.ref;

describe.skipIf(!hasChromium)('chromium: network errors and wrapped engine errors', { timeout: 90_000 }, () => {
  let browser: UndBrowser;
  beforeAll(async () => {
    browser = await createBrowser({ engine: 'chromium', memory: false, policy: { allowPrivateNetwork: true } });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('with allowPrivateNetwork, an unresolvable host is a NetworkError naming ERR_NAME_NOT_RESOLVED', async () => {
    for (const url of ['http://nonexistent.invalid/', 'https://nonexistent.invalid/']) {
      const page = await browser.newPage();
      const err = await page.goto(url).catch((e: unknown) => e);
      expect(err, url).toBeInstanceOf(NetworkError);
      expect(err).not.toBeInstanceOf(PolicyViolationError);
      expect((err as Error).message).toContain('net::ERR_NAME_NOT_RESOLVED');
      await page.close();
    }
  });

  it('a refused connection is a NetworkError naming ERR_CONNECTION_REFUSED, not a 502 page', async () => {
    const page = await browser.newPage();
    const err = await page.goto('http://127.0.0.1:9/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain('net::ERR_CONNECTION_REFUSED');
    await page.close();
  });

  it('the cached RefInfo of the previous document is dropped when an action navigates', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/b' ? '<title>B</title><button>OK</button>' : '<title>A</title><a href="/b">Next page</a>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const page = await browser.newPage();
    try {
      await page.goto(`${base}/a`);
      const s1 = await page.snapshot();
      const refs = () => (page as unknown as { refs: Record<string, unknown> }).refs;
      expect(Object.keys(refs()).length).toBeGreaterThan(0);
      await page.click(refOf(s1, 'link', 'Next page'));
      expect(page.url()).toBe(`${base}/b`);
      expect(refs()).toEqual({});
    } finally {
      await page.close();
      srv.close();
    }
  });

  it('engine errors are UndError subclasses with a code and the original as cause', async () => {
    const page = await browser.newPage();
    await page.goto('about:blank');
    const key = await page.press('NotAKey').catch((e: unknown) => e);
    expect(key).toBeInstanceOf(ActionError);
    expect(key).toMatchObject({ code: 'ACTION_FAILED', action: 'press' });
    expect((key as Error).cause).toBeInstanceOf(Error);
    const ev = await page.evaluate('(() => { throw new Error("boom-qa") })()').catch((e: unknown) => e);
    expect(ev).toBeInstanceOf(EvaluationError);
    expect(ev).toMatchObject({ code: 'EVALUATION_FAILED' });
    expect((ev as Error).message).toContain('boom-qa');
    await page.close();
  });
});

describe.skipIf(!hasChromium)('record / replay: OTP boxes and --approve-origin', { timeout: 180_000 }, () => {
  let corpus: Corpus;
  beforeAll(async () => {
    corpus = await startCorpus();
  });
  afterAll(async () => {
    await corpus?.stop();
  });

  it('describeElement marks grouped single-character boxes and otp-named fields as secret', async () => {
    const b = await createBrowser({ engine: 'chromium', memory: false });
    try {
      const page = await b.newPage();
      await page.goto('about:blank');
      const html = `<div id=g>${[1, 2, 3, 4, 5, 6].map((i) => `<input id=d${i} maxlength=1 inputmode=numeric>`).join('')}</div><input id=otp1 name=otp1><form><label>Middle initial <input id=plain maxlength=1></label></form><input id=user name=username autocomplete=username>`;
      const out = (await page.evaluate(`(() => { document.body.innerHTML = ${JSON.stringify(html)}; const d = ${describeElement.toString()}; return ['d3', 'otp1', 'plain', 'user'].map((id) => d(document.getElementById(id))); })()`)) as { secret: boolean; autocomplete?: string }[];
      expect(out.map((x) => x.secret)).toEqual([true, true, false, false]);
      expect(out[3]!.autocomplete).toBe('username');
    } finally {
      await b.close();
    }
  });

  it('a recorded login replays non-interactively with secret:<name> and --approve-origin (audited)', async () => {
    const b = await createBrowser({ engine: 'chromium', memory: false, policy: { allowPrivateNetwork: true, confirm: allowAll } });
    const dir = tmpDir('und-qa-replay-');
    const file = path.join(dir, 'login.flow.json');
    try {
      const page = await b.newPage();
      const rec = new Recorder(page, { name: 'login-otp' });
      await page.goto(`${corpus.origin}/login-otp/`);
      let s = await page.snapshot();
      await page.fill(refOf(s, 'textbox', 'Email address'), 'demo@example.test');
      await page.fill(refOf(s, 'textbox', 'Password'), 'correct-horse-demo');
      await page.click(refOf(s, 'button', 'Sign in'));
      s = await page.snapshot();
      for (let i = 0; i < 6; i++) await page.fill(refOf(s, 'textbox', `Digit ${i + 1}`), '246810'[i]!);
      await page.click(refOf(s, 'button', 'Verify'));
      await page.snapshot();
      rec.stop();
      fs.writeFileSync(file, JSON.stringify(rec.flow(), null, 2));
    } finally {
      await b.close();
    }
    const digits = [...'246810'].flatMap((c, i) => ['--var', `digit_${i + 1}=${c}`]);
    const prev = process.env.UND_SECRET_DEMO_PW;
    process.env.UND_SECRET_DEMO_PW = 'correct-horse-demo';
    try {
      const base = ['replay', file, '--var', 'password=secret:demo_pw', ...digits, '--allow-private-network'];
      // Without pre-approval the Sign in step needs a human: fail closed.
      const denied = memoryIO();
      expect(await runCli(base, denied.io)).toBe(1);
      expect(denied.out).toMatch(/needs human confirmation/);
      // Pre-approved for the flow's own origin: passes, each approval printed and audited.
      const audit = path.join(dir, 'audit.jsonl');
      const ok = memoryIO();
      const code = await runCli([...base, '--approve-origin', corpus.origin, '--audit', audit], ok.io);
      expect(code, ok.out + ok.err).toBe(0);
      expect(ok.out).toContain('passed');
      expect(ok.err).toContain('pre-approved (--approve-origin)');
      const entries = fs.readFileSync(audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { rules?: string[]; outcome: string });
      expect(entries.some((e) => e.outcome === 'confirmed' && e.rules?.includes('pre-approved'))).toBe(true);
      // Another origin is not covered.
      const other = memoryIO();
      expect(await runCli([...base, '--approve-origin', 'https://elsewhere.example'], other.io)).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.UND_SECRET_DEMO_PW;
      else process.env.UND_SECRET_DEMO_PW = prev;
    }
  });
});
