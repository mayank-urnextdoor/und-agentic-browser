/**
 * ManagedCdpEngine pool: warm reuse, per-session isolation, idle teardown, crash recovery,
 * network-mode separation and concurrency. The "engine binary" is a fake Node script that
 * starts Playwright's Chromium with remote debugging and writes a ready file the way
 * `obscura serve --ready-file` does (or waits on `--port` like lightpanda), so these tests
 * need Chromium but no Obscura/Lightpanda install.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lightpandaSpec } from '../src/engines/lightpanda.js';
import { ManagedCdpEngine, resolvePool } from '../src/engines/managed.js';
import { obscuraSpec } from '../src/engines/obscura.js';
import { Policy } from '../src/policy/policy.js';
import { hasChromium, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

const dir = tmpDir('und-engines-pool-');
const LOG = path.join(dir, 'spawns.log');
const FAKE = path.join(dir, 'fake-cdp-engine.mjs');
fs.writeFileSync(
  FAKE,
  `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('fake-cdp 1.0.0'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, args, hasToken: !!process.env.OBSCURA_CDP_TOKEN }) + '\\n');
const rfIdx = args.indexOf('--ready-file');
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? args[portIdx + 1] : '0';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'und-fake-cdp-'));
const c = spawn(process.env.FAKE_CHROME, ['--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, '--no-first-run', '--no-default-browser-check', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
c.stderr.on('data', (d) => {
  const m = /DevTools listening on ws:\\/\\/[^:]+:(\\d+)\\//.exec(String(d));
  if (m && rfIdx >= 0) fs.writeFileSync(args[rfIdx + 1], JSON.stringify({ port: Number(m[1]) }));
});
c.on('exit', () => process.exit(1));
setInterval(() => {}, 1000);
`,
);

const spawnLog = (): { pid: number; args: string[]; hasToken: boolean }[] =>
  fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number; args: string[]; hasToken: boolean }) : [];

let srv: FixtureServer;
const priv = new Policy({ allowPrivateNetwork: true });

beforeAll(async () => {
  if (hasChromium) process.env.FAKE_CHROME = process.env.UND_CHROMIUM_EXECUTABLE ?? chromium.executablePath();
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const fakeObscura = (pool = {}) => new ManagedCdpEngine(obscuraSpec, { obscuraBinary: FAKE, pool });
const waitFor = async (fn: () => boolean, ms = 8000) => {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  return fn();
};

describe('pool settings', () => {
  it('resolves explicit config, then env, then defaults', () => {
    expect(resolvePool({}, {})).toEqual({ size: 1, idleMs: 30_000, maxSessionsPerProcess: 16 });
    expect(resolvePool({}, { UND_POOL_SIZE: '3', UND_POOL_IDLE_MS: '500' })).toMatchObject({ size: 3, idleMs: 500 });
    expect(resolvePool({ pool: { size: 2, idleMs: 0, maxSessionsPerProcess: 4 } }, { UND_POOL_SIZE: '3' })).toEqual({ size: 2, idleMs: 0, maxSessionsPerProcess: 4 });
    expect(resolvePool({ pool: { size: 0 } }, { UND_POOL_SIZE: 'x' })).toMatchObject({ size: 1 });
  });
  it('reports a missing binary as unavailable', async () => {
    const e = new ManagedCdpEngine(obscuraSpec, { obscuraBinary: path.join(dir, 'missing') });
    await expect(e.launch()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(e.newSession({ policy: priv })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  });
});

// Each test spawns real browser processes; allow for slow CI machines.
describe.skipIf(!hasChromium)('managed CDP engine pool (fake binary over Chromium)', { timeout: 120_000 }, () => {
  it('keeps one process warm and reuses it across sessions', async () => {
    const e = fakeObscura();
    const before = spawnLog().length;
    for (let i = 0; i < 3; i++) {
      const s = await e.newSession({ policy: priv });
      const r = await s.goto(`${srv.url}/static`);
      expect(r.status).toBe(200);
      await s.close();
    }
    expect(e.stats()).toMatchObject({ spawned: 1, crashed: 0 });
    expect(e.stats().instances).toHaveLength(1);
    expect(e.stats().instances[0]).toMatchObject({ sessions: 0, mode: 'private' });
    const launched = spawnLog().slice(before);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.hasToken).toBe(true);
    expect(launched[0]!.args).toContain('--allow-private-network');
    await e.close();
    expect(e.stats().instances).toHaveLength(0);
  });

  it('isolates cookies and storage between sessions on the same process', async () => {
    const e = fakeObscura();
    const a = await e.newSession({ policy: priv });
    const b = await e.newSession({ policy: priv });
    expect(e.stats().spawned).toBe(1);
    await a.goto(`${srv.url}/set-cookie`);
    await a.evaluate('localStorage.setItem("secret", "A-only")');
    expect((await a.cookies()).map((c) => c.name)).toContain('sid');
    await b.goto(`${srv.url}/echo-cookie`);
    expect(await b.cookies()).toEqual([]);
    expect(await b.text()).toContain('cookie=');
    expect(await b.text()).not.toContain('sid=abc123');
    expect(await b.evaluate('localStorage.getItem("secret")')).toBeNull();
    // A new session after A closes does not inherit A's state either.
    await a.close();
    const c = await e.newSession({ policy: priv });
    await c.goto(`${srv.url}/echo-cookie`);
    expect(await c.text()).not.toContain('sid=abc123');
    await b.close();
    await c.close();
    await e.close();
  });

  it('separates network modes: a strict policy never shares a private-network process', async () => {
    const e = fakeObscura();
    const before = spawnLog().length;
    const s1 = await e.newSession({ policy: new Policy({}) });
    const s2 = await e.newSession({ policy: priv });
    const modes = e.stats().instances.map((i) => i.mode).sort();
    expect(modes).toEqual(['private', 'public']);
    const launched = spawnLog().slice(before);
    expect(launched.filter((l) => l.args.includes('--allow-private-network'))).toHaveLength(1);
    // Our own policy still blocks private targets in the strict session.
    await expect(s1.goto(`${srv.url}/static`)).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });
    await s1.close();
    await s2.close();
    await e.close();
  });

  it('kills idle processes after idleMs', async () => {
    const e = fakeObscura({ idleMs: 300 });
    const s = await e.newSession({ policy: priv });
    const pid = e.stats().instances[0]!.pid!;
    await s.close();
    expect(await waitFor(() => e.stats().instances.length === 0)).toBe(true);
    expect(
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }),
    ).toBe(true);
    // Next session starts a fresh process.
    const s2 = await e.newSession({ policy: priv });
    expect(e.stats().spawned).toBe(2);
    await s2.close();
    await e.close();
  });

  it('recovers from an engine crash: the next session respawns', async () => {
    const e = fakeObscura();
    const s = await e.newSession({ policy: priv });
    await s.goto(`${srv.url}/static`);
    const pid = e.stats().instances[0]!.pid!;
    // Simulate a crash: kill the engine process tree behind the pool's back.
    const { spawnSync } = await import('node:child_process');
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
    expect(await waitFor(() => e.stats().instances.length === 0)).toBe(true);
    expect(e.stats().crashed).toBe(1);
    await expect(s.goto(`${srv.url}/static`)).rejects.toThrow();
    await s.close();
    const s2 = await e.newSession({ policy: priv });
    expect((await s2.goto(`${srv.url}/static`)).status).toBe(200);
    expect(e.stats()).toMatchObject({ spawned: 2, crashed: 1 });
    await s2.close();
    await e.close();
  });

  it('serves concurrent sessions and grows the pool up to size', async () => {
    const e = fakeObscura({ size: 2, maxSessionsPerProcess: 2 });
    const sessions = await Promise.all(Array.from({ length: 4 }, () => e.newSession({ policy: priv })));
    const results = await Promise.all(sessions.map((s, i) => s.goto(`${srv.url}/static?i=${i}`)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(e.stats().instances.length).toBeLessThanOrEqual(2);
    expect(e.stats().instances.reduce((a, i) => a + i.sessions, 0)).toBe(4);
    await Promise.all(sessions.map((s) => s.close()));
    await e.close();
  });

  it('lightpanda spec: explicit port, one connection per session, readiness via /json/version', async () => {
    const e = new ManagedCdpEngine(lightpandaSpec, { lightpandaBinary: FAKE });
    const before = spawnLog().length;
    const a = await e.newSession({ policy: new Policy({ allowPrivateNetwork: true }) });
    const b = await e.newSession({ policy: new Policy({ allowPrivateNetwork: true }) });
    await a.goto(`${srv.url}/set-cookie`);
    await b.goto(`${srv.url}/echo-cookie`);
    expect(await b.text()).not.toContain('sid=abc123');
    const launched = spawnLog().slice(before);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.args).toEqual(expect.arrayContaining(['serve', '--host', '127.0.0.1', '--port']));
    expect(launched[0]!.args).not.toContain('--block-private-networks');
    expect(a.capabilities).toMatchObject({ js: true, layout: false, screenshot: false });
    await a.close();
    await b.close();
    await e.close();
  });
});
