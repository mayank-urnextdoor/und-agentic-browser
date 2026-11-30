import os from 'node:os';
import path from 'node:path';

/** Platform-appropriate cache directory (overridable with UND_CACHE_DIR). */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.UND_CACHE_DIR) return env.UND_CACHE_DIR;
  const home = os.homedir();
  switch (process.platform) {
    case 'win32':
      return path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'und', 'cache');
    case 'darwin':
      return path.join(home, 'Library', 'Caches', 'und');
    default:
      return path.join(env.XDG_CACHE_HOME ?? path.join(home, '.cache'), 'und');
  }
}

/** Settings read from the environment. Flags and explicit options always win. */
export interface EnvConfig {
  engine?: string;
  cacheDir: string;
  allowPrivateNetwork: boolean;
  cdpEndpoint?: string;
  chromiumExecutable?: string;
  auditLog?: string;
  headless: boolean;
  obscuraBinary?: string;
  lightpandaBinary?: string;
  poolSize?: number;
  poolIdleMs?: number;
  /** Engines to treat as unavailable (UND_DISABLE_ENGINES=obscura,lightpanda). */
  disabledEngines: string[];
}

function int(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function truthy(v: string | undefined): boolean {
  return v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());
}

export function readEnvConfig(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  return {
    engine: env.UND_ENGINE || undefined,
    cacheDir: defaultCacheDir(env),
    allowPrivateNetwork: truthy(env.UND_ALLOW_PRIVATE_NETWORK),
    cdpEndpoint: env.UND_CDP_ENDPOINT || undefined,
    chromiumExecutable: env.UND_CHROMIUM_EXECUTABLE || undefined,
    auditLog: env.UND_AUDIT_LOG || undefined,
    headless: env.UND_HEADLESS === undefined ? true : truthy(env.UND_HEADLESS),
    obscuraBinary: env.UND_OBSCURA_BIN || undefined,
    lightpandaBinary: env.UND_LIGHTPANDA_BIN || undefined,
    poolSize: int(env.UND_POOL_SIZE),
    poolIdleMs: int(env.UND_POOL_IDLE_MS),
    disabledEngines: (env.UND_DISABLE_ENGINES ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
  };
}
