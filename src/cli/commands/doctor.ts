/**
 * `und engines` and `und doctor`. Loaded on demand by run.ts.
 */
import fs from 'node:fs';
import { createBrowser } from '../../browser.js';
import { readEnvConfig } from '../../config.js';
import { detectEngines } from '../../engines/registry.js';
import { loadIdentity } from '../../identity/keys.js';
import { userAgentToken } from '../../identity/user-agent.js';
import { VERSION } from '../../version.js';
import type { CliIO, Values } from '../common.js';

export async function cmdEngines(v: Values, io: CliIO): Promise<number> {
  const env = readEnvConfig();
  const list = await detectEngines({ cdpEndpoint: (v['cdp-endpoint'] as string | undefined) ?? env.cdpEndpoint, chromiumExecutable: env.chromiumExecutable });
  if (v.json) {
    io.stdout.write(JSON.stringify(list, null, 2) + '\n');
    return 0;
  }
  for (const e of list) {
    const caps =
      Object.entries(e.capabilities)
        .filter(([, on]) => on)
        .map(([k]) => k)
        .join(',') || '-';
    io.stdout.write(`${e.available ? '✓' : '✗'} ${e.name.padEnd(10)} cost=${String(e.cost).padEnd(3)} caps=${caps.padEnd(28)} ${e.detail}\n`);
  }
  return 0;
}

/** The Node.js range this package declares (`engines.node` in package.json), e.g. ">=22.12". */
export function requiredNode(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { engines?: { node?: string } };
    return pkg.engines?.node ?? '>=22.12';
  } catch {
    return '>=22.12';
  }
}

/** Does `version` (e.g. "22.11.0") satisfy a ">=X.Y[.Z]" range? Other range forms are assumed satisfied. */
export function satisfiesMinimum(version: string, range: string): boolean {
  const m = /^\s*>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(range);
  if (!m) return true;
  const want = [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  const have = version.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) !== want[i]) return (have[i] ?? 0) > want[i]!;
  }
  return true;
}

export async function cmdDoctor(io: CliIO): Promise<number> {
  const env = readEnvConfig();
  const w = (s: string) => io.stdout.write(s + '\n');
  const need = requiredNode();
  const nodeOk = satisfiesMinimum(process.versions.node, need);
  w(`und ${VERSION}`);
  w(`${nodeOk ? '✓' : '✗'} node ${process.versions.node} (need ${need.replace(/^>=\s*/, '>= ')})`);
  w(`  platform ${process.platform}-${process.arch}`);
  w(`  cache dir ${env.cacheDir}`);
  w(`  user agent (lite) ${userAgentToken()}`);
  try {
    const id = loadIdentity();
    w(`✓ web bot auth identity ${id.meta.keyid} (${id.meta.signatureAgent ?? 'no Signature-Agent URL set'}) at ${id.dir}`);
  } catch {
    w('  web bot auth identity: none (optional; `und identity init --signature-agent https://your.host`)');
  }
  w(`  private network ${env.allowPrivateNetwork ? 'ALLOWED (UND_ALLOW_PRIVATE_NETWORK)' : 'blocked (SSRF protection on)'}`);
  if (env.auditLog) w(`  audit log ${env.auditLog}`);
  const engines = await detectEngines({ cdpEndpoint: env.cdpEndpoint, chromiumExecutable: env.chromiumExecutable });
  for (const e of engines) w(`${e.available ? '✓' : '·'} engine ${e.name}: ${e.detail}`);
  if (!engines.some((e) => (e.name === 'obscura' || e.name === 'lightpanda') && e.available)) {
    w('  hint: install Obscura (UND_OBSCURA_BIN) or Lightpanda (UND_LIGHTPANDA_BIN) for a fast JS engine between lite and chromium');
  }
  const chromium = engines.find((e) => e.name === 'chromium');
  if (chromium?.available) {
    const t0 = Date.now();
    try {
      const b = await createBrowser({ engine: 'chromium', memory: false });
      const p = await b.newPage();
      await p.goto('about:blank');
      await b.close();
      w(`✓ chromium launches (${Date.now() - t0} ms)`);
    } catch (err) {
      w(`✗ chromium failed to launch: ${(err as Error).message.split('\n')[0]}`);
      return 1;
    }
  } else {
    w('  Chromium is optional (JS pages, screenshots, PDF, und serve). Install the build this version expects:');
    w('    Windows (PowerShell):  npx playwright-core install chromium');
    w('    macOS:                 npx playwright-core install chromium');
    w('    Linux (Debian/Ubuntu): npx playwright-core install --with-deps chromium   # also installs system libraries (sudo)');
    w('  (`npx playwright install chromium` works too when the playwright package is installed.)');
    w('  Or point UND_CHROMIUM_EXECUTABLE at an existing Chrome/Chromium binary.');
  }
  return nodeOk ? 0 : 1;
}
