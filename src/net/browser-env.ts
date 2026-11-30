/**
 * Environment for browser child processes. A browser runs untrusted page code; it must not
 * inherit und's own secrets (serve token, vault secrets, audit key) or the agent host's API
 * credentials. Every Chromium launch path passes `scrubbedBrowserEnv()` instead of `process.env`.
 */

/** Exact variable names that are always removed. */
const DROP_EXACT = new Set(['UND_SERVE_TOKEN', 'UND_SECRETS_FILE', 'UND_AUDIT_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'DATABASE_URL']);
/** Prefixes of variables that are removed (credentials of common providers, und secrets). */
const DROP_PREFIX = ['UND_SECRET_', 'AWS_', 'ANTHROPIC_', 'OPENAI_', 'AZURE_OPENAI_', 'GOOGLE_API', 'GEMINI_', 'MISTRAL_', 'COHERE_', 'HF_', 'HUGGINGFACE_'];
/** Suffix / infix patterns that mark a credential (API_KEY, _TOKEN, _SECRET, PASSWORD...). */
const DROP_PATTERN = /(?:API[_-]?KEY|ACCESS[_-]?KEY|_TOKEN$|^TOKEN$|_SECRET$|^SECRET|SECRET_KEY|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIALS?$)/i;

/** True if a variable of this name is withheld from browser processes. */
export function isSensitiveEnvName(name: string): boolean {
  const n = name.toUpperCase();
  return DROP_EXACT.has(n) || DROP_PREFIX.some((p) => n.startsWith(p)) || DROP_PATTERN.test(n);
}

/** A copy of `env` without und secrets and credential-like variables. */
export function scrubbedBrowserEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !isSensitiveEnvName(k)) out[k] = v;
  }
  return out;
}
