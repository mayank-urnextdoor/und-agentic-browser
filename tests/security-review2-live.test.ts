/**
 * Regression tests for the second security review (2026-12), live view:
 *   L3  the live view link is single use and the session cookie is neither the access token
 *       nor sent to other loopback ports' pages (it is scoped to a random path).
 *   L4  the live URL file is created fresh (O_EXCL, no following a planted symlink).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveHub, LiveServer } from '../src/live/index.js';
import { writeLiveUrlFile } from '../src/cli/commands/mcp.js';
import { tmpDir } from './helpers.js';

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      })
      .on('error', reject);
  });
}

describe('L3: live view link and session cookie', () => {
  let hub: LiveHub;
  let live: LiveServer;
  const rotated: string[] = [];
  beforeAll(async () => {
    hub = new LiveHub();
    live = new LiveServer(hub);
    live.onUrl = (u) => rotated.push(u);
    await live.start();
  });
  afterAll(async () => {
    await live.close();
    await hub.close();
  });

  it('a link works once; the next one is fresh; a used link in a browser with a session just continues', async () => {
    const first = live.url;
    const r = await get(first);
    expect(r.status).toBe(303);
    const cookie = r.headers['set-cookie']![0]!.split(';')[0]!;
    expect(live.url).not.toBe(first);
    expect(rotated.at(-1)).toBe(live.url);
    // Replayed from history or a log: refused.
    const again = await get(first);
    expect(again.status).toBe(403);
    expect(again.headers['set-cookie']).toBeUndefined();
    // The same browser opening it again (it has the session): back to the UI, no new session.
    const same = await get(first, { cookie });
    expect(same.status).toBe(303);
    expect(same.headers['set-cookie']).toBeUndefined();
    // The fresh link works.
    expect((await get(live.url)).status).toBe(303);
  });

  it('the cookie is a session id, not the token, and is scoped to the random UI path', async () => {
    const r = await get(live.url);
    const setCookie = r.headers['set-cookie']![0]!;
    const value = setCookie.split(';')[0]!.split('=')[1]!;
    expect(value).not.toBe(live.token);
    expect(setCookie).toContain(`Path=${live.basePath.slice(0, -1)}`);
    expect(live.basePath).toMatch(/^\/s\/[\w-]{20,}\/$/);
    expect(r.headers.location).toBe(live.basePath);
    // The UI and its API work under that path with the cookie.
    const cookie = setCookie.split(';')[0]!;
    const ui = await get(`${live.origin}${live.basePath}`, { cookie });
    expect(ui.status).toBe(200);
    expect(ui.body).toContain('src="assets/app.js"');
    expect((await get(`${live.origin}${live.basePath}api/state`, { cookie })).status).toBe(200);
    // The session cookie is no API token, and the link token is not one either.
    expect((await get(`${live.origin}/api/state`, { authorization: `Bearer ${value}` })).status).toBe(403);
    const link = new URL(live.url).searchParams.get('token')!;
    expect((await get(`${live.origin}/api/state`, { authorization: `Bearer ${link}` })).status).toBe(403);
    expect((await get(`${live.origin}/api/state`, { authorization: `Bearer ${live.token}` })).status).toBe(200);
  });
});

describe('L4: live URL file', () => {
  it('replaces whatever was planted at its path (file or symlink) without writing through it', () => {
    const dir = tmpDir('und-sec2-live-');
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'original');
    const file = path.join(dir, `mcp-${process.pid}.url`);
    try {
      fs.symlinkSync(victim, file);
    } catch {
      fs.writeFileSync(file, 'planted'); // no symlink privilege (Windows): a planted file instead
    }
    const out = writeLiveUrlFile('http://127.0.0.1:1/?token=abc', dir);
    expect(out).toBeDefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('http://127.0.0.1:1/?token=abc\n');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(victim, 'utf8')).toBe('original');
    expect(fs.realpathSync.native(out!)).toBe(fs.realpathSync.native(file));
    // Writing again (link rotation) replaces it.
    writeLiveUrlFile('http://127.0.0.1:1/?token=def', dir);
    expect(fs.readFileSync(file, 'utf8')).toBe('http://127.0.0.1:1/?token=def\n');
  });

  it.skipIf(process.platform === 'win32')('POSIX: refuses a directory that is a symlink, tightens a loose mode', () => {
    const base = tmpDir('und-sec2-live-');
    const real = path.join(base, 'real');
    fs.mkdirSync(real, { mode: 0o777 });
    fs.chmodSync(real, 0o777);
    const link = path.join(base, 'link');
    fs.symlinkSync(real, link);
    expect(writeLiveUrlFile('http://x/', link)).toBeUndefined();
    expect(writeLiveUrlFile('http://x/', real)).toBeDefined();
    expect(fs.statSync(real).mode & 0o077).toBe(0);
  });
});
