/**
 * `und mcp`: run the MCP server over stdio (default) or Streamable HTTP (`--http`).
 * stdout belongs to the protocol in stdio mode: every human-readable line goes to stderr.
 */
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readEnvConfig } from '../../config.js';
import { generateToken, startHttpServer } from '../../mcp/http.js';
import type { ActionSnapshot, Cap, ConfirmMode, McpServerOptions } from '../../mcp/options.js';
import { CAPS } from '../../mcp/options.js';
import { createMcpServer } from '../../mcp/server.js';
import { readAuditHead } from '../../policy/audit.js';
import { LiveHub } from '../../live/hub.js';
import { LiveServer } from '../../live/server.js';
import { VERSION } from '../../version.js';

export interface McpIO {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
}

export const MCP_HELP = `und mcp ${VERSION} — MCP server (stdio by default)

Usage:
  und mcp [options]                        stdio transport (for Claude Code / Desktop, Cursor, VS Code)
  und mcp --http [--port 8931] [options]   Streamable HTTP on http://127.0.0.1:<port>/mcp

Browser:
  --engine auto|lite|cdp|chromium     Engine (default auto, with escalation)
  --no-escalate                       Never switch engines automatically
  --headed | --headless               Show the browser window (needed for browser_handoff); default headless
  --cdp-endpoint <url>                CDP endpoint for the cdp engine
  --timeout <seconds>                 Navigation/action timeout (default 30; 0 = no limit)
  --isolated                          Fresh cookies every run (default)
  --profile <dir>                     Persistent profile: cookies saved in <dir>/storage-state.json
  --output-dir <dir>                  Where screenshots/PDFs are saved (default: <tmp>/und-mcp-output)

Policy:
  --allowed-origins <list>            Only navigate to these origins (comma-separated; e.g. example.com,*.example.org)
  --allowed-write-origins <list>      Only act (click/fill/...) on pages from these origins
  --blocked-hosts <list>              Never visit these hosts
  --allow-private-network             Permit localhost / private IPs (SSRF protection off)
  --confirm auto|token                auto: ask the user via MCP elicitation when the client supports it,
                                      else return a single-use confirm_token (default); token: always tokens
  --audit <file>                      Append a redacted, hash-chained JSONL audit log (und audit verify <file>);
                                      the head hash is printed at exit (und audit verify --expect-head)
                                      (alias: --audit-log)
  --scope-read <list>                 Task read scope: origins the agent may load pages from (comma-separated)
  --scope-write <list>                Task write scope: origins where state may change without confirmation
                                      (with --scope-read; default none = read-only task)
  --strict-scope                      Sub-resources (scripts, XHR, images) must also be in the read scope
  --sensitive <list>                  Origins whose logged-in state is sensitive (Rule of Two), or "all" to
                                      treat the whole session as sensitive
  --live                              Serve a loopback live view (screencast, confirmations, hand-off);
                                      browser_handoff then works headless. --live-port N (default random)

Snapshots:
  --snapshot-mode full|interactive|viewport   Mode for navigate/snapshot (default full)
  --snapshot-max-tokens N             Token budget for returned snapshots (default 5000; 0 = unlimited)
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
`;

const OPTIONS: ParseArgsConfig['options'] = {
  engine: { type: 'string' },
  'no-escalate': { type: 'boolean' },
  headed: { type: 'boolean' },
  headless: { type: 'boolean' },
  'cdp-endpoint': { type: 'string' },
  timeout: { type: 'string' },
  isolated: { type: 'boolean' },
  profile: { type: 'string' },
  'output-dir': { type: 'string' },
  'allowed-origins': { type: 'string', multiple: true },
  'allowed-write-origins': { type: 'string', multiple: true },
  'blocked-hosts': { type: 'string', multiple: true },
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

/** Placeholder until runMcpCommand binds it to the command's stderr. */
let liveLog: (url: string) => void = () => undefined;

/** Print the live view URL (it carries an access token) for the human on stderr, never to the model. */
function withLiveUrl<T extends { controller: { onLiveUrl: ((url: string) => void) | undefined } }>(m: T): T {
  m.controller.onLiveUrl = (url) => liveLog(url);
  return m;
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
  if (v.headed && v.headless) throw new UsageError('use either --headed or --headless');
  if (v.profile && v.isolated) throw new UsageError('use either --profile <dir> or --isolated');
  const env = readEnvConfig();
  const capsRaw = list(v.caps);
  const caps = (capsRaw.includes('all') ? [...CAPS] : capsRaw) as Cap[];
  for (const cap of caps) if (!(CAPS as readonly string[]).includes(cap)) throw new UsageError(`unknown cap "${cap}" (known: ${CAPS.join(', ')}, all)`);
  const uploadRoots = list(v['upload-root']);
  if (uploadRoots.length && !caps.includes('upload')) throw new UsageError('--upload-root needs --caps upload');
  const options: McpServerOptions = {
    engine: (v.engine as string | undefined) ?? env.engine ?? 'auto',
    escalate: !v['no-escalate'],
    headed: v.headed === true ? true : v.headless === true ? false : !env.headless,
    cdpEndpoint: (v['cdp-endpoint'] as string | undefined) ?? env.cdpEndpoint,
    timeoutMs: int('timeout', v.timeout, 30) * 1000,
    profileDir: v.profile as string | undefined,
    outputDir: v['output-dir'] as string | undefined,
    allowedOrigins: list(v['allowed-origins']),
    allowedWriteOrigins: list(v['allowed-write-origins']),
    blockedHosts: list(v['blocked-hosts']),
    allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork,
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
  if (v.live) options.live = { port: int('live-port', v['live-port'], 0) };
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
    help: v.help === true,
  };
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

export async function runMcpCommand(argv: string[], io: McpIO): Promise<number> {
  liveLog = (url) => io.stderr.write(`live view (watch, audit tail, hand-off; contains an access token, open it only on this machine): ${url}\n`);
  let cfg;
  try {
    cfg = parseMcpArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`und mcp: ${err.message}\n\n${MCP_HELP}`);
      return 2;
    }
    throw err;
  }
  if (cfg.help) {
    io.stdout.write(MCP_HELP);
    return 0;
  }

  if (cfg.http) {
    const generated = !cfg.http.token;
    const token = cfg.http.token ?? generateToken();
    if (token.length < 16) {
      io.stderr.write('und mcp: --token must be at least 16 characters\n');
      return 2;
    }
    // --live over HTTP: one live view for every session (fixed --live-port works with any number of sessions).
    const shared = cfg.options.live ? await startSharedLive(typeof cfg.options.live === 'object' ? (cfg.options.live.port ?? 0) : 0) : undefined;
    let running;
    try {
      running = await startHttpServer(() => withLiveUrl(createMcpServer(shared ? { ...cfg.options, liveShared: shared } : cfg.options)), { host: cfg.http.host, port: cfg.http.port, token, allowedOrigins: cfg.http.allowedOrigins });
    } catch (err) {
      await shared?.server.close().catch(() => undefined);
      throw err;
    }
    if (shared) liveLog(shared.server.url);
    io.stderr.write(`und mcp ${VERSION}: Streamable HTTP on ${running.url}\n`);
    if (generated) io.stderr.write(`bearer token (set UND_MCP_TOKEN or --token to fix it): ${token}\n`);
    if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.http.host)) io.stderr.write(`warning: bound to ${cfg.http.host}; the endpoint is reachable from the network (token still required)\n`);
    await waitForSignal();
    await running.close();
    if (shared) {
      await shared.server.close().catch(() => undefined);
      await shared.hub.close();
    }
    printAuditHead(cfg.options.auditLog, io);
    return 0;
  }

  const mcp = withLiveUrl(createMcpServer(cfg.options));
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    process.stdin.once('end', () => resolve());
    process.stdin.once('close', () => resolve());
  });
  await mcp.server.connect(transport);
  io.stderr.write(`und mcp ${VERSION}: ready on stdio (engine ${cfg.options.engine}${cfg.options.headed ? ', headed' : ''}${cfg.options.profileDir ? `, profile ${cfg.options.profileDir}` : ''})\n`);
  await Promise.race([closed, waitForSignal()]);
  await mcp.close();
  printAuditHead(cfg.options.auditLog, io);
  return 0;
}

/** Start the live view shared by all `--http` sessions. Exported for tests. */
export async function startSharedLive(port: number): Promise<{ hub: LiveHub; server: LiveServer }> {
  const hub = new LiveHub({});
  const server = new LiveServer(hub, { port });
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
