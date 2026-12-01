/**
 * Configuration of the MCP server (`und mcp`). Everything here is set by the operator
 * (CLI flags / embedding code), never by the model or by page content.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveHub } from '../live/hub.js';
import type { LiveServer } from '../live/server.js';
import type { SnapshotMode } from '../snapshot/types.js';

/** Optional tool groups, enabled with `--caps`. */
export const CAPS = ['pdf', 'evaluate', 'upload'] as const;
export type Cap = (typeof CAPS)[number];

/** How a needsConfirmation verdict reaches the human. */
export type ConfirmMode = 'auto' | 'token';

/** What tools that act on the page return afterwards. */
export type ActionSnapshot = 'diff' | 'interactive' | 'full' | 'none';

export interface McpServerOptions {
  /** 'auto' (default) or an engine name. */
  engine?: string;
  /** Allow automatic engine escalation. Default true. */
  escalate?: boolean;
  /** Show the browser window (JS engines). Default false. */
  headed?: boolean;
  /** Navigation allowlist (origin patterns, see Policy.allowedOrigins). */
  allowedOrigins?: string[];
  /** Pages on which state-changing actions may run (origin patterns). */
  allowedWriteOrigins?: string[];
  /** Hosts that are always blocked. */
  blockedHosts?: string[];
  /** Permit loopback / private targets (SSRF protection off). Default false. */
  allowPrivateNetwork?: boolean;
  /**
   * How policy refusals name the setting that would allow a request: library options ('api',
   * default) or `und mcp` command-line flags ('cli', e.g. "pass --allow-private-network").
   */
  hintStyle?: 'api' | 'cli';
  /** Directory for screenshots / PDFs saved to disk. */
  outputDir?: string;
  /**
   * Persistent profile directory. Cookies are loaded from and saved to
   * `<dir>/storage-state.json`. Unset (default) = isolated: nothing survives the process.
   */
  profileDir?: string;
  /** Snapshot mode used by browser_navigate / browser_snapshot by default. */
  snapshotMode?: Exclude<SnapshotMode, 'diff'>;
  /** Token budget for snapshots returned by tools. 0 = unlimited. */
  snapshotMaxTokens?: number;
  /** Snapshot returned after actions. Default 'diff'. */
  actionSnapshot?: ActionSnapshot;
  /** Optional tool groups. */
  caps?: Cap[];
  /** Directories browser_file_upload may read from (requires the `upload` cap). */
  uploadRoots?: string[];
  /** Max total bytes per browser_file_upload call. Default 10 MiB. */
  maxUploadBytes?: number;
  /** Confirmation channel. Default 'auto' (elicitation when the client supports it). */
  confirm?: ConfirmMode;
  /** How long a confirm_token stays valid (ms). Default 5 minutes. */
  confirmTokenTtlMs?: number;
  /** How long to wait for a human to answer an elicitation (ms). Default 5 minutes. */
  elicitationTimeoutMs?: number;
  /** Navigation / action timeout (ms). Default 30000. */
  timeoutMs?: number;
  /** CDP endpoint for the `cdp` engine. */
  cdpEndpoint?: string;
  /** JSONL audit log path (hash-chained; `und audit verify <file>`). */
  auditLog?: string;
  /** Declared task scope: origins the agent may read (navigate) and write (change state) on. */
  scope?: { read: string[]; write?: string[]; subresources?: 'any' | 'read' };
  /** Origins whose logged-in state counts as sensitive (Rule of Two). */
  sensitiveOrigins?: string[];
  /** Treat the whole session as having sensitive access (Rule of Two). */
  sensitive?: boolean;
  /**
   * Serve a loopback live view (screencast, audit tail, hand-off; approvals when the client has
   * no elicitation). `open`: open it in the system browser when a hand-off or approval waits
   * and nobody has it open.
   */
  live?: boolean | { port?: number; open?: boolean };
  /** File the live view URL was written to (`und mcp --live`); the model is told to point the user there. */
  liveUrlFile?: string;
  /**
   * How long a hand-off or a live view approval waits for someone to open the live view before
   * the model is told to send the user there (ms). Default 10000.
   */
  liveWaitMs?: number;
  /**
   * One live view shared by several MCP sessions (`und mcp --http --live`): the hub lists the
   * pages of every session and the server runs once, so a fixed `--live-port` works with any
   * number of sessions. Started and closed by the owner, not by the sessions.
   */
  liveShared?: { hub: LiveHub; server: LiveServer };
  /** Router memory: true (default, in the cache dir), false, or a file path. */
  memory?: boolean | string;
  /** Cache directory (router memory). */
  cacheDir?: string;
}

export interface ResolvedOptions extends Required<Omit<McpServerOptions, 'profileDir' | 'cdpEndpoint' | 'auditLog' | 'cacheDir' | 'allowedOrigins' | 'allowedWriteOrigins' | 'blockedHosts' | 'scope' | 'live' | 'liveShared' | 'liveUrlFile' | 'hintStyle'>> {
  hintStyle?: 'api' | 'cli';
  liveUrlFile?: string;
  liveShared?: McpServerOptions['liveShared'];
  scope?: McpServerOptions['scope'];
  live?: { port?: number; open?: boolean };
  profileDir?: string;
  cdpEndpoint?: string;
  auditLog?: string;
  cacheDir?: string;
  allowedOrigins: string[];
  allowedWriteOrigins: string[];
  blockedHosts: string[];
}

/**
 * Absolute path with the real (long) names: on Windows the temp directory is often reported in
 * 8.3 form (C:\Users\MAYANK~1\...), which is confusing in messages. Paths that do not exist
 * yet keep their resolved form below the nearest existing parent.
 */
export function realPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(realPath(parent), path.basename(abs));
  }
}

export function resolveOptions(o: McpServerOptions = {}): ResolvedOptions {
  return {
    engine: o.engine ?? 'auto',
    escalate: o.escalate ?? true,
    headed: o.headed ?? false,
    allowedOrigins: o.allowedOrigins ?? [],
    allowedWriteOrigins: o.allowedWriteOrigins ?? [],
    blockedHosts: o.blockedHosts ?? [],
    allowPrivateNetwork: o.allowPrivateNetwork ?? false,
    hintStyle: o.hintStyle,
    outputDir: realPath(o.outputDir ?? path.join(os.tmpdir(), 'und-mcp-output')),
    profileDir: o.profileDir ? realPath(o.profileDir) : undefined,
    snapshotMode: o.snapshotMode ?? 'full',
    snapshotMaxTokens: o.snapshotMaxTokens ?? 5000,
    actionSnapshot: o.actionSnapshot ?? 'diff',
    caps: [...new Set(o.caps ?? [])],
    uploadRoots: (o.uploadRoots ?? []).map((r) => path.resolve(r)),
    maxUploadBytes: o.maxUploadBytes ?? 10 * 1024 * 1024,
    confirm: o.confirm ?? 'auto',
    confirmTokenTtlMs: o.confirmTokenTtlMs ?? 5 * 60_000,
    elicitationTimeoutMs: o.elicitationTimeoutMs ?? 5 * 60_000,
    timeoutMs: o.timeoutMs ?? 30_000,
    cdpEndpoint: o.cdpEndpoint,
    auditLog: o.auditLog,
    memory: o.memory ?? true,
    cacheDir: o.cacheDir,
    scope: o.scope,
    sensitiveOrigins: o.sensitiveOrigins ?? [],
    sensitive: o.sensitive ?? false,
    live: o.live === true ? {} : o.live || (o.liveShared ? {} : undefined),
    liveShared: o.liveShared,
    liveUrlFile: o.liveUrlFile,
    liveWaitMs: o.liveWaitMs ?? 10_000,
  };
}
