/**
 * Managed CDP engines: und spawns the browser binary itself (Obscura, Lightpanda, ...),
 * connects through the same Playwright `connectOverCDP` path as the generic `cdp` engine,
 * and owns the process lifecycle.
 *
 * Pool model
 * - One *instance* = one engine process + one CDP connection (or one connection per session
 *   for engines that only handle a single browser context per connection).
 * - Instances are grouped by network mode: `public` (engine's own private-network block on)
 *   and `private` (only for sessions whose Policy allows private networks). A session never
 *   runs in a process that is more permissive than its own policy.
 * - Up to `pool.size` instances per mode. Sessions go to the least-loaded live instance;
 *   a new instance is spawned while all are at `pool.maxSessionsPerProcess`.
 * - Idle instances are kept warm for `pool.idleMs`, then killed (process tree).
 * - Every session gets a fresh browser context (own cookies, storage, cache): no bleed.
 * - Crash recovery: an exited/disconnected instance is dropped; the next session respawns.
 */
import type { Browser } from 'playwright-core';
import { chromium } from 'playwright-core';
import type { ChildProcess } from 'node:child_process';
import { readEnvConfig } from '../config.js';
import { EngineUnavailableError } from '../errors.js';
import { PlaywrightSession } from './chromium.js';
import type { PlaywrightQuirks } from './chromium.js';
import type { BinaryLocation, ManagedServer } from './process.js';
import { binaryVersion, spawnServer } from './process.js';
import type { Engine, EngineCapabilities, EngineConfig, EngineLaunchOptions, EnginePoolConfig, Session, SessionOptions } from './types.js';

export type NetworkMode = 'public' | 'private';

export interface LaunchPlan {
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Resolve with the port once the server accepts CDP connections. */
  ready: (child: ChildProcess, signal: AbortSignal) => Promise<number>;
  /** Headers for the CDP connection (e.g. bearer token). */
  headers?: Record<string, string>;
  /** Called after the process exited (remove temp files...). */
  cleanup?: () => void;
}

export interface ManagedEngineSpec {
  name: string;
  cost: number;
  capabilities: EngineCapabilities;
  /** Locate the binary for this config (explicit path / env / PATH / install dirs). */
  locate(config: EngineConfig): BinaryLocation | undefined;
  /** How to start one server process. */
  plan(bin: string, mode: NetworkMode, userAgent: string): Promise<LaunchPlan> | LaunchPlan;
  /** User-Agent for contexts. `undefined` = probe the engine's native UA (already honest). */
  userAgent(version: string | undefined): string | undefined;
  quirks?: Omit<PlaywrightQuirks, 'onClose'>;
  /** Open a separate CDP connection per session (engines with one context per connection). */
  connectionPerSession?: boolean;
  /** Spawn retries (e.g. when a picked port was taken in between). Default 2. */
  spawnAttempts?: number;
}

export const DEFAULT_POOL: Required<EnginePoolConfig> = { size: 1, idleMs: 30_000, maxSessionsPerProcess: 16 };

/** Pool settings: explicit config, then env (UND_POOL_SIZE, UND_POOL_IDLE_MS), then defaults. */
export function resolvePool(config: EngineConfig = {}, env: NodeJS.ProcessEnv = process.env): Required<EnginePoolConfig> {
  const e = readEnvConfig(env);
  const pick = (v: number | undefined, d: number, min: number) => (v !== undefined && Number.isFinite(v) && v >= min ? Math.floor(v) : d);
  return {
    size: pick(config.pool?.size ?? e.poolSize, DEFAULT_POOL.size, 1),
    idleMs: pick(config.pool?.idleMs ?? e.poolIdleMs, DEFAULT_POOL.idleMs, 0),
    maxSessionsPerProcess: pick(config.pool?.maxSessionsPerProcess, DEFAULT_POOL.maxSessionsPerProcess, 1),
  };
}

/** One engine process and its CDP connection. */
class Instance {
  readonly id: number;
  readonly mode: NetworkMode;
  readonly server: ManagedServer;
  readonly endpoint: string;
  readonly headers: Record<string, string>;
  browser: Browser | undefined;
  ua = '';
  sessions = 0;
  dead = false;
  idleTimer: NodeJS.Timeout | undefined;

  constructor(id: number, mode: NetworkMode, server: ManagedServer, headers: Record<string, string>) {
    this.id = id;
    this.mode = mode;
    this.server = server;
    this.endpoint = `http://127.0.0.1:${server.port}`;
    this.headers = headers;
  }

  connect(): Promise<Browser> {
    return chromium.connectOverCDP(this.endpoint, { headers: this.headers, timeout: 15_000 });
  }

  async destroy(): Promise<void> {
    this.dead = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const b = this.browser;
    this.browser = undefined;
    // Disconnect first (bounded), then kill the tree regardless.
    if (b) await Promise.race([b.close().catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
    this.server.kill();
  }
}

export interface PoolStats {
  instances: { id: number; mode: NetworkMode; pid: number | undefined; port: number; sessions: number; dead: boolean }[];
  spawned: number;
  crashed: number;
}

export class ManagedCdpEngine implements Engine {
  readonly name: string;
  readonly cost: number;
  readonly capabilities: EngineCapabilities;
  readonly pool: Required<EnginePoolConfig>;
  private readonly spec: ManagedEngineSpec;
  private readonly config: EngineConfig;
  private bin: BinaryLocation | undefined;
  private version: string | undefined;
  private readonly instances: Instance[] = [];
  private readonly spawning = new Map<NetworkMode, Promise<Instance>>();
  private nextId = 1;
  private spawned = 0;
  private crashed = 0;
  private closed = false;

  constructor(spec: ManagedEngineSpec, config: EngineConfig = {}) {
    this.spec = spec;
    this.name = spec.name;
    this.cost = spec.cost;
    this.capabilities = spec.capabilities;
    this.config = config;
    this.pool = resolvePool(config);
  }

  /** Locate the binary (cheap). Processes start lazily per network mode, or via `prewarm`. */
  async launch(opts: EngineLaunchOptions = {}): Promise<void> {
    void opts;
    this.closed = false;
    if (this.bin) return;
    const bin = this.spec.locate(this.config);
    if (!bin) throw new EngineUnavailableError(this.name, `${this.name} binary not found`);
    this.bin = bin;
    this.version = binaryVersion(bin.path);
  }

  /** Start a process now so the first session does not pay the startup cost. */
  async prewarm(mode: NetworkMode = 'public'): Promise<void> {
    await this.launch();
    if (!this.live(mode).length) await this.spawn(mode);
  }

  stats(): PoolStats {
    return {
      instances: this.instances.map((i) => ({ id: i.id, mode: i.mode, pid: i.server.child.pid, port: i.server.port, sessions: i.sessions, dead: i.dead })),
      spawned: this.spawned,
      crashed: this.crashed,
    };
  }

  private live(mode: NetworkMode): Instance[] {
    return this.instances.filter((i) => i.mode === mode && !i.dead);
  }

  private drop(inst: Instance): void {
    const i = this.instances.indexOf(inst);
    if (i >= 0) this.instances.splice(i, 1);
  }

  private async spawn(mode: NetworkMode): Promise<Instance> {
    const pending = this.spawning.get(mode);
    if (pending) return pending;
    const p = this.doSpawn(mode).finally(() => this.spawning.delete(mode));
    this.spawning.set(mode, p);
    return p;
  }

  private async doSpawn(mode: NetworkMode): Promise<Instance> {
    await this.launch();
    const bin = this.bin!.path;
    const ua = this.spec.userAgent(this.version);
    const attempts = this.spec.spawnAttempts ?? 2;
    let lastErr: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const plan = await this.spec.plan(bin, mode, ua ?? '');
      let server: ManagedServer;
      try {
        server = await spawnServer({ bin, args: plan.args, env: plan.env, ready: plan.ready, timeoutMs: 20_000 });
      } catch (err) {
        plan.cleanup?.();
        lastErr = err;
        continue;
      }
      const inst = new Instance(this.nextId++, mode, server, plan.headers ?? {});
      void server.exited.then(() => {
        plan.cleanup?.();
        if (!inst.dead) this.crashed++;
        inst.dead = true;
        this.drop(inst);
      });
      try {
        if (!this.spec.connectionPerSession) {
          inst.browser = await inst.connect();
          inst.browser.on('disconnected', () => {
            // Unexpected disconnect (we did not destroy it first): a crash. The CDP socket
            // often closes before the process exit is observed, so count it here.
            if (inst.dead) return;
            this.crashed++;
            void inst.destroy().then(() => this.drop(inst));
          });
          inst.ua = ua ?? (await nativeUserAgent(inst.browser));
        } else if (ua) {
          inst.ua = ua;
        } else {
          const b = await inst.connect();
          inst.ua = await nativeUserAgent(b).finally(() => b.close().catch(() => undefined));
        }
      } catch (err) {
        await inst.destroy();
        lastErr = err;
        continue;
      }
      if (this.closed) {
        await inst.destroy();
        throw new EngineUnavailableError(this.name, `${this.name} engine was closed`);
      }
      this.spawned++;
      this.instances.push(inst);
      this.scheduleIdle(inst);
      return inst;
    }
    const msg = (lastErr as Error | undefined)?.message?.split('\n')[0] ?? 'unknown error';
    throw new EngineUnavailableError(this.name, `could not start ${this.name}: ${msg}`, { cause: lastErr });
  }

  /** Pick (or spawn) the instance for a new session. */
  private async acquire(mode: NetworkMode): Promise<Instance> {
    const live = this.live(mode).sort((a, b) => a.sessions - b.sessions);
    const best = live[0];
    if (best && (best.sessions < this.pool.maxSessionsPerProcess || live.length >= this.pool.size)) return best;
    if (best && this.spawning.has(mode)) return best;
    return this.spawn(mode);
  }

  private scheduleIdle(inst: Instance): void {
    if (inst.idleTimer) clearTimeout(inst.idleTimer);
    inst.idleTimer = undefined;
    if (inst.sessions > 0 || inst.dead) return;
    inst.idleTimer = setTimeout(() => {
      if (inst.sessions === 0 && !inst.dead) void inst.destroy().then(() => this.drop(inst));
    }, this.pool.idleMs);
    inst.idleTimer.unref();
  }

  async newSession(opts: SessionOptions): Promise<Session> {
    await this.launch();
    const mode: NetworkMode = opts.policy.allowPrivateNetwork ? 'private' : 'public';
    let lastErr: unknown;
    // Second try covers an instance that died between pick and use (crash recovery).
    for (let attempt = 0; attempt < 2; attempt++) {
      const inst = await this.acquire(mode);
      inst.sessions++;
      if (inst.idleTimer) clearTimeout(inst.idleTimer);
      let ownBrowser: Browser | undefined;
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        inst.sessions--;
        if (ownBrowser) await ownBrowser.close().catch(() => undefined);
        this.scheduleIdle(inst);
      };
      try {
        const browser = this.spec.connectionPerSession ? (ownBrowser = await inst.connect()) : inst.browser;
        if (!browser || inst.dead) throw new Error(`${this.name} process ${inst.id} is gone`);
        return await PlaywrightSession.create(this.name, this.capabilities, browser, inst.ua, opts, { ...this.spec.quirks, onClose: release, pinDns: false });
      } catch (err) {
        await release();
        lastErr = err;
        if (!inst.dead && inst.server.child.exitCode === null && inst.browser?.isConnected() !== false) break;
        this.drop(inst);
      }
    }
    if (lastErr instanceof EngineUnavailableError) throw lastErr;
    throw new EngineUnavailableError(this.name, `${this.name} session failed: ${(lastErr as Error)?.message?.split('\n')[0]}`, { cause: lastErr });
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = this.instances.splice(0);
    await Promise.all(all.map((i) => i.destroy()));
  }
}

async function nativeUserAgent(browser: Browser): Promise<string> {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage();
    return (await p.evaluate('navigator.userAgent')) as string;
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
