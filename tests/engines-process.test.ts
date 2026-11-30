/**
 * Managed-engine plumbing: binary lookup, ports, tokens, launch plans, spawn/readiness and
 * process-tree teardown. Offline; uses fake engine binaries (Node scripts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { lightpandaFactory, lightpandaLaunchPlan } from '../src/engines/lightpanda.js';
import { OBSCURA_STRIPPED_ENV, obscuraFactory, obscuraLaunchPlan, obscuraUserAgent } from '../src/engines/obscura.js';
import { binaryVersion, commandFor, freePort, killTree, liveProcessCount, locateBinary, randomToken, spawnServer, waitForReadyFile } from '../src/engines/process.js';
import { detectEngines } from '../src/engines/registry.js';
import { BROWSER_UA_SUFFIX } from '../src/version.js';
import { tmpDir } from './helpers.js';

const dir = tmpDir('und-engines-proc-');
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A fake engine binary: logs its argv/env, then behaves per FAKE_MODE. */
const FAKE = path.join(dir, 'fake-engine.mjs');
fs.writeFileSync(
  FAKE,
  `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, args, token: process.env.OBSCURA_CDP_TOKEN ?? null, stealth: process.env.OBSCURA_STEALTH ?? process.env.obscura_stealth ?? null }) + '\\n');
if (args.includes('--version')) { console.log('fake-engine 9.9.9'); process.exit(0); }
const mode = process.env.FAKE_MODE ?? 'tree';
if (mode === 'exit') { console.error('fatal: cannot bind'); process.exit(3); }
if (mode === 'hang') setInterval(() => {}, 1000);
if (mode === 'tree') {
  const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const rf = args[args.indexOf('--ready-file') + 1];
  setTimeout(() => fs.writeFileSync(rf, JSON.stringify({ pid: process.pid, port: 4321, grandchild: gc.pid })), 150);
  setInterval(() => {}, 1000);
}
`,
);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (fn: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  return fn();
};

describe('binary lookup', () => {
  it('prefers an explicit path and does not fall back when it is missing', () => {
    expect(locateBinary({ name: 'obscura', explicit: FAKE })).toMatchObject({ path: path.resolve(FAKE), source: 'explicit' });
    expect(locateBinary({ name: 'node', explicit: path.join(dir, 'nope.exe') })).toBeUndefined();
  });
  it('searches PATH (with PATHEXT on Windows), then install dirs', () => {
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const exe = path.join(binDir, process.platform === 'win32' ? 'fakepanda.exe' : 'fakepanda');
    fs.writeFileSync(exe, '');
    expect(locateBinary({ name: 'fakepanda', env: { PATH: binDir, PATHEXT: '.EXE' } })).toMatchObject({ path: exe, source: 'PATH' });
    expect(locateBinary({ name: 'fakepanda', env: { PATH: '' }, candidates: [path.join(dir, 'x'), exe] })).toMatchObject({ path: exe, source: 'install-dir' });
    expect(locateBinary({ name: 'fakepanda', env: { PATH: '' }, candidates: [] })).toBeUndefined();
  });
  it('runs JS wrappers under node and reads --version', () => {
    expect(commandFor('/x/engine.mjs', ['serve'])).toEqual({ file: process.execPath, args: ['/x/engine.mjs', 'serve'] });
    expect(commandFor('/x/engine', ['serve'])).toEqual({ file: '/x/engine', args: ['serve'] });
    expect(binaryVersion(FAKE)).toBe('fake-engine 9.9.9');
  });
});

describe('ports and tokens', () => {
  it('hands out free loopback ports and 32-byte random tokens', async () => {
    const a = await freePort();
    expect(a).toBeGreaterThan(0);
    expect(randomToken()).toMatch(/^[0-9a-f]{64}$/);
    expect(randomToken()).not.toBe(randomToken());
  });
  it('parses ready files with JSON or a bare port', async () => {
    const f = path.join(dir, 'ready.txt');
    fs.writeFileSync(f, '5555');
    expect(await waitForReadyFile(f, new AbortController().signal)).toBe(5555);
    fs.writeFileSync(f, JSON.stringify({ host: '127.0.0.1', port: 6666 }));
    expect(await waitForReadyFile(f, new AbortController().signal)).toBe(6666);
  });
});

describe('launch plans', () => {
  it('obscura: random bearer token, OS-picked port, honest UA, no stealth, private network only on request', () => {
    const env = { PATH: 'x', OBSCURA_STEALTH: '1', obscura_profile: 'p', OBSCURA_USER_AGENT: 'Chrome', OBSCURA_ALLOW_PRIVATE_NETWORK: '1', OBSCURA_PROXY: 'http://proxy' };
    const pub = obscuraLaunchPlan('obscura', 'public', 'UA x', env, ['--stealth', '--allow-file-access', '--workers', '1']);
    expect(pub.args.slice(0, 5)).toEqual(['serve', '--host', '127.0.0.1', '--port', '0']);
    expect(pub.args).toContain('--ready-file');
    expect(pub.args).not.toContain('--allow-private-network');
    expect(pub.args.some((a) => /stealth|allow-file-access/.test(a))).toBe(false);
    expect(pub.args).toEqual(expect.arrayContaining(['--user-agent', 'UA x', '--workers', '1']));
    expect(pub.token).toMatch(/^[0-9a-f]{64}$/);
    expect(pub.env.OBSCURA_CDP_TOKEN).toBe(pub.token);
    expect(pub.headers).toEqual({ Authorization: `Bearer ${pub.token}` });
    for (const k of Object.keys(pub.env)) expect(OBSCURA_STRIPPED_ENV.filter((s) => s !== 'OBSCURA_CDP_TOKEN')).not.toContain(k.toUpperCase());
    expect(pub.env.OBSCURA_PROXY).toBe('http://proxy');
    const priv = obscuraLaunchPlan('obscura', 'private', 'UA x', env);
    expect(priv.args).toContain('--allow-private-network');
    expect(priv.token).not.toBe(pub.token);
    expect(priv.readyFile).not.toBe(pub.readyFile);
  });
  it('obscura UA names the engine and our product token, never a desktop browser', () => {
    const ua = obscuraUserAgent('obscura 0.2.7');
    expect(ua).toBe(`Mozilla/5.0 (compatible; Obscura/0.2.7) ${BROWSER_UA_SUFFIX}`);
    expect(ua).not.toMatch(/Chrome|Safari|Windows NT|X11/);
  });
  it('lightpanda: loopback, explicit free port, private networks blocked unless allowed, UA suffix', async () => {
    const pub = await lightpandaLaunchPlan('lightpanda', 'public');
    expect(pub.args).toEqual(['serve', '--host', '127.0.0.1', '--port', String(pub.port), '--user-agent-suffix', BROWSER_UA_SUFFIX, '--block-private-networks']);
    const priv = await lightpandaLaunchPlan('lightpanda', 'private', 9333);
    expect(priv.args).not.toContain('--block-private-networks');
    expect(priv.args).toContain('9333');
  });
});

describe('detection with fake and missing binaries', () => {
  it('reports availability from the binary, not assumptions', async () => {
    expect(await obscuraFactory.detect({ obscuraBinary: FAKE })).toMatchObject({ available: true, detail: expect.stringContaining('fake-engine 9.9.9') });
    expect(await obscuraFactory.detect({ obscuraBinary: path.join(dir, 'missing-obscura') })).toMatchObject({ available: false });
    expect(await lightpandaFactory.detect({ lightpandaBinary: FAKE })).toMatchObject({ available: true, detail: expect.stringContaining('untested live') });
    expect(await lightpandaFactory.detect({ lightpandaBinary: path.join(dir, 'missing-lp') })).toMatchObject({ available: false });
  });
  it('registers obscura and lightpanda with costs between lite and chromium and declared gaps', async () => {
    const list = await detectEngines({ obscuraBinary: FAKE, lightpandaBinary: path.join(dir, 'missing') });
    const names = list.map((e) => e.name);
    expect(names.indexOf('lite')).toBeLessThan(names.indexOf('obscura'));
    expect(names.indexOf('obscura')).toBeLessThan(names.indexOf('lightpanda'));
    expect(names.indexOf('lightpanda')).toBeLessThan(names.indexOf('chromium'));
    const ob = list.find((e) => e.name === 'obscura')!;
    expect(ob).toMatchObject({ available: true, gaps: ['iframes', 'actions', 'file-upload', 'css-hover'] });
    expect(ob.knownGaps?.length).toBeGreaterThan(0);
    expect(list.find((e) => e.name === 'lightpanda')).toMatchObject({ available: false, capabilities: { layout: false, screenshot: false } });
  });
});

describe('spawn, readiness and teardown', () => {
  it('waits for the ready file, then kills the whole process tree', async () => {
    const log = path.join(dir, 'spawn.log');
    const rf = path.join(dir, 'tree.ready');
    const before = liveProcessCount();
    const srv = await spawnServer({ bin: FAKE, args: ['serve', '--ready-file', rf], env: { ...process.env, FAKE_MODE: 'tree', FAKE_LOG: log }, ready: (_c, s) => waitForReadyFile(rf, s) });
    expect(srv.port).toBe(4321);
    expect(liveProcessCount()).toBe(before + 1);
    const { grandchild } = JSON.parse(fs.readFileSync(rf, 'utf8')) as { grandchild: number };
    expect(alive(srv.child.pid!)).toBe(true);
    expect(alive(grandchild)).toBe(true);
    srv.kill();
    expect(await waitFor(() => !alive(srv.child.pid!))).toBe(true);
    expect(await waitFor(() => !alive(grandchild))).toBe(true);
    await srv.exited;
    expect(liveProcessCount()).toBe(before);
    srv.kill(); // idempotent
  });

  it('fails fast with the engine output when it exits before it is ready', async () => {
    await expect(
      spawnServer({ bin: FAKE, args: ['serve'], env: { ...process.env, FAKE_MODE: 'exit' }, ready: (_c, s) => waitForReadyFile(path.join(dir, 'never'), s) }),
    ).rejects.toThrow(/exited before it was ready.*cannot bind/);
  });

  it('times out, and kills, a server that never becomes ready', async () => {
    const before = liveProcessCount();
    const t0 = Date.now();
    await expect(
      spawnServer({ bin: FAKE, args: ['serve'], env: { ...process.env, FAKE_MODE: 'hang' }, timeoutMs: 600, ready: (_c, s) => waitForReadyFile(path.join(dir, 'never2'), s) }),
    ).rejects.toThrow(/not ready after 600 ms/);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(liveProcessCount()).toBe(before);
  });

  it('reports a missing binary as a spawn error', async () => {
    await expect(spawnServer({ bin: path.join(dir, 'does-not-exist-bin'), args: [], ready: () => new Promise(() => undefined) })).rejects.toThrow(/ENOENT|not ready|exited/);
  });

  it('killTree ignores processes that already exited', async () => {
    const srv = await spawnServer({ bin: FAKE, args: ['serve', '--ready-file', path.join(dir, 't2.ready')], env: { ...process.env, FAKE_MODE: 'tree' }, ready: (_c, s) => waitForReadyFile(path.join(dir, 't2.ready'), s) });
    srv.kill();
    await srv.exited;
    expect(() => killTree(srv.child)).not.toThrow();
  });
});
