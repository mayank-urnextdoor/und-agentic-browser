/**
 * `lightpanda` engine: a managed Lightpanda (https://lightpanda.io) process driven over CDP.
 *
 * UNTESTED LIVE: implemented against Lightpanda's documented CLI (`lightpanda serve --host
 * --port`, `--block-private-networks`, `--user-agent-suffix`) and tested with a fake binary
 * only. There is no native Windows build (WSL2 only).
 *
 * Launch: `lightpanda serve --host 127.0.0.1 --port <free port> --user-agent-suffix <und token>`
 * plus `--block-private-networks` unless the session's Policy allows private networks.
 * Readiness: poll `/json/version`. Lightpanda has no CDP auth token, so the server binds to
 * loopback only, on a random port, for the lifetime of the pool.
 *
 * Lightpanda has no rendering/layout engine: no screenshots, no PDF, no layout-based
 * visibility. The router escalates to chromium for those.
 */
import fs from 'node:fs';
import { readEnvConfig } from '../config.js';
import { BROWSER_UA_SUFFIX } from '../version.js';
import type { ManagedEngineSpec } from './managed.js';
import { ManagedCdpEngine } from './managed.js';
import { binaryVersion, commonInstallDirs, freePort, locateBinary, waitForCdpHttp } from './process.js';
import type { EngineCapabilities, EngineConfig, EngineFactory, EngineGap } from './types.js';

export const LIGHTPANDA_CAPABILITIES: EngineCapabilities = { js: true, layout: false, screenshot: false, pdf: false, cdp: true };

/** Declared gaps: a read tier like Obscura (actions are untested live), no frames, no uploads, no CSS hover. */
export const LIGHTPANDA_GAPS: readonly EngineGap[] = ['iframes', 'actions', 'file-upload', 'css-hover'];

export function lightpandaBinary(config: EngineConfig = {}, env: NodeJS.ProcessEnv = process.env) {
  const explicit = config.lightpandaBinary ?? readEnvConfig(env).lightpandaBinary;
  return locateBinary({ name: 'lightpanda', explicit, candidates: commonInstallDirs('lightpanda', env), env });
}

export async function lightpandaLaunchPlan(bin: string, mode: 'public' | 'private', port?: number) {
  void bin;
  const p = port ?? (await freePort());
  const args = ['serve', '--host', '127.0.0.1', '--port', String(p), '--user-agent-suffix', BROWSER_UA_SUFFIX];
  if (mode === 'public') args.push('--block-private-networks');
  return {
    args,
    port: p,
    ready: (_child: unknown, signal: AbortSignal) => waitForCdpHttp('127.0.0.1', p, signal),
  };
}

export const lightpandaSpec: ManagedEngineSpec = {
  name: 'lightpanda',
  cost: 6,
  capabilities: LIGHTPANDA_CAPABILITIES,
  locate: (config) => lightpandaBinary(config),
  plan: (bin, mode) => lightpandaLaunchPlan(bin, mode),
  // Native UA is `Lightpanda/X.Y` plus our suffix (--user-agent-suffix): already honest.
  userAgent: () => undefined,
  // Lightpanda serves one browser context per CDP connection.
  connectionPerSession: true,
  // Redirect-hop interception is not documented; use the conservative navigation mode.
  quirks: { navigation: 'continue', gaps: LIGHTPANDA_GAPS },
  spawnAttempts: 3,
};

export const lightpandaFactory: EngineFactory = {
  name: 'lightpanda',
  cost: 6,
  capabilities: LIGHTPANDA_CAPABILITIES,
  description: 'Managed Lightpanda process (CDP, no layout/screenshots). Untested live. UND_LIGHTPANDA_BIN.',
  gaps: LIGHTPANDA_GAPS,
  knownGaps: [
    'untested live in this project (implemented against the documented CLI; Linux, macOS and WSL2 only, no native Windows build)',
    'read tier in auto mode: actions move to chromium',
    'no layout engine: no screenshots, PDF or layout-based visibility checks',
    'Web API coverage is partial; many sites need chromium',
    'no CDP auth token: bound to 127.0.0.1 on a random port',
  ],
  async detect(config) {
    const explicit = config.lightpandaBinary ?? readEnvConfig().lightpandaBinary;
    if (explicit && !fs.existsSync(explicit)) return { available: false, detail: `UND_LIGHTPANDA_BIN points to ${explicit}, but no file was found there` };
    const loc = lightpandaBinary(config);
    if (!loc) return { available: false, detail: 'lightpanda not found (set UND_LIGHTPANDA_BIN or put lightpanda on PATH; Linux/macOS/WSL2 only)' };
    const v = binaryVersion(loc.path) ?? binaryVersion(loc.path, ['version']);
    if (!v) return { available: false, detail: `${loc.path} did not answer --version` };
    return { available: true, detail: `${v} (${loc.path}, via ${loc.source}; untested live)` };
  },
  create: (config) => new ManagedCdpEngine(lightpandaSpec, config),
};
