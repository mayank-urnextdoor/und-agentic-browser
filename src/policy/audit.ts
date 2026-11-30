/**
 * Append-only audit log of every action (JSONL). Entries are redacted before they are
 * written: values typed into fields are never logged (only their length), URL credentials
 * and sensitive query parameters are masked, and free text passes through `redactText`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ActionKind } from './gate.js';
import { redact, REDACTED } from './redact.js';

export type AuditOutcome = 'ok' | 'error' | 'denied' | 'confirmed' | 'rejected';

export interface AuditEntry {
  ts: string;
  sessionId: string;
  action: ActionKind | 'escalate' | 'close';
  outcome: AuditOutcome;
  engine?: string;
  url?: string;
  ref?: string;
  selector?: string;
  target?: { role: string; name?: string; secret?: boolean };
  valueLength?: number;
  reason?: string;
  error?: string;
  durationMs?: number;
}

export interface AuditSink {
  write(entry: AuditEntry): void | Promise<void>;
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
  if (out.reason) out.reason = redact(out.reason);
  if (out.error) out.error = redact(out.error).slice(0, 500);
  if (out.target) {
    out.target = { ...out.target };
    if (out.target.name) out.target.name = redact(out.target.name);
  }
  return out;
}

/** Writes one JSON object per line. Creates parent directories as needed. */
export class JsonlAuditLog implements AuditSink {
  readonly file: string;
  constructor(file: string) {
    this.file = path.resolve(file);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }
  write(entry: AuditEntry): void {
    fs.appendFileSync(this.file, JSON.stringify(redactAuditEntry(entry)) + '\n', 'utf8');
  }
}

/** Keeps entries in memory (tests, embedding). */
export class MemoryAuditLog implements AuditSink {
  readonly entries: AuditEntry[] = [];
  write(entry: AuditEntry): void {
    this.entries.push(redactAuditEntry(entry));
  }
}

export const nullAuditSink: AuditSink = { write: () => undefined };
