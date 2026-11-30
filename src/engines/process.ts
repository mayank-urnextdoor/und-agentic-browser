/**
 * Child-process plumbing for managed engines (Obscura, Lightpanda, ...): locate a binary,
 * pick a free loopback port, spawn a CDP server, wait until it answers, and kill the whole
 * process tree on close, on crash and when Node exits. Windows-safe (taskkill /T).
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { scrubbedBrowserEnv } from '../net/browser-env.js';

// ------------------------------------------------------------------ binary lookup

export interface BinarySpec {
  /** Executable base name without extension, e.g. `obscura`. */
  name: string;
  /** Explicit path (env override or config). Wins when set; not found → no fallback. */
  explicit?: string;
  /** Extra absolute candidate paths (common install dirs). */
  candidates?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface BinaryLocation {
  path: string;
  /** Where it was found: 'explicit' | 'PATH' | 'install-dir'. */
  source: 'explicit' | 'PATH' | 'install-dir';
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Executable names to try for `name` on this platform (PATHEXT on Windows). */
export function executableNames(name: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform !== 'win32' || path.extname(name)) return [name];
  const exts = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  return exts.map((e) => name + e.toLowerCase());
}

/** Search PATH for an executable. */
export function whichSync(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const n of executableNames(name, process.platform, env)) {
      const p = path.join(dir.replace(/^"|"$/g, ''), n);
      if (isFile(p)) return p;
    }
  }
  return undefined;
}

/** Find a binary: explicit path, then PATH, then common install directories. */
export function locateBinary(spec: BinarySpec): BinaryLocation | undefined {
  const env = spec.env ?? process.env;
  if (spec.explicit) return isFile(spec.explicit) ? { path: path.resolve(spec.explicit), source: 'explicit' } : undefined;
  const onPath = whichSync(spec.name, env);
  if (onPath) return { path: onPath, source: 'PATH' };
  for (const c of spec.candidates ?? []) if (isFile(c)) return { path: c, source: 'install-dir' };
  return undefined;
}

/** Common per-user and system install directories for a CLI browser. */
export function commonInstallDirs(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const out: string[] = [];
  if (process.platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    out.push(path.join(local, 'Programs', name, exe), path.join(local, name, exe));
    if (env.ProgramFiles) out.push(path.join(env.ProgramFiles, name, exe));
  } else {
    out.push(path.join(home, '.local', 'bin', exe), path.join(home, '.cargo', 'bin', exe), path.join('/usr/local/bin', exe), path.join('/opt/homebrew/bin', exe), path.join('/opt', name, exe));
  }
  return out;
}

/**
 * Command line for a binary. JavaScript files (`.js`, `.mjs`, `.cjs`) run under the current
 * Node, so a wrapper script can stand in for an engine binary (tests, custom launchers).
 */
export function commandFor(bin: string, args: string[]): { file: string; args: string[] } {
  return /\.[cm]?js$/i.test(bin) ? { file: process.execPath, args: [bin, ...args] } : { file: bin, args };
}

/** Run `<bin> --version` (or `args`), cached per path+mtime+args. */
const versionCache = new Map<string, string | null>();
export function binaryVersion(bin: string, args: string[] = ['--version'], timeoutMs = 10_000): string | undefined {
  let key = `${bin}|${args.join(' ')}`;
  try {
    key = `${key}@${fs.statSync(bin).mtimeMs}`;
  } catch {
    /* ignore */
  }
  if (versionCache.has(key)) return versionCache.get(key) ?? undefined;
  const cmd = commandFor(bin, args);
  const r = spawnSync(cmd.file, cmd.args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  const v = r.status === 0 ? (r.stdout || r.stderr).trim().split('\n')[0]!.trim() : null;
  versionCache.set(key, v);
  return v ?? undefined;
}

// ------------------------------------------------------------------ ports and tokens

/** Ask the OS for a free loopback TCP port. */
export function freePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** Random bearer token (hex, 64 chars = 32 random bytes). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

// ------------------------------------------------------------------ tree kill + exit hooks

const live = new Set<ChildProcess>();
let hooksInstalled = false;

/** Kill a child and all its descendants. Synchronous; safe to call twice. */
export function killTree(child: ChildProcess): void {
  live.delete(child);
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
    } else {
      // Spawned detached → own process group; kill the group.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    /* already gone */
  }
}

/**
 * Kill a process we did not spawn ourselves (e.g. the Chromium that Playwright launched) and,
 * on Windows, its descendants. Elsewhere Chromium's helpers exit with their browser process.
 * Asynchronous and best effort: resolves once the kill was issued.
 */
export function killPid(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, () => resolve());
      return;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    resolve();
  });
}

function killAll(): void {
  for (const c of [...live]) killTree(c);
}

function installExitHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on('exit', killAll);
  // Only take over signals nobody else handles, then re-raise so the default action runs.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    if (process.listenerCount(sig) > 0) continue;
    const handler = () => {
      killAll();
      process.removeListener(sig, handler);
      process.kill(process.pid, sig);
    };
    process.on(sig, handler);
  }
}

/** Number of managed child processes still alive (for tests and `und doctor`). */
export function liveProcessCount(): number {
  return live.size;
}

// ------------------------------------------------------------------ spawn + readiness

export interface SpawnServerOptions {
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Resolves with the port once the server is ready; rejects on timeout. */
  ready: (child: ChildProcess, signal: AbortSignal) => Promise<number>;
  timeoutMs?: number;
}

export interface ManagedServer {
  child: ChildProcess;
  port: number;
  /** Last lines of stderr/stdout (for error messages). */
  output(): string;
  /** Resolves when the process exits (crash or kill). */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  kill(): void;
}

/** Spawn a server process and wait until `ready` says it accepts connections. */
export async function spawnServer(o: SpawnServerOptions): Promise<ManagedServer> {
  installExitHooks();
  const cmd = commandFor(o.bin, o.args);
  const child = spawn(cmd.file, cmd.args, {
    // Browsers run untrusted page code: never hand them und secrets or API credentials
    // (the engine's own OBSCURA_* / LIGHTPANDA_* settings, e.g. its CDP token, are kept).
    env: { ...scrubbedBrowserEnv(o.env ?? process.env), ...Object.fromEntries(Object.entries(o.env ?? {}).filter(([k]) => /^(OBSCURA|LIGHTPANDA)_/i.test(k))) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  live.add(child);
  let tail = '';
  const keep = (d: Buffer) => {
    tail = (tail + d.toString('utf8')).slice(-4000);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      live.delete(child);
      resolve({ code, signal });
    });
    child.once('error', () => {
      live.delete(child);
      resolve({ code: -1, signal: null });
    });
  });
  const spawnError = new Promise<never>((_, reject) => child.once('error', (e) => reject(e)));
  const ac = new AbortController();
  const timeoutMs = o.timeoutMs ?? 20_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    const port = await Promise.race([
      o.ready(child, ac.signal),
      spawnError,
      exited.then(({ code, signal }) => {
        throw new Error(`exited before it was ready (code ${code ?? signal})${tail ? `: ${tail.trim().split('\n').slice(-3).join(' | ')}` : ''}`);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`not ready after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    return { child, port, exited, output: () => tail, kill: () => killTree(child) };
  } catch (err) {
    killTree(child);
    throw err;
  } finally {
    ac.abort();
    if (timer) clearTimeout(timer);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

/** Poll `http://host:port/json/version` until it answers 200. */
export async function waitForCdpHttp(host: string, port: number, signal: AbortSignal, headers: Record<string, string> = {}): Promise<number> {
  while (!signal.aborted) {
    try {
      const res = await fetch(`http://${host}:${port}/json/version`, { headers, signal: AbortSignal.timeout(1000) });
      await res.body?.cancel();
      if (res.ok) return port;
    } catch {
      /* not up yet */
    }
    await sleep(50, signal);
  }
  throw new Error('aborted');
}

/** Poll a ready file (JSON `{ port }` or a bare port number) written by the server. */
export async function waitForReadyFile(file: string, signal: AbortSignal): Promise<number> {
  while (!signal.aborted) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw) {
        const port = /^\d+$/.test(raw) ? Number(raw) : Number((JSON.parse(raw) as { port?: number }).port);
        if (Number.isInteger(port) && port > 0) return port;
      }
    } catch {
      /* not written yet / partial */
    }
    await sleep(25, signal);
  }
  throw new Error('aborted');
}
