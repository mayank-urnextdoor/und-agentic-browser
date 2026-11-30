/**
 * `obscura` engine: a managed Obscura (https://github.com/h4ckf0r0day/obscura) process
 * driven over CDP.
 *
 * Launch: `obscura serve --host 127.0.0.1 --port 0 --ready-file <tmp> --user-agent <honest UA>`
 * with `OBSCURA_CDP_TOKEN=<random 32 bytes>` (Obscura then requires `Authorization: Bearer`
 * on every CDP/HTTP request, so other local processes cannot drive it). The ready file
 * tells us the port the OS picked.
 *
 * Safety:
 * - Never passes `--stealth` (fingerprint/TLS impersonation) and strips `OBSCURA_STEALTH`,
 *   profile-rotation and UA env vars inherited from the environment. Project policy: honest
 *   identity, no anti-detection.
 * - `--allow-private-network` only for sessions whose Policy allows private networks. Our
 *   own Policy still checks every request on top (Fetch interception).
 * - Obscura does not re-intercept redirect hops and blocks other CDP commands while a
 *   navigation is paused, so navigations use the `continue` quirk: the requested URL is
 *   policy-checked before the request and the landed URL after it; Obscura's own
 *   private-network block (on unless the policy allows private networks) covers SSRF on the
 *   intermediate hops.
 * - `--allow-file-access` is never passed.
 *
 * Known gaps (Obscura 0.2.7, measured on the bench corpus; see docs/engines.md): open shadow
 * roots, long-tail CSS and layout, media, some Web APIs; its load event can fire before
 * late client-side hydration, which the router's settle/broken-render checks cover.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnvConfig } from '../config.js';
import { EngineCapabilityError } from '../errors.js';
import { BROWSER_UA_SUFFIX } from '../version.js';
import type { ManagedEngineSpec } from './managed.js';
import { ManagedCdpEngine } from './managed.js';
import { binaryVersion, commonInstallDirs, locateBinary, randomToken, waitForReadyFile } from './process.js';
import type { EngineCapabilities, EngineConfig, EngineFactory, EngineGap } from './types.js';

export const OBSCURA_CAPABILITIES: EngineCapabilities = { js: true, layout: true, screenshot: true, pdf: true, cdp: true };

/**
 * Declared gaps (see EngineGap). Measured on Obscura 0.2.7: clicks that submit forms time out,
 * clicks inside open shadow roots time out, `DataTransfer` is missing (no uploads; file access
 * stays off by policy), pointer hover runs JS handlers but not CSS `:hover`, and iframe content
 * is not stitched. In auto mode Obscura is therefore a read tier: every action moves the page
 * to an engine that can act.
 */
export const OBSCURA_GAPS: readonly EngineGap[] = ['iframes', 'actions', 'file-upload', 'css-hover'];

/** Known limitations (Obscura 0.2.7 on the bench corpus, real sites and upstream notes). */
export const OBSCURA_KNOWN_GAPS = [
  'read tier in auto mode: actions (click, type, fill, select, hover, upload, page functions, hand-off) move to chromium; form-submit clicks time out on Obscura',
  'iframe content is not exposed to snapshots (router escalates pages with iframes)',
  'open shadow roots are read, but clicks inside them time out',
  'no file upload (no DataTransfer; --allow-file-access is never passed)',
  'hover runs JavaScript handlers but does not apply CSS :hover',
  'load can fire before late client-side hydration (covered by the router settle loop)',
  'long-tail CSS and layout, media playback and some Web APIs are incomplete',
  'redirect hops are not re-intercepted nor reported over CDP (no redirectResponse events); its own private-network block covers SSRF on hops, blockedHosts / allowedOrigins are checked on the final URL only',
  'large DOMs (~5k elements) snapshot slower than in Chromium; very large page scripts can be terminated',
];

/** Environment variables we never pass through to Obscura (anti-detection / overrides we own). */
export const OBSCURA_STRIPPED_ENV = [
  'OBSCURA_STEALTH',
  'OBSCURA_PROFILE',
  'OBSCURA_ROTATE_PROFILE',
  'OBSCURA_USER_AGENT',
  'OBSCURA_ALLOW_PRIVATE_NETWORK',
  'OBSCURA_CDP_TOKEN',
  'OBSCURA_CDP_ALLOWED_ORIGINS',
  'OBSCURA_CDP_FORWARDED_HOST',
  'OBSCURA_CDP_FORWARDED_PORT',
];

/** Arguments that must never reach Obscura, whatever the caller passes. */
const FORBIDDEN_ARGS = /^--(stealth|allow-file-access)\b/;

export function obscuraBinary(config: EngineConfig = {}, env: NodeJS.ProcessEnv = process.env) {
  const explicit = config.obscuraBinary ?? readEnvConfig(env).obscuraBinary;
  return locateBinary({ name: 'obscura', explicit, candidates: commonInstallDirs('obscura', env), env });
}

/** Honest UA: Obscura's default claims to be Chrome on Linux, so we replace it. */
export function obscuraUserAgent(version: string | undefined): string {
  const v = /(\d+\.\d+(?:\.\d+)?)/.exec(version ?? '')?.[1] ?? '0';
  return `Mozilla/5.0 (compatible; Obscura/${v}) ${BROWSER_UA_SUFFIX}`;
}

export function obscuraLaunchPlan(bin: string, mode: 'public' | 'private', userAgent: string, baseEnv: NodeJS.ProcessEnv = process.env, extraArgs: string[] = []) {
  void bin;
  const token = randomToken(32);
  const readyFile = path.join(os.tmpdir(), `und-obscura-${process.pid}-${randomToken(6)}.json`);
  // Env keys are case-insensitive on Windows: compare upper-cased.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(baseEnv).filter(([k]) => !OBSCURA_STRIPPED_ENV.includes(k.toUpperCase())));
  env.OBSCURA_CDP_TOKEN = token;
  const args = ['serve', '--host', '127.0.0.1', '--port', '0', '--ready-file', readyFile, '--quiet'];
  if (userAgent) args.push('--user-agent', userAgent);
  if (mode === 'private') args.push('--allow-private-network');
  args.push(...extraArgs.filter((a) => !FORBIDDEN_ARGS.test(a)));
  return {
    args,
    env,
    token,
    readyFile,
    headers: { Authorization: `Bearer ${token}` },
    ready: (_child: unknown, signal: AbortSignal) => waitForReadyFile(readyFile, signal),
    cleanup: () => fs.rmSync(readyFile, { force: true }),
  };
}

/**
 * Turn raw Obscura failures into errors that say what happened and what to do. Returns
 * undefined for errors it does not recognise (they pass through unchanged).
 */
export function explainObscuraError(err: Error, operation: string): EngineCapabilityError | undefined {
  const m = err.message;
  const hint = 'Use --engine chromium (or auto mode, which acts on chromium)';
  if (/DataTransfer is not defined|setFileInputFiles is disabled/i.test(m)) return new EngineCapabilityError('obscura', operation, 'file-upload', `Obscura cannot attach files. ${hint}`);
  if (/execution terminated|terminated execution|Execution was terminated/i.test(m)) return new EngineCapabilityError('obscura', operation, 'actions', `Obscura stopped the page script (page too large or too slow for it). ${hint}`);
  if (/Timeout \d+ms exceeded/i.test(m) && operation !== 'goto') return new EngineCapabilityError('obscura', operation, 'actions', `Obscura did not complete the ${operation} in time (form submits and elements inside shadow roots are known to hang). ${hint}`);
  return undefined;
}

export const obscuraSpec: ManagedEngineSpec = {
  name: 'obscura',
  cost: 5,
  capabilities: OBSCURA_CAPABILITIES,
  locate: (config) => obscuraBinary(config),
  plan: (bin, mode, ua) => obscuraLaunchPlan(bin, mode, ua),
  userAgent: obscuraUserAgent,
  quirks: { navigation: 'continue', gaps: OBSCURA_GAPS, explain: explainObscuraError },
};

export const obscuraFactory: EngineFactory = {
  name: 'obscura',
  cost: 5,
  capabilities: OBSCURA_CAPABILITIES,
  description: 'Managed Obscura process (lightweight headless browser, CDP). Fast JS engine; some CSS/Web API gaps. UND_OBSCURA_BIN.',
  gaps: OBSCURA_GAPS,
  knownGaps: OBSCURA_KNOWN_GAPS,
  async detect(config) {
    const explicit = config.obscuraBinary ?? readEnvConfig().obscuraBinary;
    if (explicit && !fs.existsSync(explicit)) return { available: false, detail: `UND_OBSCURA_BIN points to ${explicit}, but no file was found there` };
    const loc = obscuraBinary(config);
    if (!loc) return { available: false, detail: 'obscura not found (set UND_OBSCURA_BIN or put obscura on PATH)' };
    const v = binaryVersion(loc.path);
    if (!v) return { available: false, detail: `${loc.path} did not answer --version` };
    return { available: true, detail: `${v} (${loc.path}, via ${loc.source})` };
  },
  create: (config) => new ManagedCdpEngine(obscuraSpec, config),
};
