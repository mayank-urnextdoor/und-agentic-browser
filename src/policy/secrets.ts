/**
 * Secrets the model never sees.
 *
 * - `SecretVault`: named secrets resolved locally. The agent writes `secret:github` as the
 *   value of a fill/type; the library substitutes the real value at the last moment, after
 *   the policy has checked that the page's origin is one the secret is bound to. A secret
 *   bound to `https://github.com` cannot be typed into a lookalike login on another origin
 *   (the Scamlexity / phishing pattern), whatever the model was told.
 * - `SecretRegistry`: every secret value that entered the session (vault secrets and values
 *   typed into password/OTP/card fields). Anything we hand back to the agent (snapshot,
 *   text, markdown, links, HTML, `evaluate()` results) is scrubbed of these values, also in
 *   URL-encoded and base64 form.
 *
 * Vault sources: a JSON file (`UND_SECRETS_FILE`) of `{ "name": "value" }` or
 * `{ "name": { "value": "...", "origins": ["https://site.example"] } }`, which must not be
 * readable by group/other on POSIX (chmod 600); and environment variables
 * `UND_SECRET_<NAME>` (+ optional `UND_SECRET_<NAME>_ORIGINS=comma,separated`).
 */
import fs from 'node:fs';
import { UndError } from '../errors.js';
import { matchesAnyOrigin } from './origin.js';

export const SECRET_REF_RE = /^secret:([A-Za-z0-9_.-]{1,64})$/;
export const SECRET_MASK = '[REDACTED]:secret';

export interface SecretEntry {
  value: string;
  /** Origins this secret may be typed into. Empty/absent: any origin (not recommended). */
  origins?: string[];
}

/** `secret:name` → `name`, otherwise null. */
export function parseSecretRef(value: string): string | null {
  const m = SECRET_REF_RE.exec(value.trim());
  return m ? m[1]!.toLowerCase() : null;
}

export class SecretVault {
  private readonly entries = new Map<string, SecretEntry>();

  constructor(entries: Record<string, string | SecretEntry> = {}) {
    for (const [k, v] of Object.entries(entries)) this.set(k, v);
  }

  set(name: string, v: string | SecretEntry): void {
    const e = typeof v === 'string' ? { value: v } : v;
    if (typeof e.value !== 'string' || !e.value) throw new UndError('SECRET_INVALID', `secret "${name}" has no string value`);
    this.entries.set(name.toLowerCase(), { value: e.value, origins: e.origins?.length ? [...e.origins] : undefined });
  }

  /**
   * Load a JSON vault file. On POSIX the file must not be group/world accessible (mode
   * & 0o077 === 0) unless `checkPermissions` is false. Windows ACLs are not inspected.
   */
  static fromFile(file: string, opts: { checkPermissions?: boolean } = {}): SecretVault {
    const st = fs.statSync(file);
    if ((opts.checkPermissions ?? true) && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new UndError('SECRET_FILE_PERMISSIONS', `secrets file ${file} is accessible by group/other (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${file}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new UndError('SECRET_FILE_INVALID', `secrets file ${file} is not valid JSON: ${(err as Error).message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UndError('SECRET_FILE_INVALID', `secrets file ${file} must be a JSON object`);
    return new SecretVault(data as Record<string, string | SecretEntry>);
  }

  /** `UND_SECRET_<NAME>=value`, `UND_SECRET_<NAME>_ORIGINS=https://a.example,https://b.example`. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, prefix = 'UND_SECRET_'): SecretVault {
    const v = new SecretVault();
    for (const [k, val] of Object.entries(env)) {
      if (!k.startsWith(prefix) || k.endsWith('_ORIGINS') || !val) continue;
      const name = k.slice(prefix.length).toLowerCase();
      const origins = env[`${k}_ORIGINS`]?.split(',').map((s) => s.trim()).filter(Boolean);
      v.set(name, { value: val, origins });
    }
    return v;
  }

  /** Vault from `UND_SECRETS_FILE` (if set) merged with `UND_SECRET_*` variables. */
  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): SecretVault {
    const v = env.UND_SECRETS_FILE ? SecretVault.fromFile(env.UND_SECRETS_FILE) : new SecretVault();
    for (const [name, e] of SecretVault.fromEnv(env).entries) v.entries.set(name, e);
    return v;
  }

  get(name: string): SecretEntry | undefined {
    return this.entries.get(name.toLowerCase());
  }

  has(name: string): boolean {
    return this.entries.has(name.toLowerCase());
  }

  /** Names only (safe to show to a model). */
  names(): string[] {
    return [...this.entries.keys()];
  }

  /** May secret `name` be typed on `pageUrl`? */
  allowedOn(name: string, pageUrl: string): boolean {
    const e = this.get(name);
    if (!e) return false;
    if (!e.origins) return true;
    return matchesAnyOrigin(e.origins, pageUrl);
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Values that must never be handed back to the agent or written to logs. */
export class SecretRegistry {
  private readonly values = new Set<string>();
  private re: RegExp | null = null;

  /** Register a secret value (values shorter than 4 chars are ignored: too collision-prone). */
  add(value: string | undefined): void {
    if (!value || value.length < 4 || this.values.has(value)) return;
    this.values.add(value);
    this.re = null;
  }

  get size(): number {
    return this.values.size;
  }

  private pattern(): RegExp | null {
    if (!this.values.size) return null;
    if (this.re) return this.re;
    const forms = new Set<string>();
    for (const v of this.values) {
      forms.add(v);
      forms.add(encodeURIComponent(v));
      forms.add(Buffer.from(v, 'utf8').toString('base64').replace(/=+$/, ''));
      forms.add(Buffer.from(v, 'utf8').toString('base64url'));
    }
    // Longest first so a value is replaced before any of its substrings.
    const list = [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
    this.re = new RegExp(list.map(escapeRe).join('|'), 'g');
    return this.re;
  }

  scrub(text: string): string {
    const re = this.pattern();
    if (!re || !text) return text;
    return text.replace(re, SECRET_MASK);
  }

  /** Deep-scrub strings inside JSON-like values (arrays, plain objects). */
  scrubDeep<T>(value: T, depth = 0): T {
    if (!this.values.size) return value;
    if (typeof value === 'string') return this.scrub(value) as T;
    if (depth > 20 || value === null || typeof value !== 'object') return value;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return value.map((v) => this.scrubDeep(v, depth + 1)) as T;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[this.scrub(k)] = this.scrubDeep(v, depth + 1);
    return out as T;
  }

  /** Does `text` contain any registered secret (in any scrubbed form)? */
  contains(text: string): boolean {
    const re = this.pattern();
    if (!re || !text) return false;
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    return hit;
  }
}
