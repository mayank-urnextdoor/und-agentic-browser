/**
 * Playwright export: a recorded flow is exported to a Playwright Test spec, and the spec is
 * actually run with @playwright/test against the bench corpus server.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allowAll, createBrowser } from '../src/index.js';
import type { Flow } from '../src/record/index.js';
import { exportPlaywright, parseFlow, Recorder } from '../src/record/index.js';
import { runCli } from '../src/cli/run.js';
import { hasChromium, memoryIO, tmpDir } from './helpers.js';

interface Corpus {
  origin: string;
  start(): Promise<unknown>;
  stop(): Promise<void>;
}

async function startCorpus(): Promise<Corpus> {
  const mod = (await import(new URL('../bench/server.mjs', import.meta.url).href)) as { createCorpusServer(o: { port: number; quiet: boolean }): Corpus };
  for (let i = 0; i < 20; i++) {
    const s = mod.createCorpusServer({ port: 20_000 + 2 * Math.floor(Math.random() * 10_000), quiet: true });
    try {
      await s.start();
      return s;
    } catch {
      await s.stop().catch(() => undefined);
    }
  }
  throw new Error('could not start the bench corpus server');
}

/** Run a command without blocking the event loop (the corpus server lives in this process). */
function run(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { ...opts, encoding: 'utf8', timeout: 150_000 }, (err, stdout, stderr) => {
      resolve({ status: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('playwright export (static)', () => {
  const flow: Flow = parseFlow({
    version: 1,
    name: 'static export',
    vars: { email: { default: 'a@b.test' }, password: { secret: true } },
    steps: [
      { type: 'goto', url: 'https://example.test/login' },
      { type: 'fill', target: { description: 'textbox "Email"', role: 'textbox', name: 'Email', locators: [{ kind: 'css', selector: '#email' }, { kind: 'role', role: 'textbox', name: 'Email' }] }, value: '{{email}}' },
      { type: 'fill', target: { description: 'textbox "Password"', locators: [{ kind: 'css', selector: '#pw' }] }, value: '{{password}}' },
      { type: 'click', target: { description: 'button "Buy"', locators: [{ kind: 'role', role: 'button', name: 'Buy' }], frame: { title: 'Shop "frame"' } } },
      { type: 'assert', text: 'Thanks' },
      { type: 'handoff', reason: 'solve the CAPTCHA' },
    ],
  });

  it('emits getByRole, frameLocator, env variables and no secret defaults', () => {
    const spec = exportPlaywright(flow);
    expect(spec).toContain("import { test, expect } from '@playwright/test';");
    expect(spec).toContain('page.getByRole("textbox", { name: "Email", exact: true }).first().fill(v("email"))');
    expect(spec).toContain('page.locator("#pw").fill(v("password"))');
    expect(spec).toContain('page.frameLocator("iframe[title=\\"Shop \\\\\\"frame\\\\\\"\\"]")');
    expect(spec).toContain('"email": "a@b.test"');
    expect(spec).not.toMatch(/"password":/);
    expect(spec).toContain("test.skip(process.env.UND_HANDOFF_DONE !== '1'");
  });

  it('`und record export --to playwright` prints the spec', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'flow.json');
    fs.writeFileSync(file, JSON.stringify(flow));
    const m = memoryIO();
    expect(await runCli(['record', 'export', '--to', 'playwright', file], m.io)).toBe(0);
    expect(m.out).toBe(exportPlaywright(flow));
    const bad = memoryIO();
    expect(await runCli(['record', 'export', '--to', 'cypress', file], bad.io)).toBe(2);
  });
});

describe.skipIf(!hasChromium)('playwright export (runs with @playwright/test)', () => {
  let corpus: Corpus;
  let flow: Flow;

  beforeAll(async () => {
    corpus = await startCorpus();
    const browser = await createBrowser({ engine: 'chromium', memory: false, policy: { allowPrivateNetwork: true, confirm: allowAll } }); // not a safety test: approve the default gate's confirmations
    try {
      const page = await browser.newPage();
      const rec = new Recorder(page, { name: 'login-otp export' });
      await page.goto(`${corpus.origin}/login-otp/`);
      let s = await page.snapshot();
      const ref = (role: string, name: string) => Object.values(s.refs).find((r) => r.role === role && r.name === name)!.ref;
      await page.fill(ref('textbox', 'Email address'), 'demo@example.test');
      await page.fill(ref('textbox', 'Password'), 'correct-horse-demo');
      await page.click(ref('checkbox', 'Remember me on this device'));
      await page.click(ref('button', 'Sign in'));
      s = await page.snapshot();
      for (let i = 0; i < 6; i++) await page.fill(ref('textbox', `Digit ${i + 1}`), '246810'[i]!);
      await page.click(ref('button', 'Verify'));
      await page.snapshot();
      rec.stop();
      flow = rec.flow();
    } finally {
      await browser.close();
    }
  });
  afterAll(async () => {
    await corpus?.stop();
  });

  it('the exported spec passes', async () => {
    // Temp dir with a junction to this repo's node_modules, so the spec resolves @playwright/test
    // without living under node_modules (where Node refuses to strip types).
    const dir = tmpDir('und-export-');
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    try {
      fs.writeFileSync(path.join(dir, 'login.spec.ts'), exportPlaywright(flow));
      fs.writeFileSync(
        path.join(dir, 'playwright.config.mjs'),
        "export default { testDir: '.', reporter: 'line', workers: 1, timeout: 60000, use: { headless: true } };\n",
      );
      const cli = path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');
      // One-time-code digit boxes are secret variables (no recorded defaults).
      const otpDigits = Object.fromEntries([...'246810'].map((c, i) => [`UND_VAR_DIGIT_${i + 1}`, c]));
      const res = await run(process.execPath, [cli, 'test', '--config', path.join(dir, 'playwright.config.mjs')], { cwd: dir, env: { ...process.env, UND_VAR_PASSWORD: 'correct-horse-demo', ...otpDigits, CI: '1', FORCE_COLOR: '0' } });
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      expect(res.stdout).toMatch(/1 passed/);

      // Without the secret the spec fails fast with a clear message.
      const missing = await run(process.execPath, [cli, 'test', '--config', path.join(dir, 'playwright.config.mjs')], { cwd: dir, env: { ...process.env, UND_VAR_PASSWORD: '', ...otpDigits, CI: '1', FORCE_COLOR: '0' } });
      expect(missing.status).not.toBe(0);
    } finally {
      fs.unlinkSync(path.join(dir, 'node_modules'));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
