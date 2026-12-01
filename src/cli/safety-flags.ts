/**
 * Safety flags shared by the commands that drive pages (`fetch`, `scrape`, `live`, `replay`;
 * `und mcp` and `und serve` have their own parsers with the same names). They map onto
 * PolicyOptions: task scope, sensitive origins (Rule of Two), host blocklist / origin
 * allowlist and the hash-chained audit log.
 *
 * Flag spellings are unified across commands: `--block-host` / `--blocked-hosts` and
 * `--allow-origin` / `--allowed-origins` are aliases (repeatable and comma-separated alike).
 */
import type { ParseArgsConfig } from 'node:util';
import { JsonlAuditLog } from '../policy/audit.js';
import type { PolicyOptions } from '../policy/policy.js';
import { UsageError } from './common.js';

export const SAFETY_OPTIONS = {
  'scope-read': { type: 'string', multiple: true },
  'scope-write': { type: 'string', multiple: true },
  'strict-scope': { type: 'boolean' },
  sensitive: { type: 'string', multiple: true },
  audit: { type: 'string' },
  'block-host': { type: 'string', multiple: true },
  'blocked-hosts': { type: 'string', multiple: true },
  'allow-origin': { type: 'string', multiple: true },
  'allowed-origins': { type: 'string', multiple: true },
} as const satisfies ParseArgsConfig['options'];

export const SAFETY_HELP = `safety options (fetch, scrape, live, replay; same names in und mcp / und serve):
  --scope-read <origins>              Task read scope (comma-separated): pages outside it are not loaded
  --scope-write <origins>             Task write scope: state changes elsewhere need confirmation
  --strict-scope                      Sub-resources (scripts, XHR, images) must also be in the read scope
  --sensitive <origins|all>           Origins whose logged-in state is sensitive (Rule of Two); "all" = whole session
  --block-host <hosts>                Never load these hosts, e.g. *.ads.example (alias --blocked-hosts); also
                                      matches them written with a trailing dot or in Unicode / punycode form
  --allow-origin <origins>            Only navigate to these origins (alias --allowed-origins)
  --audit <file>                      Hash-chained JSONL audit log (verify with: und audit verify <file>)
`;

/** A usage error in the safety flags (exit code 2). */
export class SafetyFlagError extends UsageError {}

const csv = (...vs: unknown[]): string[] =>
  vs
    .flatMap((v) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []) as string[])
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Policy options from parsed safety flags. Always sets `hintStyle: 'cli'`, so refusal
 * messages name command-line flags (`--allow-private-network`) instead of library options.
 */
export function safetyPolicyOptions(v: Record<string, unknown>, envAuditLog?: string): Partial<PolicyOptions> {
  const out: Partial<PolicyOptions> = { hintStyle: 'cli' };
  const read = csv(v['scope-read']);
  const write = csv(v['scope-write']);
  if ((write.length || v['strict-scope']) && !read.length) throw new SafetyFlagError('--scope-write and --strict-scope need --scope-read');
  if (read.length) out.scope = { read, write, subresources: v['strict-scope'] ? 'read' : 'any' };
  const sensitive = csv(v.sensitive);
  if (sensitive.includes('all')) out.sensitive = true;
  const origins = sensitive.filter((s) => s !== 'all');
  if (origins.length) out.sensitiveOrigins = origins;
  const blocked = csv(v['block-host'], v['blocked-hosts']);
  if (blocked.length) out.blockedHosts = blocked;
  const allowed = csv(v['allow-origin'], v['allowed-origins']);
  if (allowed.length) out.allowedOrigins = allowed;
  const audit = (v.audit as string | undefined) ?? envAuditLog;
  if (audit) out.audit = new JsonlAuditLog(audit);
  return out;
}
