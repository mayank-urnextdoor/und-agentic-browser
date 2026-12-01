/**
 * End-to-end packaging check: build, `npm pack`, install the tarball into a fresh temp
 * project, then use it the way a user would (bin, doctor, fetch, library imports).
 *
 * Slow and needs the npm registry (or a warm npm cache) for dependencies, so it only runs
 * when asked: `npm run test:packaging` or UND_PACKAGING_TEST=1.
 */
import { exec, execFile, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VERSION } from '../src/version.js';
import { tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

const enabled = process.env.UND_PACKAGING_TEST === '1' || (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'packaging';
const root = path.join(import.meta.dirname, '..');

describe.skipIf(!enabled)('npm package', () => {
  let work: string;
  let tarball: string;
  let srv: FixtureServer;
  // The fixture server lives in this process: anything that talks to it must not block the event loop.
  const shAsync = async (cmd: string) => (await promisify(exec)(cmd, { cwd: work, encoding: 'utf8', env: { ...process.env, UND_CACHE_DIR: path.join(work, 'cache') } })).stdout;
  const sh = (cmd: string, cwd = work) => execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, UND_CACHE_DIR: path.join(work, 'cache') } });

  beforeAll(async () => {
    work = tmpDir('und-pack-');
    srv = await startServer();
    sh('npm run build', root);
    const out = JSON.parse(sh(`npm pack --json --pack-destination "${work}"`, root)) as { filename: string; files: { path: string }[] }[];
    tarball = path.join(work, out[0]!.filename);
    fs.writeFileSync(path.join(work, 'files.json'), JSON.stringify(out[0]!.files.map((f) => f.path)));
    fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'und-pack-smoke', private: true, type: 'module' }));
    sh(`npm install "${tarball}" --no-audit --no-fund --prefer-offline --loglevel=error`);
  }, 600_000);
  afterAll(async () => {
    await srv?.close();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  });

  it('ships dist, docs and legal files only', () => {
    const files = JSON.parse(fs.readFileSync(path.join(work, 'files.json'), 'utf8')) as string[];
    expect(files).toContain('dist/cli/bin.js');
    expect(files).toContain('dist/index.d.ts');
    expect(files).toContain('dist/identity/index.js');
    expect(files).toContain('dist/serve/index.js');
    expect(files).toContain('dist/mcp/index.js');
    expect(files).toContain('dist/live/index.js');
    expect(files).toContain('LICENSE');
    expect(files.some((f) => f.startsWith('src/') || f.startsWith('tests/') || f.startsWith('bench/'))).toBe(false);
    expect(files.some((f) => /\.env|private-key/.test(f))).toBe(false);
    // No source maps without sources.
    expect(files.some((f) => f.endsWith('.map'))).toBe(false);
  });

  it('require() works from CommonJS (Node >= 22.12 loads the ESM build)', async () => {
    fs.writeFileSync(path.join(work, 'smoke.cjs'), "const u = require('und-agentic-browser'); const a = require('und-agentic-browser/advanced'); console.log(JSON.stringify({ c: typeof u.createBrowser, v: u.VERSION, p: typeof a.PinningProxy }));\n");
    const { stdout } = await promisify(execFile)(process.execPath, ['smoke.cjs'], { cwd: work, encoding: 'utf8' });
    expect(JSON.parse(stdout.trim().split('\n').pop()!)).toEqual({ c: 'function', v: VERSION, p: 'function' });
  });

  it('npx und --version / doctor / fetch', async () => {
    expect(sh('npx und --version').trim()).toBe(VERSION);
    const doctor = sh('npx und doctor');
    expect(doctor).toContain(`und ${VERSION}`);
    expect(doctor).toMatch(/engine lite/);
    const page = await shAsync(`npx und fetch ${srv.url}/static --engine lite --allow-private-network`);
    expect(page).toContain('# Hello fixture');
  });

  it('library imports (main and subpaths) work from the installed package', async () => {
    const script = `
      import { createBrowser, VERSION } from 'und-agentic-browser';
      import { WebBotAuthSigner, userAgentToken } from 'und-agentic-browser/identity';
      import { startServe, FILTERED_METHODS } from 'und-agentic-browser/serve';
      import { createMcpServer } from 'und-agentic-browser/mcp';
      import { LiveHub, Recorder, sensitiveActionGate, approveWithin } from 'und-agentic-browser';
      import { obscuraFactory, ManagedCdpEngine, PinningProxy } from 'und-agentic-browser/advanced';
      const b = await createBrowser({ engine: 'lite', policy: { allowPrivateNetwork: true }, memory: false });
      const p = await b.newPage();
      await p.goto(process.argv[2]);
      const md = await p.markdown();
      await b.close();
      console.log(JSON.stringify({ VERSION, md: md.includes('Hello fixture'), signer: typeof WebBotAuthSigner, ua: userAgentToken(), serve: typeof startServe, denied: FILTERED_METHODS.denied.length > 0, mcp: typeof createMcpServer, more: [obscuraFactory.name, typeof ManagedCdpEngine, typeof LiveHub, typeof Recorder, typeof sensitiveActionGate, typeof approveWithin, typeof PinningProxy].join(',') }));
    `;
    fs.writeFileSync(path.join(work, 'smoke.mjs'), script);
    const { stdout } = await promisify(execFile)(process.execPath, ['smoke.mjs', `${srv.url}/static`], { cwd: work, encoding: 'utf8' });
    const out = JSON.parse(stdout) as Record<string, unknown>;
    expect(out).toMatchObject({ VERSION, md: true, signer: 'function', serve: 'function', denied: true, mcp: 'function', more: 'obscura,function,function,function,function,function,function' });
    expect(String(out.ua)).toContain('und-agentic-browser/');
  });
});
