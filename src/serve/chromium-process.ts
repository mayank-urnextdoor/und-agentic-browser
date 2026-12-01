/**
 * A managed Chromium process driven over `--remote-debugging-pipe` (file descriptors 3
 * and 4, NUL-delimited JSON). Using the pipe instead of `--remote-debugging-port` means
 * the browser opens no DevTools port at all: the only way in is through our proxy.
 */
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { scrubbedBrowserEnv } from '../net/browser-env.js';

export interface ChromiumLaunchOptions {
  executablePath: string;
  /** Upstream policy proxy, e.g. `http://127.0.0.1:41234`. */
  proxyUrl: string;
  userAgent?: string;
  headless?: boolean;
  args?: string[];
  /**
   * Use Chromium's OS sandbox. Default false, like Playwright (it needs extra privileges
   * in containers and fails on some Windows setups). Enable it where it works.
   */
  sandbox?: boolean;
}

export interface PipeEvents {
  message: [text: string];
  exit: [code: number | null];
}

const BASE_ARGS = [
  '--remote-debugging-pipe',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  // Built-in component extensions (background pages) would be closed by the URL watchdog and
  // respawn in a loop; do not start them at all.
  '--disable-component-extensions-with-background-pages',
  '--disable-sync',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-domain-reliability',
  '--disable-search-engine-choice-screen',
  '--metrics-recording-only',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  '--mute-audio',
  // Keep WebRTC from sending UDP around the proxy.
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
];

export class ChromiumProcess extends EventEmitter<PipeEvents> {
  readonly userDataDir: string;
  private readonly proc: ChildProcess;
  private readonly pipeIn: Writable;
  private readonly pipeOut: Readable;
  private pending = '';
  private exited = false;
  stderrTail = '';

  private constructor(proc: ChildProcess, userDataDir: string) {
    super();
    this.proc = proc;
    this.userDataDir = userDataDir;
    this.pipeIn = proc.stdio[3] as Writable;
    this.pipeOut = proc.stdio[4] as Readable;
    this.pipeOut.on('data', (d: Buffer) => this.onData(d));
    this.pipeIn.on('error', () => undefined);
    this.pipeOut.on('error', () => undefined);
    proc.stderr?.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-4000);
    });
    proc.on('exit', (code) => this.markExited(code));
    // The pipe closing means the browser is gone even if the process handle lingers.
    this.pipeOut.on('close', () => this.markExited(proc.exitCode));
  }

  private markExited(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    // Helper processes can keep inherited pipe handles open; don't let them hold Node.
    for (const s of [this.pipeIn, this.pipeOut, this.proc.stderr]) s?.destroy();
    this.proc.unref();
    this.emit('exit', code);
  }

  static launch(opts: ChromiumLaunchOptions): ChromiumProcess {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), PROFILE_PREFIX));
    // Who uses this profile: lets a later server tell a dead session's profile from a live one.
    fs.writeFileSync(path.join(userDataDir, OWNER_FILE), `${process.pid}\n`, { mode: 0o600 });
    // Downloads are denied over CDP; should one ever slip through, it lands inside the
    // throwaway profile (deleted with the session), never in the server user's folders.
    const downloads = path.join(userDataDir, 'Downloads');
    fs.mkdirSync(path.join(userDataDir, 'Default'), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, 'Default', 'Preferences'),
      JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, savefile: { default_directory: downloads } }),
    );
    const args = [
      ...BASE_ARGS,
      `--user-data-dir=${userDataDir}`,
      `--proxy-server=${opts.proxyUrl}`,
      // Chromium bypasses the proxy for loopback by default; "<-loopback>" removes that rule.
      '--proxy-bypass-list=<-loopback>',
      ...(opts.headless === false ? [] : ['--headless']),
      ...(opts.sandbox ? [] : ['--no-sandbox']),
      ...(opts.userAgent ? [`--user-agent=${opts.userAgent}`] : []),
      ...(opts.args ?? []),
      'about:blank',
    ];
    const proc = spawn(opts.executablePath, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      // Page code runs in this process tree: never hand it our token, vault or API keys.
      env: scrubbedBrowserEnv(),
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const cp = new ChromiumProcess(proc, userDataDir);
    proc.on('error', (err) => {
      cp.stderrTail += `\nspawn error: ${err.message}`;
      cp.markExited(null);
    });
    return cp;
  }

  get isRunning(): boolean {
    return !this.exited;
  }

  private onData(d: Buffer): void {
    let s = this.pending + d.toString('utf8');
    let i: number;
    while ((i = s.indexOf('\0')) >= 0) {
      const msg = s.slice(0, i);
      s = s.slice(i + 1);
      if (msg) this.emit('message', msg);
    }
    this.pending = s;
  }

  send(text: string): void {
    if (this.exited) return;
    this.pipeIn.write(text + '\0');
  }

  /** Close politely (Browser.close), then kill after `graceMs`, then remove the profile. */
  async close(graceMs = 2000): Promise<void> {
    if (!this.exited) {
      const done = new Promise<void>((r) => this.once('exit', () => r()));
      this.send(JSON.stringify({ id: 2_147_483_000, method: 'Browser.close' }));
      const killTimer = setTimeout(() => this.kill(), graceMs);
      // Last resort: stop waiting even if the OS never reports the exit.
      const giveUp = new Promise<void>((r) => setTimeout(r, graceMs + 5000).unref());
      await Promise.race([done, giveUp]);
      clearTimeout(killTimer);
      this.markExited(null);
    }
    // The pipe can close before helper processes finish writing to the profile: make sure the
    // whole tree is gone, then remove the profile (retrying while Windows releases locks).
    await this.killTree();
    await removeDir(this.userDataDir);
  }

  private killTree(): Promise<void> {
    const pid = this.proc.pid;
    if (!pid) return Promise.resolve();
    if (process.platform === 'win32') {
      return new Promise((resolve) => execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    return Promise.resolve();
  }

  /** Kill the browser and its helper processes. */
  kill(): void {
    if (this.exited || !this.proc.pid) return;
    const pid = this.proc.pid;
    if (process.platform === 'win32') {
      // proc.kill() only ends the main process (and is refused on some setups); taskkill /T takes the tree.
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL'); // detached: the browser leads its own process group
    } catch {
      this.proc.kill('SIGKILL');
    }
  }
}

const PROFILE_PREFIX = 'und-serve-profile-';
const OWNER_FILE = '.und-serve-owner';

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove session profiles a killed `und serve` left in the temp directory. A profile is
 * removed only if it is a real directory (not a symlink) owned by this user (POSIX), its
 * owner process (recorded at launch) is gone and it was last touched more than `minAgeMs` ago;
 * profiles without an owner record (older versions) only after `legacyAgeMs`. Files a running
 * browser still holds (Windows) make the removal fail harmlessly. Returns the removed paths.
 */
export function sweepStaleProfiles(opts: { dir?: string; minAgeMs?: number; legacyAgeMs?: number } = {}): string[] {
  const dir = opts.dir ?? os.tmpdir();
  const minAge = opts.minAgeMs ?? 10 * 60_000;
  const legacyAge = opts.legacyAgeMs ?? 24 * 3_600_000;
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith(PROFILE_PREFIX));
  } catch {
    return removed;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  for (const name of names.slice(0, 1000)) {
    const p = path.join(dir, name);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      let owner: number | undefined;
      try {
        owner = Number(fs.readFileSync(path.join(p, OWNER_FILE), 'utf8').trim());
      } catch {
        owner = undefined;
      }
      if (owner === process.pid || (owner !== undefined && processAlive(owner))) continue;
      const age = Date.now() - st.mtimeMs;
      if (age < (owner === undefined ? legacyAge : minAge)) continue;
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch {
      /* in use or already gone */
    }
  }
  return removed;
}

async function removeDir(dir: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      // A dying helper process can still recreate files; check again shortly after.
      await new Promise((r) => setTimeout(r, 250));
      if (!fs.existsSync(dir)) return;
    } catch {
      await new Promise((r) => setTimeout(r, 300)); // Windows keeps files locked briefly after exit
    }
  }
}

/** Send one command over a fresh pipe connection and wait for its result. */
export function pipeCall<T>(cp: ChromiumProcess, method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
  const id = Math.floor(Math.random() * 1e9) + 1_000_000_000;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Chromium did not answer ${method} within ${timeoutMs} ms${cp.stderrTail ? `: ${cp.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
    }, timeoutMs);
    const onMsg = (text: string) => {
      let m: { id?: number; result?: T; error?: { message: string } };
      try {
        m = JSON.parse(text) as typeof m;
      } catch {
        return;
      }
      if (m.id !== id) return;
      cleanup();
      if (m.error) reject(new Error(`${method}: ${m.error.message}`));
      else resolve(m.result as T);
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`Chromium exited before answering ${method}${cp.stderrTail ? `: ${cp.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      cp.off('message', onMsg);
      cp.off('exit', onExit);
    };
    cp.on('message', onMsg);
    cp.on('exit', onExit);
    cp.send(JSON.stringify({ id, method, params }));
  });
}
