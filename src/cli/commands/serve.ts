/**
 * `und serve` — CDP endpoint for Puppeteer / Playwright with und's policy in front.
 */
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import type { CliIO } from '../run.js';
import { readEnvConfig } from '../../config.js';
import { JsonlAuditLog } from '../../policy/audit.js';
import { startServe } from '../../serve/server.js';
import { sanitizeForTerminal } from '../../policy/untrusted.js';

const HELP = `und serve — Chrome DevTools Protocol endpoint (Puppeteer / Playwright connectOverCDP)

Usage: und serve [options]

  --host <addr>              Bind address (default 127.0.0.1). Non-loopback requires a token.
  --port <n>                 Port (default 9222; 0 = any free port)
  --token <secret>           Require this token (Authorization: Bearer <t> or ?token=<t>).
                             Also UND_SERVE_TOKEN. "--token generate" prints a random one.
  --max-sessions <n>         Concurrent browsers (default 4; one fresh Chromium per connection)
  --idle-timeout <seconds>   Close idle sessions (default 300)
  --allow-ws-origin <origin> Accept WebSocket upgrades from this browser Origin (repeatable)
  --allow-host <name>        Accept this Host header (e.g. a Docker service name; repeatable)

Policy:
  --allow-private-network    Let pages reach localhost / private IPs (SSRF protection off)
  --trusted-host <host[:port]>  Allow one private host (repeatable)
  --block-host <pattern>     Always block a host, e.g. *.ads.example, also written with a trailing dot or
                             in Unicode / punycode form (repeatable or comma-separated;
                             alias --blocked-hosts)
  --allow-origin <pattern>   Only allow top-level navigation to these origins, including link clicks
                             and script navigations (repeatable or comma-separated; alias --allowed-origins)
  --scope-read <list>        Task read scope (comma-separated origins): every document outside it is
                             refused (CDP navigations, link clicks, form posts, JS navigations, iframes)
  --scope-write <list>       Task write scope: plain-HTTP POST/PUT/... outside it are refused
  --strict-scope             Also apply the read scope to sub-resources (scripts, images, XHR, WebSockets)
  --audit <file>             Hash-chained JSONL audit log of refused requests/commands and denied
                             downloads (und audit verify)

Browser:
  --headed                   Show the browser windows (alias --headful)
  --sandbox                  Keep Chromium's OS sandbox on (off by default, like Playwright)
  --chromium-arg <arg>       Extra Chromium flag (repeatable; also UND_CHROMIUM_ARGS, space-separated)
  --allow-tracing            Forward the CDP Tracing domain (browser.startTracing, Puppeteer page.tracing).
                             Off by default: a trace contains the server's Chromium command line (user
                             name, home and profile paths, proxy port). Playwright context.tracing
                             does not need it.

Downloads are always denied (and audited); file uploads from the server's disk (DOM.setFileInputFiles)
are refused: send file contents instead (Playwright setInputFiles with a buffer). Clipboard permissions
are never granted (the clipboard is the server machine's). Profiles of sessions a killed server left
behind in the temp directory are removed at the next start.

Environment: UND_SERVE_TOKEN, UND_SERVE_HOST, UND_SERVE_PORT, UND_SERVE_ALLOW_HOSTS (comma-separated),
             UND_CHROMIUM_ARGS, UND_CHROMIUM_EXECUTABLE, UND_ALLOW_PRIVATE_NETWORK, UND_HEADLESS

Connect:
  puppeteer.connect({ browserURL: 'http://127.0.0.1:9222', headers: { Authorization: 'Bearer <t>' } })
  chromium.connectOverCDP('http://127.0.0.1:9222', { headers: { Authorization: 'Bearer <t>' } })

Filtered CDP methods and the threat model: docs/serve.md.
`;

export async function runServe(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        host: { type: 'string' },
        port: { type: 'string' },
        token: { type: 'string' },
        'max-sessions': { type: 'string' },
        'idle-timeout': { type: 'string' },
        'allow-private-network': { type: 'boolean' },
        'trusted-host': { type: 'string', multiple: true },
        'block-host': { type: 'string', multiple: true },
        'blocked-hosts': { type: 'string', multiple: true },
        'allow-origin': { type: 'string', multiple: true },
        'allowed-origins': { type: 'string', multiple: true },
        'scope-read': { type: 'string', multiple: true },
        'scope-write': { type: 'string', multiple: true },
        'strict-scope': { type: 'boolean' },
        audit: { type: 'string' },
        'allow-ws-origin': { type: 'string', multiple: true },
        'allow-host': { type: 'string', multiple: true },
        headful: { type: 'boolean' },
        headed: { type: 'boolean' },
        sandbox: { type: 'boolean' },
        'chromium-arg': { type: 'string', multiple: true },
        'allow-tracing': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    io.stderr.write(`und serve: ${(err as Error).message}\n\n${HELP}`);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    io.stdout.write(HELP);
    return 0;
  }
  const int = (name: string, raw: string | undefined, dflt: number): number => {
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
    return n;
  };
  const env = readEnvConfig();
  let token = v.token ?? process.env.UND_SERVE_TOKEN ?? undefined;
  if (token === 'generate') {
    token = crypto.randomBytes(24).toString('base64url');
    io.stderr.write(`token: ${token}\n`);
  }
  const envArgs = (process.env.UND_CHROMIUM_ARGS ?? '').split(/\s+/).filter(Boolean);
  const csv = (x: string[] | undefined) => (x ?? []).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
  const orUndefined = (x: string[]) => (x.length ? x : undefined);
  const scopeRead = csv(v['scope-read']);
  const scopeWrite = csv(v['scope-write']);
  if ((scopeWrite.length || v['strict-scope']) && !scopeRead.length) {
    io.stderr.write('und serve: --scope-write and --strict-scope need --scope-read\n');
    return 2;
  }
  const auditFile = v.audit ?? env.auditLog;
  let handle;
  try {
    handle = await startServe({
      host: v.host ?? process.env.UND_SERVE_HOST ?? '127.0.0.1',
      port: int('port', v.port ?? process.env.UND_SERVE_PORT, 9222),
      token: token || undefined,
      maxSessions: int('max-sessions', v['max-sessions'], 4),
      idleTimeoutMs: int('idle-timeout', v['idle-timeout'], 300) * 1000,
      policy: {
        allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork,
        trustedHosts: v['trusted-host'],
        blockedHosts: orUndefined(csv([...(v['block-host'] ?? []), ...(v['blocked-hosts'] ?? [])])),
        allowedOrigins: orUndefined(csv([...(v['allow-origin'] ?? []), ...(v['allowed-origins'] ?? [])])),
        hintStyle: 'cli',
        scope: scopeRead.length ? { read: scopeRead, write: scopeWrite, subresources: v['strict-scope'] ? 'read' : 'any' } : undefined,
        audit: auditFile ? new JsonlAuditLog(auditFile) : undefined,
      },
      executablePath: env.chromiumExecutable,
      headless: v.headful || v.headed ? false : env.headless,
      sandbox: v.sandbox === true,
      chromiumArgs: [...envArgs, ...(v['chromium-arg'] ?? [])],
      allowOrigins: v['allow-ws-origin'],
      allowTracing: v['allow-tracing'] === true,
      allowHosts: [...(v['allow-host'] ?? []), ...(process.env.UND_SERVE_ALLOW_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean)],
      // Log lines quote request and page data: one line each, no control characters.
      onLog: (line) => io.stderr.write(`${new Date().toISOString()} ${sanitizeForTerminal(line, { singleLine: true })}\n`),
    });
  } catch (err) {
    io.stderr.write(`und serve: error: ${(err as Error).message}\n`);
    return 1;
  }
  io.stdout.write(`${handle.url}\n`);
  await new Promise<void>((resolve) => {
    const stop = (sig: string) => {
      io.stderr.write(`${new Date().toISOString()} received ${sig}, shutting down\n`);
      void handle.close().then(resolve);
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  });
  return 0;
}
