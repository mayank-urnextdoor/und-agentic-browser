/**
 * `und` command-line interface. `runCli` is side-effect free apart from the streams and
 * files it is told to use, so tests can call it in-process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { createBrowser } from '../browser.js';
import type { UndBrowser, UndPage } from '../browser.js';
import { readEnvConfig } from '../config.js';
import { detectEngines } from '../engines/registry.js';
import type { WaitUntil } from '../engines/types.js';
import { UndError } from '../errors.js';
import { HostScheduler, parseRetryAfter } from '../net/rate-limit.js';
import { setDefaultSigner, signerFromEnv, signerFromIdentity } from '../identity/registry.js';
import { loadIdentity } from '../identity/keys.js';
import { userAgentToken } from '../identity/user-agent.js';
import { cmdAudit } from './commands/audit.js';
import { RobotsCache } from '../net/robots.js';
import { Policy } from '../policy/policy.js';
import type { RouterDecision } from '../router.js';
import type { SnapshotMode } from '../snapshot/types.js';
import { VERSION } from '../version.js';
import { cmdLive } from './commands/live.js';
import { SAFETY_HELP, SAFETY_OPTIONS, SafetyFlagError, safetyPolicyOptions } from './safety-flags.js';
import { cmdRecord } from './commands/record.js';
import { cmdReplay } from './commands/replay.js';

export interface CliIO {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
}

const DUMPS = ['text', 'html', 'markdown', 'links', 'snapshot', 'json'] as const;
type Dump = (typeof DUMPS)[number];
const WAITS = ['load', 'domcontentloaded', 'networkidle', 'commit'];
const MODES = ['full', 'viewport', 'interactive', 'diff'];

const HELP = `und ${VERSION} — agent-first browser layer

Usage:
  und fetch <url> [options]           Load one page and print it
  und scrape <urls...> [options]      Load many pages politely (robots.txt, per-host rate limit)
  und engines [--json]                List engines and whether they are available here
  und doctor                          Check the installation
  und mcp [options]                   MCP server for AI clients, stdio or --http (see und mcp --help)
  und serve [options]                 Policy-enforcing CDP endpoint for Puppeteer/Playwright (und serve --help)
  und identity init|show|directory    Web Bot Auth signing identity (see und identity --help)
  und audit verify <file> [--expect-head <hash>]
                                      Verify a hash-chained audit log (UND_AUDIT_KEY for HMAC logs)
  und audit head <file>               Print the log's head hash (record it to detect truncation)
  und live <url> [options]            Open a page in the live view and take control (und live --help)
  und record <url> --out <flow.json>  Record a flow in the live view; record export --to playwright (--help)
  und replay <flow.json> --var k=v    Replay a flow without an LLM, self-healing locators (--help)
  und --version | --help

Engines (--engine; auto picks the cheapest that works and escalates when a page needs more):
  lite        HTTP + HTML parser, no JavaScript (fastest)
  obscura     managed Obscura process over CDP (fast JS engine; UND_OBSCURA_BIN)
  lightpanda  managed Lightpanda process over CDP (fast JS engine, no rendering)
  cdp         any CDP endpoint (--cdp-endpoint / UND_CDP_ENDPOINT)
  chromium    local Chromium via playwright-core (full compatibility)
  auto        default

fetch options:
  --engine auto|lite|obscura|lightpanda|cdp|chromium   Engine (default auto)
  --dump text|html|markdown|links|snapshot|json   What to print (default markdown)
  --mode full|viewport|interactive    Snapshot mode for --dump snapshot (default full)
  --max-tokens N                      Token budget for --dump snapshot
  --eval <js>                         Evaluate a JS expression in the page and print the result
  --wait-until load|domcontentloaded|networkidle  (default load)
  --timeout <seconds>                 Navigation timeout (default 30; 0 = no limit)
  --screenshot <file>                 Save a PNG screenshot (escalates to a JS engine)
  --pdf <file>                        Save a PDF (chromium)
  --output <file>                     Write the dump to a file instead of stdout
  --allow-private-network             Permit localhost / private IPs (SSRF protection off)
  --no-escalate                       Never switch engines automatically
  --cdp-endpoint <url>                CDP endpoint for the cdp engine (or UND_CDP_ENDPOINT)
  --explain                           Print the router decision to stderr
  --sign                              Sign requests with Web Bot Auth (needs und identity init)

scrape options:
  --concurrency N                     Parallel pages (default 4)
  --dump text|html|markdown|links|snapshot   Per-page payload (default markdown)
  --eval <js>                         Evaluate per page instead of --dump
  --format json|ndjson                Output format (default ndjson)
  --rate-limit-ms N                   Min interval between requests to one host (default 1000;
                                      raised to robots.txt Crawl-delay)
  --per-host-concurrency N            Max in-flight requests per host (default 1)
  --max-retries N                     Retries after 429/503, honouring Retry-After (default 2)
  --ignore-robots                     Do NOT check robots.txt (only for sites you own or may crawl)
  plus --engine, --timeout, --wait-until, --allow-private-network, --output, --no-escalate, --sign

${SAFETY_HELP}
Sensitive actions (passwords, payments, uploads, cross-origin posts...) need a human: fetch and
scrape refuse them; use und live, und mcp or und replay --live to approve them.

Environment: UND_ENGINE, UND_CACHE_DIR, UND_ALLOW_PRIVATE_NETWORK, UND_CDP_ENDPOINT,
             UND_CHROMIUM_EXECUTABLE, UND_OBSCURA_BIN, UND_LIGHTPANDA_BIN, UND_DISABLE_ENGINES,
             UND_AUDIT_LOG, UND_AUDIT_KEY, UND_SECRETS_FILE, UND_SECRET_<NAME>, UND_HEADLESS,
             UND_AGENT_CONTACT, UND_IDENTITY_DIR, UND_WEB_BOT_AUTH, UND_WEB_BOT_AUTH_HOSTS
`;

const COMMON: ParseArgsConfig['options'] = {
  engine: { type: 'string' },
  dump: { type: 'string' },
  mode: { type: 'string' },
  'max-tokens': { type: 'string' },
  eval: { type: 'string' },
  'wait-until': { type: 'string' },
  timeout: { type: 'string' },
  screenshot: { type: 'string' },
  pdf: { type: 'string' },
  output: { type: 'string', short: 'o' },
  'allow-private-network': { type: 'boolean' },
  'no-escalate': { type: 'boolean' },
  'cdp-endpoint': { type: 'string' },
  explain: { type: 'boolean' },
  json: { type: 'boolean' },
  concurrency: { type: 'string' },
  format: { type: 'string' },
  'rate-limit-ms': { type: 'string' },
  'ignore-robots': { type: 'boolean' },
  'per-host-concurrency': { type: 'string' },
  'max-retries': { type: 'string' },
  sign: { type: 'boolean' },
  ...SAFETY_OPTIONS,
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

class UsageError extends Error {}

function oneOf<T extends string>(name: string, v: string | undefined, allowed: readonly string[], dflt: T): T {
  if (v === undefined) return dflt;
  if (!allowed.includes(v)) throw new UsageError(`--${name} must be one of: ${allowed.join(', ')}`);
  return v as T;
}

function num(name: string, v: string | undefined, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a non-negative number`);
  return n;
}

export function formatDecision(d: RouterDecision): string {
  const lines = [`router: served by "${d.engine}" (started with "${d.initial}": ${d.reason})`];
  d.attempts.forEach((a, i) => {
    lines.push(`  ${i + 1}. ${a.engine.padEnd(8)} ${a.outcome.padEnd(11)} ${String(a.ms).padStart(5)}ms${a.reason ? `  ${a.reason}` : ''}`);
  });
  if (d.forced) lines.push('  (engine forced; escalation disabled)');
  return lines.join('\n') + '\n';
}

type Values = Record<string, string | boolean | undefined>;

function safetyFlags(v: Values, envAuditLog: string | undefined) {
  try {
    return safetyPolicyOptions(v as Record<string, unknown>, envAuditLog);
  } catch (err) {
    if (err instanceof SafetyFlagError) throw new UsageError(err.message);
    throw err;
  }
}

async function makeBrowser(v: Values): Promise<UndBrowser> {
  const env = readEnvConfig();
  setDefaultSigner(v.sign ? signerFromIdentity() : signerFromEnv());
  return createBrowser({
    engine: (v.engine as string | undefined) ?? env.engine ?? 'auto',
    escalate: !v['no-escalate'],
    cdpEndpoint: (v['cdp-endpoint'] as string | undefined) ?? env.cdpEndpoint,
    policy: new Policy({ allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork, ...safetyFlags(v, env.auditLog) }),
    timeoutMs: num('timeout', v.timeout as string | undefined, 30) * 1000,
  });
}

async function dumpPage(page: UndPage, dump: Dump, v: Values): Promise<unknown> {
  switch (dump) {
    case 'text':
      return page.text();
    case 'html':
      return page.content();
    case 'markdown':
      return page.markdown();
    case 'links':
      return page.links();
    case 'snapshot': {
      const opts = { mode: oneOf<SnapshotMode>('mode', v.mode as string | undefined, MODES, 'full'), maxTokens: v['max-tokens'] ? num('max-tokens', v['max-tokens'] as string, 0) : undefined };
      return (await page.snapshot(opts)).text;
    }
    case 'json': {
      const snap = await page.snapshot({ mode: 'full' });
      return { title: snap.title, markdown: await page.markdown(), links: await page.links(), snapshotTokens: snap.tokens, warnings: snap.warnings };
    }
  }
}

function render(value: unknown): string {
  if (typeof value === 'string') return value.endsWith('\n') ? value : value + '\n';
  if (Array.isArray(value) && value.every((x) => x && typeof x === 'object' && 'href' in x)) {
    return (value as { text: string; href: string }[]).map((l) => `${l.href}\t${l.text}`).join('\n') + '\n';
  }
  return JSON.stringify(value, null, 2) + '\n';
}

async function cmdFetch(args: string[], v: Values, io: CliIO): Promise<number> {
  const url = args[0];
  if (!url || args.length > 1) throw new UsageError('usage: und fetch <url> [options]');
  const dump = oneOf<Dump>('dump', v.dump as string | undefined, DUMPS, 'markdown');
  const waitUntil = oneOf<WaitUntil>('wait-until', v['wait-until'] as string | undefined, WAITS, 'load');
  const browser = await makeBrowser(v);
  try {
    const page = await browser.newPage();
    const nav = await page.goto(url, { waitUntil, timeoutMs: num('timeout', v.timeout as string | undefined, 30) * 1000 });
    let out: unknown;
    if (v.eval !== undefined) out = await page.evaluate(v.eval as string);
    else if (dump === 'json') out = { url: nav.url, finalUrl: nav.finalUrl, status: nav.status, engine: page.engine, decision: page.lastDecision, ...(await dumpPage(page, dump, v) as object) };
    else out = await dumpPage(page, dump, v);
    if (v.screenshot) await page.screenshot({ path: path.resolve(v.screenshot as string), fullPage: true });
    if (v.pdf) await page.pdf({ path: path.resolve(v.pdf as string) });
    const text = v.eval !== undefined && typeof out !== 'string' ? JSON.stringify(out, null, 2) + '\n' : render(out);
    if (v.output) fs.writeFileSync(v.output as string, text);
    else io.stdout.write(text);
    if (v.explain && page.lastDecision) io.stderr.write(formatDecision(page.lastDecision));
    return 0;
  } finally {
    await browser.close();
  }
}

interface ScrapeRecord {
  url: string;
  ok: boolean;
  status?: number | null;
  finalUrl?: string;
  engine?: string;
  data?: unknown;
  error?: string;
  skipped?: 'robots';
  retries?: number;
  /** robots.txt AI preference signals (Content-Usage / Content-Signal); informational, not enforced. */
  aiPreferences?: { contentUsage: Record<string, string>; contentSignal: Record<string, string> };
}

async function cmdScrape(urls: string[], v: Values, io: CliIO): Promise<number> {
  if (!urls.length) throw new UsageError('usage: und scrape <urls...> [options]');
  const dump = oneOf<Dump>('dump', v.dump as string | undefined, DUMPS, 'markdown');
  const format = oneOf<'json' | 'ndjson'>('format', v.format as string | undefined, ['json', 'ndjson'], 'ndjson');
  const waitUntil = oneOf<WaitUntil>('wait-until', v['wait-until'] as string | undefined, WAITS, 'load');
  const concurrency = Math.max(1, Math.floor(num('concurrency', v.concurrency as string | undefined, 4)));
  const scheduler = new HostScheduler({
    intervalMs: num('rate-limit-ms', v['rate-limit-ms'] as string | undefined, 1000),
    perHostConcurrency: num('per-host-concurrency', v['per-host-concurrency'] as string | undefined, 1),
  });
  const maxRetries = Math.floor(num('max-retries', v['max-retries'] as string | undefined, 2));
  const respectRobots = !v['ignore-robots'];
  if (!respectRobots) io.stderr.write('warning: --ignore-robots set; robots.txt will not be checked\n');
  const browser = await makeBrowser(v);
  const policy = new Policy({ allowPrivateNetwork: v['allow-private-network'] === true || readEnvConfig().allowPrivateNetwork });
  const robots = new RobotsCache(policy, { userAgent: userAgentToken() });
  const results: ScrapeRecord[] = new Array(urls.length);
  const out = v.output ? fs.createWriteStream(v.output as string) : undefined;
  const emit = (s: string) => (out ? out.write(s) : io.stdout.write(s));
  let failures = 0;
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      const url = urls[i]!;
      const rec: ScrapeRecord = { url, ok: false };
      try {
        const host = new URL(url).host;
        if (respectRobots) {
          const r = await robots.get(url);
          if (r.crawlDelaySec) scheduler.limiter.setHostInterval(host, r.crawlDelaySec * 1000);
          const prefs = r.aiPreferences(url);
          if (Object.keys(prefs.contentUsage).length || Object.keys(prefs.contentSignal).length) rec.aiPreferences = prefs;
          if (!r.isAllowed(url)) {
            rec.skipped = 'robots';
            rec.error = 'disallowed by robots.txt';
          }
        }
        for (let attempt = 0; !rec.skipped; attempt++) {
          const release = await scheduler.acquire(host);
          const page = await browser.newPage();
          try {
            const nav = await page.goto(url, { waitUntil });
            rec.status = nav.status;
            rec.finalUrl = nav.finalUrl;
            rec.engine = nav.engine;
            if (nav.status === 429 || nav.status === 503) {
              // Back off this host for Retry-After (or exponentially), then retry.
              const wait = parseRetryAfter(nav.retryAfter) ?? scheduler.limiter.hostInterval(host) * 2 ** (attempt + 1);
              if (attempt < maxRetries && wait <= 120_000) {
                scheduler.limiter.backoff(host, wait);
                rec.retries = attempt + 1;
                continue;
              }
              rec.error = `HTTP ${nav.status}${nav.retryAfter ? ` (Retry-After: ${nav.retryAfter})` : ''}; gave up after ${attempt} retr${attempt === 1 ? 'y' : 'ies'}`;
              break;
            }
            rec.data = v.eval !== undefined ? await page.evaluate(v.eval as string) : await dumpPage(page, dump === 'json' ? 'markdown' : dump, v);
            rec.ok = true;
            break;
          } finally {
            await page.close();
            release();
          }
        }
      } catch (err) {
        rec.error = err instanceof Error ? err.message : String(err);
      }
      if (!rec.ok) failures++;
      results[i] = rec;
      if (format === 'ndjson') emit(JSON.stringify(rec) + '\n');
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
    if (format === 'json') emit(JSON.stringify(results, null, 2) + '\n');
  } finally {
    await browser.close();
    if (out) await new Promise((r) => out.end(r));
  }
  return failures === urls.length ? 1 : 0;
}

async function cmdEngines(v: Values, io: CliIO): Promise<number> {
  const env = readEnvConfig();
  const list = await detectEngines({ cdpEndpoint: (v['cdp-endpoint'] as string | undefined) ?? env.cdpEndpoint, chromiumExecutable: env.chromiumExecutable });
  if (v.json) {
    io.stdout.write(JSON.stringify(list, null, 2) + '\n');
    return 0;
  }
  for (const e of list) {
    const caps = Object.entries(e.capabilities)
      .filter(([, on]) => on)
      .map(([k]) => k)
      .join(',') || '-';
    io.stdout.write(`${e.available ? '✓' : '✗'} ${e.name.padEnd(10)} cost=${String(e.cost).padEnd(3)} caps=${caps.padEnd(28)} ${e.detail}\n`);
  }
  return 0;
}

async function cmdDoctor(io: CliIO): Promise<number> {
  const env = readEnvConfig();
  const w = (s: string) => io.stdout.write(s + '\n');
  const major = parseInt(process.versions.node.split('.')[0]!, 10);
  w(`und ${VERSION}`);
  w(`${major >= 22 ? '✓' : '✗'} node ${process.versions.node} (need >= 22)`);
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
  return major >= 22 ? 0 : 1;
}

export async function runCli(argv: string[], io: CliIO = { stdout: process.stdout, stderr: process.stderr }): Promise<number> {
  if (argv[0] === 'mcp') return (await import('./commands/mcp.js')).runMcpCommand(argv.slice(1), io);
  if (argv[0] === 'serve') return (await import('./commands/serve.js')).runServe(argv.slice(1), io);
  if (argv[0] === 'identity') return (await import('./commands/identity.js')).runIdentity(argv.slice(1), io);
  // Commands with their own option sets (live view, record / replay).
  const own = argv[0] === 'live' ? cmdLive : argv[0] === 'record' ? cmdRecord : argv[0] === 'replay' ? cmdReplay : argv[0] === 'audit' ? (a: string[], o: typeof io) => cmdAudit(a, o) : undefined;
  if (own) {
    return own(argv.slice(1), io).catch((err: unknown) => {
      const code = (err as { code?: string }).code ?? '';
      io.stderr.write(`und: ${code.startsWith('ERR_PARSE_ARGS') ? '' : `error${err instanceof UndError ? ` [${code}]` : ''}: `}${(err as Error).message}\n`);
      return code.startsWith('ERR_PARSE_ARGS') ? 2 : 1;
    });
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: COMMON, allowPositionals: true, strict: true });
  } catch (err) {
    io.stderr.write(`und: ${(err as Error).message}\n\n${HELP}`);
    return 2;
  }
  const v = parsed.values as Values;
  const [cmd, ...rest] = parsed.positionals;
  if (v.version) {
    io.stdout.write(VERSION + '\n');
    return 0;
  }
  if (v.help || !cmd) {
    io.stdout.write(HELP);
    return v.help ? 0 : 2;
  }
  try {
    switch (cmd) {
      case 'fetch':
        return await cmdFetch(rest, v, io);
      case 'scrape':
        return await cmdScrape(rest, v, io);
      case 'engines':
        return await cmdEngines(v, io);
      case 'doctor':
        return await cmdDoctor(io);
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`und: ${err.message}\n`);
      return 2;
    }
    const code = err instanceof UndError ? ` [${err.code}]` : '';
    io.stderr.write(`und: error${code}: ${(err as Error).message}\n`);
    return 1;
  }
}
