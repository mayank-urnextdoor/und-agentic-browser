/**
 * Safety flags shared by the commands that drive pages (`fetch`, `scrape`, `live`, `replay`;
 * `und mcp` and `und serve` have their own parsers with the same names). They map onto
 * PolicyOptions: task scope, sensitive origins (Rule of Two) and the hash-chained audit log.
 */
import type { ParseArgsConfig } from 'node:util';
import { JsonlAuditLog } from '../policy/audit.js';
import type { PolicyOptions } from '../policy/policy.js';

export const SAFETY_OPTIONS = {
  'scope-read': { type: 'string', multiple: true },
  'scope-write': { type: 'string', multiple: true },
  'strict-scope': { type: 'boolean' },
  sensitive: { type: 'string', multiple: true },
  audit: { type: 'string' },
} as const satisfies ParseArgsConfig['options'];

export const SAFETY_HELP = `safety options (fetch, scrape, live, replay; same names in und mcp / und serve):
  --scope-read <origins>              Task read scope (comma-separated): pages outside it are not loaded
  --scope-write <origins>             Task write scope: state changes elsewhere need confirmation
  --strict-scope                      Sub-resources (scripts, XHR, images) must also be in the read scope
  --sensitive <origins|all>           Origins whose logged-in state is sensitive (Rule of Two); "all" = whole session
  --audit <file>                      Hash-chained JSONL audit log (verify with: und audit verify <file>)
`;

export class SafetyFlagError extends Error {}

const csv = (v: unknown): string[] =>
  ((v as string[] | undefined) ?? [])
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

/** Policy options from parsed safety flags (empty object when none are set). */
export function safetyPolicyOptions(v: Record<string, unknown>, envAuditLog?: string): Partial<PolicyOptions> {
  const out: Partial<PolicyOptions> = {};
  const read = csv(v['scope-read']);
  const write = csv(v['scope-write']);
  if ((write.length || v['strict-scope']) && !read.length) throw new SafetyFlagError('--scope-write and --strict-scope need --scope-read');
  if (read.length) out.scope = { read, write, subresources: v['strict-scope'] ? 'read' : 'any' };
  const sensitive = csv(v.sensitive);
  if (sensitive.includes('all')) out.sensitive = true;
  const origins = sensitive.filter((s) => s !== 'all');
  if (origins.length) out.sensitiveOrigins = origins;
  const audit = (v.audit as string | undefined) ?? envAuditLog;
  if (audit) out.audit = new JsonlAuditLog(audit);
  return out;
}
