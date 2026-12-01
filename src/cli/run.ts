/**
 * `und` command-line interface. `runCli` is side-effect free apart from the streams and
 * files it is told to use, so tests can call it in-process.
 *
 * Start-up cost matters for a CLI: this module only imports light modules (no browser layer,
 * no Playwright, no MCP SDK). Every command is loaded with a dynamic import when it runs, so
 * `und --version` and `und --help` do not pay for engines they never use.
 */
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { VERSION } from '../version.js';
import type { CliIO, Values } from './common.js';
import { EXIT, EXIT_CODES_HELP, UsageError, exitCodeFor, formatError, sanitizeForTerminal } from './common.js';
import { SAFETY_HELP, SAFETY_OPTIONS } from './safety-flags.js';

export type { CliIO } from './common.js';
export { EXIT, formatDecision } from './common.js';

const HELP = `und ${VERSION} — agent-first browser layer

Usage:
  und fetch <url> [options]           Load one page and print it
  und scrape <urls...> [options]      Load many pages politely (robots.txt, per-host rate limit)
  und engines [--json]                List engines and whether they are available here
  und doctor                          Check the installation
  und mcp [options]                   MCP server for AI clients, stdio or --http (see und mcp --help)
  und serve [options]                 Policy-enforcing CDP endpoint for Puppeteer/Playwright (und serve --help)
  und identity init|show|set|directory|sign
                                      Web Bot Auth signing identity (see und identity --help)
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

URLs without a scheme get one: example.com -> https://example.com, localhost:3000 -> http://.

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
  --output <file>                     Write the dump to a file instead of stdout; for binary responses
                                      (PDF, images) a non-text extension (file.pdf) saves the raw bytes
  --allow-private-network             Permit localhost / private IPs (SSRF protection off)
  --no-escalate                       Never switch engines automatically
  --cdp-endpoint <url>                CDP endpoint for the cdp engine (or UND_CDP_ENDPOINT)
  --headed                            Show the browser window (alias --headful; JS engines)
  --explain                           Print the router decision to stderr
  --sign                              Sign requests with Web Bot Auth (needs und identity init)
  Non-HTML responses: JSON is pretty-printed, text/plain printed as is, PDF text is extracted;
  images and other binary bodies are never printed (use --output).

scrape options:
  --concurrency N                     Parallel pages (default 4)
  --dump text|html|markdown|links|snapshot|json   Per-page payload (default markdown)
  --eval <js>                         Evaluate per page instead of --dump
  --format json|ndjson                Output format (default ndjson)
  --rate-limit-ms N                   Min interval between requests to one host (default 1000;
                                      raised to robots.txt Crawl-delay)
  --per-host-concurrency N            Max in-flight requests per host (default 1)
  --max-retries N                     Retries after 429/503, honouring Retry-After (default 2)
  --ignore-robots                     Do NOT check robots.txt (only for sites you own or may crawl)
  --explain                           Print each page's router decision to stderr
  plus --engine, --timeout, --wait-until, --allow-private-network, --output, --no-escalate, --sign,
  --headed and the safety options below. Records with an HTTP error status have ok: false.

${SAFETY_HELP}
Sensitive actions (passwords, payments, uploads, cross-origin posts...) need a human: fetch and
scrape refuse them; use und live, und mcp or und replay --live to approve them.

${EXIT_CODES_HELP}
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
  headed: { type: 'boolean' },
  headful: { type: 'boolean' },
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

type OwnCommand = (argv: string[], io: CliIO) => Promise<number>;

/** Commands with their own option parsers, loaded on demand. */
const OWN: Record<string, () => Promise<OwnCommand>> = {
  mcp: async () => (await import('./commands/mcp.js')).runMcpCommand,
  serve: async () => (await import('./commands/serve.js')).runServe,
  identity: async () => (await import('./commands/identity.js')).runIdentity,
  live: async () => (await import('./commands/live.js')).cmdLive,
  record: async () => (await import('./commands/record.js')).cmdRecord,
  replay: async () => (await import('./commands/replay.js')).cmdReplay,
  audit: async () => {
    const { cmdAudit } = await import('./commands/audit.js');
    return (a, o) => cmdAudit(a, o);
  },
};

/**
 * Terminal safety for every command: diagnostics on stderr often quote page text (titles,
 * URLs, element names), so stderr never carries control characters; stdout is cleaned when it
 * is a terminal (commands also clean their text outputs themselves, see fetch). Binary passes.
 */
export function terminalSafe(io: CliIO): CliIO {
  const tty = (io.stdout as { isTTY?: boolean }).isTTY === true;
  const clean = (w: CliIO['stderr']) => ({ write: (x: string) => w.write(typeof x === 'string' ? sanitizeForTerminal(x) : x) });
  return { stdout: tty ? Object.assign(clean(io.stdout), { isTTY: true }) : io.stdout, stderr: clean(io.stderr) };
}

export async function runCli(argv: string[], rawIo: CliIO = { stdout: process.stdout, stderr: process.stderr }): Promise<number> {
  const io = terminalSafe(rawIo);
  const own = argv[0] !== undefined ? OWN[argv[0]] : undefined;
  if (own) {
    try {
      return await (await own())(argv.slice(1), io);
    } catch (err) {
      io.stderr.write(formatError(err));
      return exitCodeFor(err);
    }
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: COMMON, allowPositionals: true, strict: true });
  } catch (err) {
    io.stderr.write(`und: ${(err as Error).message}\n\n${HELP}`);
    return EXIT.USAGE;
  }
  const v = parsed.values as Values;
  const [cmd, ...rest] = parsed.positionals;
  if (v.version) {
    io.stdout.write(VERSION + '\n');
    return EXIT.OK;
  }
  if (v.help) {
    io.stdout.write(HELP);
    return EXIT.OK;
  }
  if (!cmd) {
    // No command: usage goes to stderr (stdout stays clean for pipelines).
    io.stderr.write(HELP);
    return EXIT.USAGE;
  }
  try {
    switch (cmd) {
      case 'fetch':
        return await (await import('./commands/fetch.js')).cmdFetch(rest, v, io);
      case 'scrape':
        return await (await import('./commands/fetch.js')).cmdScrape(rest, v, io);
      case 'engines':
        return await (await import('./commands/doctor.js')).cmdEngines(v, io);
      case 'doctor':
        return await (await import('./commands/doctor.js')).cmdDoctor(io);
      default:
        throw new UsageError(`unknown command "${cmd}" (und --help lists the commands)`);
    }
  } catch (err) {
    io.stderr.write(formatError(err));
    return exitCodeFor(err);
  }
}
