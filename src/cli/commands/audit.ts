/**
 * `und audit verify <file>`: check the hash chain of a JSONL audit log.
 * Exit 0 if intact, 1 if tampered, 2 on usage errors. Uses `UND_AUDIT_KEY` for HMAC logs.
 */
import fs from 'node:fs';
import { verifyAuditFile } from '../../policy/audit.js';

interface IO {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
}

const USAGE = `Usage:
  und audit verify <file>     Verify a tamper-evident audit log (set UND_AUDIT_KEY for HMAC-keyed logs)
`;

export async function cmdAudit(args: string[], io: IO, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [sub, file, ...extra] = args;
  if (sub !== 'verify' || !file || extra.length) {
    io.stderr.write(USAGE);
    return 2;
  }
  if (!fs.existsSync(file)) {
    io.stderr.write(`und: no such file: ${file}\n`);
    return 2;
  }
  const r = verifyAuditFile(file, env.UND_AUDIT_KEY || undefined);
  if (r.ok) {
    io.stdout.write(`OK: ${r.entries} entries, hash chain intact${env.UND_AUDIT_KEY ? ' (HMAC)' : ' (unkeyed: detects accidental corruption only; anyone who can write the file can rebuild the chain. Set UND_AUDIT_KEY for tamper evidence)'}. head ${r.head}\n`);
    return 0;
  }
  io.stdout.write(`TAMPERED: line ${r.line}: ${r.reason} (${r.entries} entries verified before it)\n`);
  return 1;
}
