/**
 * `und audit verify <file> [--expect-head <hash>]`: check the hash chain of a JSONL audit log,
 * optionally against a head hash recorded earlier (detects deletion of the newest entries).
 * `und audit head <file>`: verify the chain and print its head hash, to record elsewhere.
 * Exit 0 if intact, 1 if tampered, 2 on usage errors. Uses `UND_AUDIT_KEY` for HMAC logs.
 */
import fs from 'node:fs';
import { verifyAuditFile } from '../../policy/audit.js';

interface IO {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
}

const USAGE = `Usage:
  und audit verify <file> [--expect-head <hash>]
                              Verify a tamper-evident audit log (set UND_AUDIT_KEY for HMAC-keyed logs).
                              --expect-head: a head hash recorded earlier; fails if that entry is gone
                              (newest entries deleted or log rewritten). Later entries are allowed.
  und audit head <file>       Verify the chain and print its head hash (record it outside the log)

Exit codes: 0 intact, 1 tampered, 2 usage.
`;

function parse(args: string[]): { sub: string; file: string; expectHead?: string } | undefined {
  const [sub, ...rest] = args;
  if (sub !== 'verify' && sub !== 'head') return undefined;
  let file: string | undefined;
  let expectHead: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--expect-head' && sub === 'verify') {
      expectHead = rest[++i];
      if (!expectHead) return undefined;
    } else if (a.startsWith('--expect-head=') && sub === 'verify') {
      expectHead = a.slice('--expect-head='.length);
    } else if (!a.startsWith('--') && file === undefined) {
      file = a;
    } else {
      return undefined;
    }
  }
  return file ? { sub, file, expectHead } : undefined;
}

export async function cmdAudit(args: string[], io: IO, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.stdout.write(USAGE);
    return 0;
  }
  const p = parse(args);
  if (!p) {
    io.stderr.write(USAGE);
    return 2;
  }
  if (!fs.existsSync(p.file)) {
    io.stderr.write(`und: no such file: ${p.file}\n`);
    return 2;
  }
  const key = env.UND_AUDIT_KEY || undefined;
  const r = verifyAuditFile(p.file, key, { expectHead: p.expectHead });
  if (!r.ok) {
    io.stdout.write(r.line !== undefined ? `TAMPERED: line ${r.line}: ${r.reason} (${r.entries} entries verified before it)\n` : `TAMPERED: ${r.reason} (${r.entries} entries, head ${r.head})\n`);
    return 1;
  }
  if (p.sub === 'head') {
    io.stdout.write(`${r.head}\n`);
    io.stderr.write(`${r.entries} entries, hash chain intact${key ? ' (HMAC)' : ''}\n`);
    return 0;
  }
  let anchor = '';
  if (r.anchor) anchor = r.anchor.entriesAfter === 0 ? ' Expected head matches.' : ` Expected head found at seq ${r.anchor.seq}; ${r.anchor.entriesAfter} entries were appended after it.`;
  io.stdout.write(`OK: ${r.entries} entries, hash chain intact${key ? ' (HMAC)' : ' (unkeyed: detects accidental corruption only; anyone who can write the file can rebuild the chain. Set UND_AUDIT_KEY for tamper evidence)'}. head ${r.head}${anchor}\n`);
  return 0;
}
