/**
 * Shared CLI plumbing: IO, usage errors, exit codes, flag parsing helpers. Kept free of heavy
 * imports (no browser, no Playwright) so `und --version` / `und --help` start instantly; each
 * command loads what it needs with a dynamic import.
 */
import { ConfirmationRequiredError, EngineUnavailableError, PolicyViolationError, RobotsDisallowedError, UndError } from '../errors.js';
import type { RouterDecision } from '../router.js';
import { suggest } from '../suggest.js';
export { sanitizeDeepForTerminal, sanitizeForTerminal } from '../policy/untrusted.js';

export interface CliIO {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
}

/**
 * Exit codes, the same for every command:
 *   0 ok · 1 error (network, engine, page) · 2 usage · 3 blocked by policy or robots.txt
 *   (or a sensitive action nobody confirmed) · 4 the server answered with an HTTP error.
 */
export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, POLICY: 3, HTTP: 4 } as const;

export const EXIT_CODES_HELP = `Exit codes: 0 ok, 1 error (network, engine, page), 2 usage, 3 blocked by policy / robots.txt
            (or an unconfirmed sensitive action), 4 HTTP error status (4xx/5xx; the body is still printed)
`;

export class UsageError extends Error {}

/** Engines the CLI knows by name (custom engines are a library feature). */
export const ENGINE_NAMES = ['auto', 'lite', 'obscura', 'lightpanda', 'cdp', 'chromium'] as const;

export type Values = Record<string, string | boolean | string[] | undefined>;

export function oneOf<T extends string>(name: string, v: unknown, allowed: readonly string[], dflt: T): T {
  if (v === undefined) return dflt;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new UsageError(`--${name} must be one of: ${allowed.join(', ')}`);
  return v as T;
}

export function num(name: string, v: unknown, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a non-negative number`);
  return n;
}

/** `--engine` value: a known engine name, else a usage error listing them. */
export function engineFlag(v: unknown, fallback?: string): string {
  const name = (typeof v === 'string' ? v : undefined) ?? fallback ?? 'auto';
  if ((ENGINE_NAMES as readonly string[]).includes(name)) return name;
  const near = suggest(name, ENGINE_NAMES);
  throw new UsageError(`unknown engine "${name}"${near.length ? ` (did you mean "${near[0]}"?)` : ''}; valid engines: ${ENGINE_NAMES.join(', ')}`);
}

/**
 * Accept what people type: `example.com/path` means `https://example.com/path`, and
 * `localhost:3000` / `127.0.0.1:8080` mean http. Anything with a scheme is left alone (the
 * policy decides whether it may be loaded).
 */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(about|data|javascript|mailto|blob|view-source|file|chrome|tel):/i.test(s)) return s;
  const host = /^(\[[0-9a-f:.]+\]|[^\s/?#:@]+)(:\d{1,5})?(?=$|[/?#])/i.exec(s);
  if (!host) return s;
  const h = host[1]!.toLowerCase();
  const local = h === 'localhost' || h.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '[::1]';
  if (!local && !h.includes('.') && !h.startsWith('[')) return s; // "foo": not a host name we can guess
  return `${local ? 'http' : 'https'}://${s}`;
}

/** Comma/repeat list flags: `--x a,b --x c` -> [a, b, c]. */
export function list(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  return arr
    .flatMap((s: string) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Exit code for an error a command threw. */
export function exitCodeFor(err: unknown): number {
  if (err instanceof UsageError) return EXIT.USAGE;
  if ((err as { code?: string })?.code?.startsWith?.('ERR_PARSE_ARGS')) return EXIT.USAGE;
  if (err instanceof EngineUnavailableError && !err.known) return EXIT.USAGE;
  if (err instanceof UndError && err.code === 'MISSING_VARIABLE') return EXIT.USAGE; // und replay without a needed --var
  if (err instanceof PolicyViolationError || err instanceof ConfirmationRequiredError || err instanceof RobotsDisallowedError) return EXIT.POLICY;
  return EXIT.ERROR;
}

/** One line on stderr for an error, with its code when it is one of ours. */
export function formatError(err: unknown): string {
  if (err instanceof UsageError || (err as { code?: string })?.code?.startsWith?.('ERR_PARSE_ARGS')) return `und: ${(err as Error).message}\n`;
  const code = err instanceof UndError ? ` [${err.code}]` : '';
  return `und: error${code}: ${(err as Error)?.message ?? String(err)}\n`;
}

export function formatDecision(d: RouterDecision): string {
  const lines = [`router: served by "${d.engine}" (started with "${d.initial}": ${d.reason})`];
  d.attempts.forEach((a, i) => {
    lines.push(`  ${i + 1}. ${a.engine.padEnd(8)} ${a.outcome.padEnd(11)} ${String(a.ms).padStart(5)}ms${a.reason ? `  ${a.reason}` : ''}`);
  });
  if (d.forced) lines.push('  (engine forced; escalation disabled)');
  return lines.join('\n') + '\n';
}
