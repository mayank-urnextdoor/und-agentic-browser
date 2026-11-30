/**
 * Append-only, tamper-evident audit log of every action (JSONL).
 *
 * Entries are redacted before they are written: values typed into fields are never logged
 * (only their length and, for vault secrets, the secret's name), URL credentials and
 * sensitive query parameters are masked, and free text passes through `redactText`.
 *
 * Each line carries `seq`, `prev` (the previous line's hash) and `hash` =
 * SHA-256 (or HMAC-SHA-256 with a key) over `prev` + the canonical JSON of the entry. Editing,
 * deleting, inserting or reordering lines breaks the chain, which `verifyAuditFile` /
 * `und audit verify <file>` detects. Without a key, someone who can rewrite the whole file
 * can recompute the chain; set `UND_AUDIT_KEY` (kept outside the log) to rule that out.
 *
 * A chain alone cannot show that its newest entries were cut off (the shorter log is still a
 * valid chain). Head anchoring closes that gap: record the head hash somewhere the writer of
 * the log cannot change (`und audit head <file>`, or the `audit head` line `und mcp` prints
 * at exit), then `und audit verify <file> --expect-head <hash>` fails if that entry is gone.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ActionKind } from './gate.js';
import { redact, REDACTED } from './redact.js';

export type AuditOutcome = 'ok' | 'error' | 'denied' | 'confirmed' | 'rejected' | 'blocked';

export interface AuditEntry {
  ts: string;
  sessionId: string;
  action: ActionKind | 'escalate' | 'close';
  outcome: AuditOutcome;
  engine?: string;
  url?: string;
  /** Where data would have gone (form action, request URL...). */
  destination?: string;
  method?: string;
  ref?: string;
  selector?: string;
  target?: { role: string; name?: string; secret?: boolean };
  valueLength?: number;
  /** Vault secret name used (never the value). */
  secretRef?: string;
  /** Rule ids that decided the outcome (`read-scope`, `taint`, `rule-of-two`, `gate`, `ssrf`...). */
  rules?: string[];
  reason?: string;
  error?: string;
  durationMs?: number;
  /** Chain fields (set by JsonlAuditLog). */
  seq?: number;
  prev?: string;
  hash?: string;
}

export interface AuditSink {
  /** Write one entry. Chaining sinks may return the entry as written (with seq/prev/hash). */
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- existing sinks return nothing
  write(entry: AuditEntry): void | AuditEntry | Promise<void | AuditEntry>;
  close?(): void | Promise<void>;
}

const SENSITIVE_PARAM = /(token|secret|password|passwd|pwd|api[-_]?key|apikey|auth|session|sig|signature|code|otp|key|credential)/i;

/** Mask credentials and sensitive query parameter values in a URL. */
export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return redact(raw);
  }
  if (u.username || u.password) {
    u.username = u.username ? REDACTED : '';
    u.password = u.password ? REDACTED : '';
  }
  for (const k of [...new Set(u.searchParams.keys())]) {
    if (SENSITIVE_PARAM.test(k)) u.searchParams.set(k, REDACTED);
  }
  return redact(u.href);
}

export function redactAuditEntry(e: AuditEntry): AuditEntry {
  const out: AuditEntry = { ...e };
  if (out.url) out.url = redactUrl(out.url);
  if (out.destination) out.destination = redactUrl(out.destination);
  if (out.reason) out.reason = redact(out.reason);
  if (out.error) out.error = redact(out.error).slice(0, 500);
  if (out.target) {
    out.target = { ...out.target };
    if (out.target.name) out.target.name = redact(out.target.name);
  }
  return out;
}

export const GENESIS_HASH = '0'.repeat(64);

/** JSON with object keys sorted recursively (stable input for hashing). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',') + ']';
  const keys = Object.keys(v as Record<string, unknown>)
    .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson((v as Record<string, unknown>)[k])).join(',') + '}';
}

export function chainHash(prev: string, entryWithoutHash: Omit<AuditEntry, 'hash'>, key?: string | Buffer): string {
  const data = prev + '\n' + canonicalJson(entryWithoutHash);
  return key ? crypto.createHmac('sha256', key).update(data).digest('hex') : crypto.createHash('sha256').update(data).digest('hex');
}

export interface JsonlAuditOptions {
  /** HMAC key for the chain (default: `UND_AUDIT_KEY` env, else plain SHA-256). */
  key?: string | Buffer;
  /** Warn on stderr (once per process) when the chain is unkeyed. Default true. */
  warnUnkeyed?: boolean;
  /** Extra redaction applied to every serialized line (e.g. a SecretRegistry scrub). */
  scrub?: (line: string) => string;
}

/** Writes one hash-chained JSON object per line. Creates parent directories as needed and continues an existing chain. */
let warnedUnkeyed = false;

export class JsonlAuditLog implements AuditSink {
  readonly file: string;
  private readonly key: string | Buffer | undefined;
  private readonly scrub: ((s: string) => string) | undefined;
  private prev = GENESIS_HASH;
  private seq = 0;

  /** File size after our last read/write: if it changed, another writer appended (resync). */
  private knownSize = -1;

  constructor(file: string, opts: JsonlAuditOptions = {}) {
    this.file = path.resolve(file);
    this.key = opts.key ?? (process.env.UND_AUDIT_KEY || undefined);
    if (!this.key && opts.warnUnkeyed !== false && !warnedUnkeyed) {
      warnedUnkeyed = true;
      process.stderr.write(`und: warning: audit log ${this.file} is unkeyed (UND_AUDIT_KEY not set): it detects accidental corruption only; anyone who can write the file can rewrite the whole chain.\n`);
    }
    this.scrub = opts.scrub;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.syncTail();
  }

  /**
   * Continue from the file's current last entry. Runs on open and before every write when the
   * file grew behind our back (another log instance or process appending to the same file, e.g.
   * several `und mcp --http` sessions sharing one `--audit` file), so the chain never forks.
   */
  private syncTail(): void {
    let size: number;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      this.knownSize = 0;
      return;
    }
    if (size === this.knownSize) return;
    this.knownSize = size;
    const tail = readTail(this.file, size);
    const lines = tail.split('\n').filter((l) => l.trim());
    const last = lines[lines.length - 1];
    if (!last) return;
    try {
      const e = JSON.parse(last) as AuditEntry;
      if (typeof e.hash === 'string' && typeof e.seq === 'number') {
        this.prev = e.hash;
        this.seq = e.seq + 1;
      }
    } catch {
      /* unchained/corrupt tail: start a new chain segment; verify will report it */
    }
  }

  write(entry: AuditEntry): AuditEntry {
    this.syncTail();
    const clean = redactAuditEntry(entry);
    delete clean.hash;
    let body: Omit<AuditEntry, 'hash'> = { ...clean, seq: this.seq, prev: this.prev };
    if (this.scrub) body = JSON.parse(this.scrub(JSON.stringify(body))) as Omit<AuditEntry, 'hash'>;
    const hash = chainHash(this.prev, body, this.key);
    const written = { ...body, hash } as AuditEntry;
    fs.appendFileSync(this.file, JSON.stringify(written) + '\n', 'utf8');
    this.prev = hash;
    this.seq++;
    return written;
  }

  /** Hash of the newest entry (publish it elsewhere to detect truncation). */
  head(): string {
    this.syncTail();
    return this.prev;
  }

  /** Number of entries in the chain (including entries from earlier runs). */
  get entries(): number {
    this.syncTail();
    return this.seq;
  }
}

/** Last few KiB of a file (enough for the final JSONL line). */
function readTail(file: string, size: number): string {
  const len = Math.min(size, 256 * 1024);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, size - len);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString('utf8');
}

/** Head hash and entry count of an audit file, from its last line (no verification). */
export function readAuditHead(file: string): { head: string; entries: number } {
  const log = new JsonlAuditLog(file);
  return { head: log.head(), entries: log.entries };
}

export interface AuditVerifyResult {
  ok: boolean;
  entries: number;
  head: string;
  /** 1-based line number of the first problem. */
  line?: number;
  reason?: string;
  /**
   * With `expectHead`: where the anchored entry was found. `entriesAfter` counts entries
   * appended after it (0 = the anchor is still the head).
   */
  anchor?: { seq: number; entriesAfter: number };
}

export interface AuditVerifyOptions {
  /**
   * A head hash recorded earlier (`und audit head`, or the hash `und mcp` prints at exit). The
   * log must still contain that entry; entries appended after it are fine. This detects
   * deletion of the newest entries (truncation), which the chain alone cannot.
   */
  expectHead?: string;
}

/** Verify a hash-chained JSONL audit file (optionally against a previously recorded head hash). */
export function verifyAuditFile(file: string, key?: string | Buffer, opts: AuditVerifyOptions = {}): AuditVerifyResult {
  const hashes: string[] = [];
  const r = verifyChain(file, key, hashes);
  const want = opts.expectHead?.trim().toLowerCase();
  if (!r.ok || want === undefined) return r;
  if (!/^[0-9a-f]{64}$/.test(want)) return { ...r, ok: false, reason: 'expected head is not a 64-character hex hash' };
  if (want === GENESIS_HASH) return { ...r, anchor: { seq: -1, entriesAfter: r.entries } };
  const at = hashes.indexOf(want);
  if (at < 0) {
    return { ...r, ok: false, reason: `expected head ${want.slice(0, 16)}... is not in the log: entries were deleted from the end, or the log was rewritten` };
  }
  return { ...r, anchor: { seq: at, entriesAfter: hashes.length - 1 - at } };
}

function verifyChain(file: string, key: string | Buffer | undefined, hashes: string[]): AuditVerifyResult {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  let prev = GENESIS_HASH;
  let seq = 0;
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.trim()) {
      if (i === lines.length - 1) continue;
      return { ok: false, entries: count, head: prev, line: i + 1, reason: 'blank line inside the log' };
    }
    let e: AuditEntry;
    try {
      e = JSON.parse(raw) as AuditEntry;
    } catch {
      return { ok: false, entries: count, head: prev, line: i + 1, reason: 'line is not valid JSON' };
    }
    if (typeof e.hash !== 'string' || typeof e.seq !== 'number' || typeof e.prev !== 'string') {
      return { ok: false, entries: count, head: prev, line: i + 1, reason: 'entry has no hash chain fields' };
    }
    if (e.seq !== seq) return { ok: false, entries: count, head: prev, line: i + 1, reason: `sequence gap: expected ${seq}, found ${e.seq} (lines deleted, inserted or reordered)` };
    if (e.prev !== prev) return { ok: false, entries: count, head: prev, line: i + 1, reason: 'prev hash does not match the previous entry' };
    const { hash, ...body } = e;
    const expect = chainHash(prev, body, key);
    if (expect !== hash) return { ok: false, entries: count, head: prev, line: i + 1, reason: key ? 'hash mismatch (entry modified, or wrong key)' : 'hash mismatch (entry modified, or the log was written with a key: set UND_AUDIT_KEY)' };
    hashes.push(hash);
    prev = hash;
    seq++;
    count++;
  }
  return { ok: true, entries: count, head: prev };
}

/** Keeps entries in memory (tests, embedding). */
export class MemoryAuditLog implements AuditSink {
  readonly entries: AuditEntry[] = [];
  write(entry: AuditEntry): void {
    this.entries.push(redactAuditEntry(entry));
  }
}

export const nullAuditSink: AuditSink = { write: () => undefined };
