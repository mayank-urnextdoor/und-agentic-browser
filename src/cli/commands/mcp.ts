/**
 * `und mcp`: run the MCP server over stdio (default) or Streamable HTTP (`--http`).
 * stdout belongs to the protocol in stdio mode: every human-readable line goes to stderr.
 *
 * Startup speed matters (clients wait for `initialize`): only the MCP SDK and the server's
 * own small modules load here; the browser layer, Playwright and the policy load on the first
 * tool call, the HTTP transport and the live view only when their flags are used.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { readEnvConfig } from '../../config.js';
import type { LiveHub } from '../../live/hub.js';
import type { LiveServer } from '../../live/server.js';
import type { ActionSnapshot, Cap, ConfirmMode, McpServerOptions } from '../../mcp/options.js';
import { CAPS } from '../../mcp/options.js';
import { readAuditHead } from '../../policy/audit.js';
import { VERSION } from '../../version.js';

export interface McpIO {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
}

/** Engines `--engine` accepts (built-ins; `auto` = router). Kept here so startup does not load the engines. */
export const MCP_ENGINES = ['auto', 'lite', 'obscura', 'lightpanda', 'cdp', 'chromium'] as const;

export const MCP_HELP = `und mcp ${VERSION} — MCP server (stdio by default)

Usage:
  und mcp [options]                        stdio transport (for Claude Code / Desktop, Cursor, VS Code)
  und mcp --http [--port 8931] [options]   Streamable HTTP on http://127.0.0.1:<port>/mcp

Browser:
  --engine <name>                     auto (default: cheapest engine first, escalates when a page needs more),
                                      lite, obscura, lightpanda, cdp or chromium
  --no-escalate                       Never switch engines automatically
  --headed | --headless               Show a browser window (one way to make browser_handoff work); default headless
                                      (alias --headful)
  --cdp-endpoint <url>                CDP endpoint for the cdp engine
  --timeout <seconds>                 Navigation/action timeout (default 30; 0 = no limit)
  --isolated                          Fresh cookies every run (default)
  --profile <dir>                     Persistent profile: cookies saved in <dir>/storage-state.json
  --output-dir <dir>                  Where screenshots/PDFs are saved (default: <tmp>/und-mcp-output)

Human in the loop:
  --confirm auto|token                auto (default): ask the user in the client (MCP elicitation) when it
                                      supports it, else in the live view (with --live), else return a
                                      single-use confirm_token for the model to relay; token: always tokens
  --live                              Loopback live view in the user's browser: watch the pages, audit tail,
                                      hand-offs (browser_handoff works headless) and, when the client cannot
                                      ask, approvals. Its URL carries an access token: printed on stderr at
                                      startup and written owner-only to <cache>/live/mcp-<pid>.url
  --live-port N                       Live view port (default random)
  --live-open                         Open the live view in the default browser when a hand-off or an approval
                                      is waiting and nobody has it open

Policy:
  --allowed-origins <list>            Only navigate to these origins (comma-separated; e.g. example.com,*.example.org)
                                      (alias --allow-origin, repeatable)
  --allowed-write-origins <list>      Only act (click/fill/...) on pages from these origins
  --blocked-hosts <list>              Never visit these hosts (alias --block-host, repeatable); also matches
                                      them with a trailing dot (localhost.) or in Unicode / punycode form
  --allow-private-network             Permit localhost / private IPs (SSRF protection off)
  --audit <file>                      Append a redacted, hash-chained JSONL audit log (und audit verify <file>);
                                      the head hash is printed at exit (und audit verify --expect-head)
                                      (alias: --audit-log)
  --scope-read <list>                 Task read scope: origins the agent may load pages from (comma-separated)
  --scope-write <list>                Task write scope: origins where state may change without confirmation
                                      (with --scope-read; default none = read-only task)
  --strict-scope                      Sub-resources (scripts, XHR, images) must also be in the read scope
  --sensitive <list>                  Origins whose logged-in state is sensitive (Rule of Two), or "all" to
                                      treat the whole session as sensitive

Snapshots:
  --snapshot-mode full|interactive|viewport   Mode for navigate/snapshot (default full)
  --snapshot-max-tokens N             Budget for each returned snapshot, header and warnings included
                                      (default 5000; 0 = unlimited)
  --action-snapshot diff|interactive|full|none   What actions return (default diff)

Optional tools:
  --caps <list>                       Enable tool groups: ${CAPS.join(', ')} (or "all")
  --upload-root <dir>                 Directory browser_file_upload may read from (repeatable; needs --caps upload)

HTTP:
  --http                              Use Streamable HTTP instead of stdio
  --port N                            Port (default 8931; 0 = random)
  --host <addr>                       Bind address (default 127.0.0.1; anything else is reachable from the network)
  --token <token>                     Bearer token (or UND_MCP_TOKEN); generated and printed if absent
  --allowed-http-origin <origin>      Browser Origin allowed to call the endpoint (repeatable)

Environment: UND_ENGINE, UND_ALLOW_PRIVATE_NETWORK, UND_CDP_ENDPOINT, UND_HEADLESS, UND_AUDIT_LOG, UND_CACHE_DIR,
UND_OBSCURA_BIN, UND_LIGHTPANDA_BIN, UND_MCP_TOKEN. Flags win.
`;

const OPTIONS: ParseArgsConfig['options'] = {
  engine: { type: 'string' },
  'no-escalate': { type: 'boolean' },
  headed: { type: 'boolean' },
  headful: { type: 'boolean' },
  headless: { type: 'boolean' },
  'cdp-endpoint': { type: 'string' },
  timeout: { type: 'string' },
  isolated: { type: 'boolean' },
  profile: { type: 'string' },
  'output-dir': { type: 'string' },
  'allowed-origins': { type: 'string', multiple: true },
  'allow-origin': { type: 'string', multiple: true },
  'allowed-write-origins': { type: 'string', multiple: true },
  'blocked-hosts': { type: 'string', multiple: true },
  'block-host': { type: 'string', multiple: true },
  'allow-private-network': { type: 'boolean' },
  confirm: { type: 'string' },
  'audit-log': { type: 'string' },
  audit: { type: 'string' },
  'scope-read': { type: 'string', multiple: true },
  'scope-write': { type: 'string', multiple: true },
  'strict-scope': { type: 'boolean' },
  sensitive: { type: 'string', multiple: true },
  live: { type: 'boolean' },
  'live-port': { type: 'string' },
  'live-open': { type: 'boolean' },
  'snapshot-mode': { type: 'string' },
  'snapshot-max-tokens': { type: 'string' },
  'action-snapshot': { type: 'string' },
  caps: { type: 'string', multiple: true },
  'upload-root': { type: 'string', multiple: true },
  http: { type: 'boolean' },
  port: { type: 'string' },
  host: { type: 'string' },
  token: { type: 'string' },
  'allowed-http-origin': { type: 'string', multiple: true },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

const list = (v: unknown): string[] =>
  ((v as string[] | undefined) ?? [])
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

function pick<T extends string>(name: string, v: unknown, allowed: readonly string[], dflt: T): T {
  if (v === undefined) return dflt;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new UsageError(`--${name} must be one of: ${allowed.join(', ')}`);
  return v as T;
}

function int(name: string, v: unknown, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a non-negative integer`);
  return n;
}

/** Parse `und mcp` flags into server options + transport settings. Exported for tests. */
export function parseMcpArgs(argv: string[]): { options: McpServerOptions; http?: { host: string; port: number; token?: string; allowedOrigins: string[] }; help: boolean } {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false, strict: true });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const v = parsed.values as Record<string, unknown>;
  if (v.help) return { options: {}, help: true };
  if (v.headful) v.headed = true;
  if (v.headed && v.headless) throw new UsageError('use either --headed or --headless');
  if (v.profile && v.isolated) throw new UsageError('use either --profile <dir> or --isolated');
  const env = readEnvConfig();
  const engine = (v.engine as string | undefined) ?? env.engine ?? 'auto';
  if (!(MCP_ENGINES as readonly string[]).includes(engine)) {
    throw new UsageError(`unknown engine "${engine}"${v.engine === undefined ? ' (from UND_ENGINE)' : ''}; use one of: ${MCP_ENGINES.join(', ')}`);
  }
  const capsRaw = list(v.caps);
  const caps = (capsRaw.includes('all') ? [...CAPS] : capsRaw) as Cap[];
  for (const cap of caps) if (!(CAPS as readonly string[]).includes(cap)) throw new UsageError(`unknown cap "${cap}" (known: ${CAPS.join(', ')}, all)`);
  const uploadRoots = list(v['upload-root']);
  if (uploadRoots.length && !caps.includes('upload')) throw new UsageError('--upload-root needs --caps upload');
  const options: McpServerOptions = {
    engine,
    escalate: !v['no-escalate'],
    headed: v.headed === true ? true : v.headless === true ? false : !env.headless,
    cdpEndpoint: (v['cdp-endpoint'] as string | undefined) ?? env.cdpEndpoint,
    timeoutMs: int('timeout', v.timeout, 30) * 1000,
    profileDir: v.profile as string | undefined,
    outputDir: v['output-dir'] as string | undefined,
    allowedOrigins: [...list(v['allowed-origins']), ...list(v['allow-origin'])],
    allowedWriteOrigins: list(v['allowed-write-origins']),
    blockedHosts: [...list(v['blocked-hosts']), ...list(v['block-host'])],
    allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork,
    // Refusals name `und mcp` flags (--allow-private-network), not library options.
    hintStyle: 'cli',
    confirm: pick<ConfirmMode>('confirm', v.confirm, ['auto', 'token'], 'auto'),
    auditLog: (v.audit as string | undefined) ?? (v['audit-log'] as string | undefined) ?? env.auditLog,
    snapshotMode: pick<'full' | 'interactive' | 'viewport'>('snapshot-mode', v['snapshot-mode'], ['full', 'interactive', 'viewport'], 'full'),
    snapshotMaxTokens: int('snapshot-max-tokens', v['snapshot-max-tokens'], 5000),
    actionSnapshot: pick<ActionSnapshot>('action-snapshot', v['action-snapshot'], ['diff', 'interactive', 'full', 'none'], 'diff'),
    caps,
    uploadRoots,
  };
  const scopeRead = list(v['scope-read']);
  const scopeWrite = list(v['scope-write']);
  if (scopeWrite.length && !scopeRead.length) throw new UsageError('--scope-write needs --scope-read');
  if (v['strict-scope'] && !scopeRead.length) throw new UsageError('--strict-scope needs --scope-read');
  if (scopeRead.length) options.scope = { read: scopeRead, write: scopeWrite, subresources: v['strict-scope'] ? 'read' : 'any' };
  const sensitive = list(v.sensitive);
  if (sensitive.includes('all')) options.sensitive = true;
  const sensitiveOrigins = sensitive.filter((x) => x !== 'all');
  if (sensitiveOrigins.length) options.sensitiveOrigins = sensitiveOrigins;
  if (v['live-port'] !== undefined && !v.live) throw new UsageError('--live-port needs --live');
  if (v['live-open'] && !v.live) throw new UsageError('--live-open needs --live');
  if (v.live) options.live = { port: int('live-port', v['live-port'], 0), ...(v['live-open'] ? { open: true } : {}) };
  const httpOn = v.http === true;
  if (!httpOn && (v.port !== undefined || v.host !== undefined || v.token !== undefined || v['allowed-http-origin'] !== undefined)) {
    throw new UsageError('--port, --host, --token and --allowed-http-origin need --http');
  }
  return {
    options,
    http: httpOn
      ? {
          host: (v.host as string | undefined) ?? '127.0.0.1',
          port: int('port', v.port, 8931),
          token: (v.token as string | undefined) ?? (process.env.UND_MCP_TOKEN || undefined),
          allowedOrigins: list(v['allowed-http-origin']),
        }
      : undefined,
    help: false,
  };
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

/**
 * Write the live view URL owner-only (file 0600 in a 0700 directory; on Windows the per-user
 * cache directory's ACL applies) so users of clients that hide server logs can find it.
 * Returns the path, or undefined if it could not be written.
 *
 * The file is created fresh every time (whatever is at that path, file or symlink, is removed,
 * then it is opened with O_CREAT|O_EXCL, plus O_NOFOLLOW on POSIX), so nothing planted there
 * can redirect the write. On POSIX the directory must be a real directory owned by this user;
 * it is tightened to 0700 when it is not already.
 */
export function writeLiveUrlFile(url: string, dir = path.join(readEnvConfig().cacheDir, 'live')): string | undefined {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return undefined;
      if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    }
    const file = path.join(dir, `mcp-${process.pid}.url`);
    fs.rmSync(file, { force: true });
    const nofollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow, 0o600);
    try {
      fs.writeSync(fd, `${url}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return fs.realpathSync.native(file);
  } catch {
    return undefined;
  }
}

export async function runMcpCommand(argv: string[], io: McpIO): Promise<number> {
  let cfg;
  try {
    cfg = parseMcpArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`und mcp: ${err.message}\nRun "und mcp --help" for all options.\n`);
      return 2;
    }
    throw err;
  }
  if (cfg.help) {
    io.stdout.write(MCP_HELP);
    return 0;
  }
  const { createMcpServer } = await import('../../mcp/server.js');

  // --live: one live view for the whole process, started now so its URL is known before the
  // first tool call (and, over HTTP, shared by every session: a fixed --live-port works).
  let shared: { hub: LiveHub; server: LiveServer } | undefined;
  let liveFile: string | undefined;
  if (cfg.options.live) {
    const live = typeof cfg.options.live === 'object' ? cfg.options.live : {};
    shared = await startSharedLive(live.port ?? 0, { confirmTimeoutMs: 5 * 60_000 });
    const server = shared.server;
    liveFile = writeLiveUrlFile(server.url);
    io.stderr.write(`live view (watch, audit tail, hand-offs, approvals; open it only on this machine; each link works once, a fresh one is printed when needed): ${server.url}\n`);
    if (liveFile) io.stderr.write(`live view URL also written to ${liveFile} (owner-only; kept current; removed at exit)\n`);
    // Each link works once: keep the file current, and print the current link when it is needed.
    server.onUrl = (next) => {
      if (liveFile) writeLiveUrlFile(next);
    };
    shared.hub.events.on('pending', () => io.stderr.write(`waiting for approval in the live view: ${server.url}\n`));
    shared.hub.events.on('handoff', () => io.stderr.write(`waiting for the user to finish a hand-off in the live view: ${server.url}\n`));
  }
  const serverOptions: McpServerOptions = shared ? { ...cfg.options, liveShared: shared, liveUrlFile: liveFile } : cfg.options;
  const cleanup = async () => {
    if (liveFile) fs.rmSync(liveFile, { force: true });
    if (shared) {
      await shared.server.close().catch(() => undefined);
      await shared.hub.close();
    }
  };

  if (cfg.http) {
    const { generateToken, startHttpServer } = await import('../../mcp/http.js');
    const generated = !cfg.http.token;
    const token = cfg.http.token ?? generateToken();
    if (token.length < 16) {
      io.stderr.write('und mcp: --token must be at least 16 characters\n');
      await cleanup();
      return 2;
    }
    let running;
    try {
      running = await startHttpServer(() => createMcpServer(serverOptions), { host: cfg.http.host, port: cfg.http.port, token, allowedOrigins: cfg.http.allowedOrigins });
    } catch (err) {
      await cleanup();
      throw err;
    }
    io.stderr.write(`und mcp ${VERSION}: Streamable HTTP on ${running.url}\n`);
    if (generated) io.stderr.write(`bearer token (set UND_MCP_TOKEN or --token to fix it): ${token}\n`);
    if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.http.host)) io.stderr.write(`warning: bound to ${cfg.http.host}; the endpoint is reachable from the network (token still required)\n`);
    await waitForSignal();
    await running.close();
    await cleanup();
    printAuditHead(cfg.options.auditLog, io);
    return 0;
  }

  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const mcp = createMcpServer(serverOptions);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    process.stdin.once('end', () => resolve());
    process.stdin.once('close', () => resolve());
  });
  await mcp.server.connect(transport);
  io.stderr.write(`und mcp ${VERSION}: ready on stdio (engine ${cfg.options.engine}${cfg.options.headed ? ', headed' : ''}${cfg.options.profileDir ? `, profile ${cfg.options.profileDir}` : ''}${shared ? ', live view' : ''})\n`);
  await Promise.race([closed, waitForSignal()]);
  await mcp.close();
  await cleanup();
  printAuditHead(cfg.options.auditLog, io);
  return 0;
}

/** Start the live view shared by the process's MCP sessions. Exported for tests. */
export async function startSharedLive(port: number, hubOptions: { confirmTimeoutMs?: number } = {}): Promise<{ hub: LiveHub; server: LiveServer }> {
  const [{ LiveHub: Hub }, { LiveServer: Server }] = await Promise.all([import('../../live/hub.js'), import('../../live/server.js')]);
  const hub = new Hub(hubOptions);
  const server = new Server(hub, { port });
  try {
    await server.start();
  } catch (err) {
    await hub.close();
    throw err;
  }
  return { hub, server };
}

/**
 * Print the audit chain head at exit. Recorded outside the log, it lets
 * `und audit verify <file> --expect-head <hash>` detect deletion of the newest entries.
 */
export function printAuditHead(file: string | undefined, io: McpIO): void {
  if (!file) return;
  try {
    const h = readAuditHead(file);
    io.stderr.write(`audit head ${h.head} (${h.entries} entries in ${file}); record it elsewhere and check later with: und audit verify ${JSON.stringify(file)} --expect-head ${h.head}
`);
  } catch (err) {
    io.stderr.write(`audit head unavailable: ${(err as Error).message}
`);
  }
}
