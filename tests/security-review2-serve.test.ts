/**
 * Regression tests for the second security review (2026-12), `und serve`:
 *   S1  Tracing.* is refused unless --allow-tracing (a trace read back with IO.read contained
 *       the server's Chromium command line: user name, home, profile path, proxy port).
 *   S2  clipboard permissions are never granted (the clipboard is the server machine's).
 *   S4  profiles a killed server left in the temp directory are removed at the next start.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Policy } from '../src/policy/policy.js';
import { filterCommand, startServe } from '../src/serve/index.js';
import type { ServeHandle } from '../src/serve/index.js';
import { sweepStaleProfiles } from '../src/serve/chromium-process.js';
import { hasChromium, tmpDir } from './helpers.js';

const policy = new Policy({});
const f = (method: string, params: Record<string, unknown> = {}, allowTracing = false) => filterCommand({ id: 1, method, params }, policy, { allowTracing });

describe('S1 / S2: CDP filter (unit)', () => {
  it.each(['Tracing.start', 'Tracing.end', 'Tracing.getCategories', 'Tracing.requestMemoryDump'])('%s is refused by default with a clear hint', async (m) => {
    const r = await f(m, { transferMode: 'ReturnAsStream' });
    expect(r.action).toBe('reject');
    expect(r.action === 'reject' && r.reason).toMatch(/--allow-tracing/);
    expect(r.action === 'reject' && r.reason).toMatch(/command line/);
  });

  it('Tracing is forwarded with allowTracing', async () => {
    expect((await f('Tracing.start', {}, true)).action).toBe('forward');
  });

  it('clipboard permissions are stripped from grantPermissions; setPermission refuses granting them', async () => {
    const r = await f('Browser.grantPermissions', { permissions: ['geolocation', 'clipboardReadWrite', 'clipboardSanitizedWrite'] });
    expect(r).toMatchObject({ action: 'forward', message: { params: { permissions: ['geolocation'] } } });
    expect((await f('Browser.grantPermissions', { permissions: ['geolocation'] })).action).toBe('forward');
    expect((await f('Browser.setPermission', { permission: { name: 'clipboard-read' }, setting: 'granted' })).action).toBe('reject');
    expect((await f('Browser.setPermission', { permission: { name: 'clipboard-write' }, setting: 'granted' })).action).toBe('reject');
    expect((await f('Browser.setPermission', { permission: { name: 'clipboard-read' }, setting: 'denied' })).action).toBe('forward');
    expect((await f('Browser.setPermission', { permission: { name: 'geolocation' }, setting: 'granted' })).action).toBe('forward');
  });
});

describe.skipIf(!hasChromium)('S1: und serve end to end', () => {
  let srv: ServeHandle;
  beforeAll(async () => {
    srv = await startServe({ port: 0 });
  }, 60_000);
  afterAll(async () => {
    await srv.close();
  });

  it('Puppeteer page.tracing.start is refused with the --allow-tracing hint; the page still works', { timeout: 120_000 }, async () => {
    const b = await puppeteer.connect({ browserWSEndpoint: srv.wsEndpoint, protocolTimeout: 30_000 });
    try {
      const page = await b.newPage();
      await expect(page.tracing.start()).rejects.toThrow(/--allow-tracing/);
      expect(await page.evaluate(() => 1 + 1)).toBe(2);
      // clipboard grant: no error for the client, but the page never gets the permission
      await b.defaultBrowserContext().overridePermissions('https://example.com', ['clipboard-read', 'geolocation']);
    } finally {
      await b.disconnect();
    }
  });
});

describe('S4: stale serve profiles', () => {
  it('removes dead sessions’ profiles, keeps live ones, recent ones and foreign entries', () => {
    const dir = tmpDir('und-sec2-sweep-');
    const mk = (name: string, owner: number | undefined, ageMs: number) => {
      const p = path.join(dir, name);
      fs.mkdirSync(path.join(p, 'Default'), { recursive: true });
      if (owner !== undefined) fs.writeFileSync(path.join(p, '.und-serve-owner'), `${owner}\n`);
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(p, t, t);
      return p;
    };
    const deadPid = 2_000_000_000; // far above any real pid
    const dead = mk('und-serve-profile-dead', deadPid, 3_600_000);
    const live = mk('und-serve-profile-live', process.pid, 3_600_000);
    const fresh = mk('und-serve-profile-fresh', deadPid, 1000);
    const legacyOld = mk('und-serve-profile-legacy', undefined, 48 * 3_600_000);
    const legacyNew = mk('und-serve-profile-legacy2', undefined, 3_600_000);
    const other = mk('something-else', deadPid, 48 * 3_600_000);
    const removed = sweepStaleProfiles({ dir });
    expect(removed.sort()).toEqual([dead, legacyOld].sort());
    for (const p of [live, fresh, legacyNew, other]) expect(fs.existsSync(p)).toBe(true);
    expect(fs.existsSync(dead)).toBe(false);
  });

  it('a profile created by this server records its owner', async () => {
    if (!hasChromium) return;
    const { ChromiumProcess } = await import('../src/serve/chromium-process.js');
    const { chromium } = await import('playwright-core');
    const cp = ChromiumProcess.launch({ executablePath: process.env.UND_CHROMIUM_EXECUTABLE ?? chromium.executablePath(), proxyUrl: 'http://127.0.0.1:9' });
    try {
      expect(fs.readFileSync(path.join(cp.userDataDir, '.und-serve-owner'), 'utf8').trim()).toBe(String(process.pid));
      expect(path.dirname(cp.userDataDir)).toBe(os.tmpdir());
    } finally {
      await cp.close(0);
    }
  }, 60_000);
});
