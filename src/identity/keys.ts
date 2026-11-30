/**
 * Ed25519 signing identity for Web Bot Auth: key generation, JWK / thumbprint, and
 * private on-disk storage.
 *
 * Layout of the identity directory (default: per-user config dir, see `defaultIdentityDir`):
 *
 *   private-key.jwk     the Ed25519 private key as a JWK (mode 0600; owner-only ACL on Windows)
 *   identity.json       public metadata: keyid, Signature-Agent URL, header format
 *
 * The private key never leaves this directory: `und identity directory` prints only the
 * public members (`kty`, `crv`, `x`, `kid`, `use`, `alg`).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UndError } from '../errors.js';

/** Public Ed25519 JWK (RFC 8037). */
export interface PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid?: string;
  use?: 'sig';
  alg?: 'Ed25519';
}

export type SignatureAgentFormat = 'dictionary' | 'string';

/** Public metadata stored next to the key. */
export interface IdentityMetadata {
  /** JWK SHA-256 thumbprint (RFC 7638 / RFC 8037 A.3), base64url. */
  keyid: string;
  /** https URL of the key directory (sent in `Signature-Agent`). */
  signatureAgent?: string;
  /** `dictionary` (IETF draft-ietf-webbotauth-httpsig-protocol) or `string` (legacy, Cloudflare today). */
  format?: SignatureAgentFormat;
  createdAt: string;
}

export interface LoadedIdentity {
  dir: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicJwk: PublicJwk;
  meta: IdentityMetadata;
}

export class IdentityError extends UndError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('IDENTITY', message, options);
  }
}

export const PRIVATE_KEY_FILE = 'private-key.jwk';
export const METADATA_FILE = 'identity.json';

/** Per-user config directory for the signing identity (overridable with UND_IDENTITY_DIR). */
export function defaultIdentityDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.UND_IDENTITY_DIR) return env.UND_IDENTITY_DIR;
  const home = os.homedir();
  switch (process.platform) {
    case 'win32':
      return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'und', 'identity');
    case 'darwin':
      return path.join(home, 'Library', 'Application Support', 'und', 'identity');
    default:
      return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'und', 'identity');
  }
}

export function base64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

/** RFC 7638 thumbprint for an OKP key (RFC 8037 A.3): SHA-256 over {"crv","kty","x"} in that order. */
export function jwkThumbprint(jwk: Pick<PublicJwk, 'crv' | 'kty' | 'x'>): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  return base64url(crypto.createHash('sha256').update(canonical, 'utf8').digest());
}

export function publicJwkOf(key: KeyObject): PublicJwk {
  const pub = key.type === 'private' ? crypto.createPublicKey(key) : key;
  const j = pub.export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string };
  if (j.kty !== 'OKP' || j.crv !== 'Ed25519' || !j.x) throw new IdentityError('only Ed25519 keys are supported');
  const base = { kty: 'OKP' as const, crv: 'Ed25519' as const, x: j.x };
  return { ...base, kid: jwkThumbprint(base), use: 'sig', alg: 'Ed25519' };
}

export function generateIdentityKey(): KeyObject {
  return crypto.generateKeyPairSync('ed25519').privateKey;
}

/** Make a file readable by its owner only. POSIX: chmod 600. Windows: drop inherited ACEs, grant the current user. */
export function restrictToOwner(file: string, isDir = false): void {
  if (process.platform !== 'win32') {
    fs.chmodSync(file, isDir ? 0o700 : 0o600);
    return;
  }
  const user = process.env.USERNAME;
  if (!user) return;
  try {
    const domainUser = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
    const grant = isDir ? `${domainUser}:(OI)(CI)F` : `${domainUser}:F`;
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', grant], { stdio: 'ignore', windowsHide: true });
  } catch {
    // Best effort: per-user profile directories are already private by default on Windows.
  }
}

export interface InitIdentityOptions {
  dir?: string;
  signatureAgent?: string;
  format?: SignatureAgentFormat;
  /** Replace an existing key (the old one is lost). */
  force?: boolean;
}

export function validateSignatureAgent(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new IdentityError(`signature agent must be an absolute https URL: ${url}`);
  }
  if (u.protocol !== 'https:') throw new IdentityError(`signature agent must use https (got ${u.protocol})`);
  if (u.username || u.password) throw new IdentityError('signature agent URL must not contain credentials');
  return u.href;
}

/** Create a new identity. Refuses to overwrite an existing key unless `force`. */
export function initIdentity(opts: InitIdentityOptions = {}): LoadedIdentity {
  const dir = opts.dir ?? defaultIdentityDir();
  const keyFile = path.join(dir, PRIVATE_KEY_FILE);
  if (fs.existsSync(keyFile) && !opts.force) {
    throw new IdentityError(`an identity already exists at ${keyFile} (use --force to replace it; the old key will be lost)`);
  }
  const signatureAgent = opts.signatureAgent ? validateSignatureAgent(opts.signatureAgent) : undefined;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  restrictToOwner(dir, true);
  const privateKey = generateIdentityKey();
  const jwk = privateKey.export({ format: 'jwk' });
  // Write to a temp file created with 0600, restrict, then rename into place.
  const tmp = path.join(dir, `.${PRIVATE_KEY_FILE}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(jwk) + '\n', { mode: 0o600, flag: 'w' });
  restrictToOwner(tmp);
  fs.renameSync(tmp, keyFile);
  const publicJwk = publicJwkOf(privateKey);
  const meta: IdentityMetadata = { keyid: publicJwk.kid!, createdAt: new Date().toISOString() };
  if (signatureAgent) meta.signatureAgent = signatureAgent;
  if (opts.format) meta.format = opts.format;
  fs.writeFileSync(path.join(dir, METADATA_FILE), JSON.stringify(meta, null, 2) + '\n', { mode: 0o644 });
  return { dir, privateKey, publicKey: crypto.createPublicKey(privateKey), publicJwk, meta };
}

/** Update public metadata (Signature-Agent URL, format) without touching the key. */
export function updateIdentityMetadata(dir: string, patch: Partial<Pick<IdentityMetadata, 'signatureAgent' | 'format'>>): IdentityMetadata {
  const id = loadIdentity(dir);
  const meta = { ...id.meta };
  if (patch.signatureAgent !== undefined) meta.signatureAgent = validateSignatureAgent(patch.signatureAgent);
  if (patch.format !== undefined) meta.format = patch.format;
  fs.writeFileSync(path.join(dir, METADATA_FILE), JSON.stringify(meta, null, 2) + '\n');
  return meta;
}

/** Warn-worthy problems with the key file's permissions (POSIX only). */
export function permissionProblems(dir: string): string[] {
  if (process.platform === 'win32') return [];
  const out: string[] = [];
  const st = fs.statSync(path.join(dir, PRIVATE_KEY_FILE));
  if (st.mode & 0o077) out.push(`${path.join(dir, PRIVATE_KEY_FILE)} is accessible by group/others (mode ${(st.mode & 0o777).toString(8)}); run chmod 600`);
  return out;
}

export function loadIdentity(dir: string = defaultIdentityDir()): LoadedIdentity {
  const keyFile = path.join(dir, PRIVATE_KEY_FILE);
  if (!fs.existsSync(keyFile)) throw new IdentityError(`no identity at ${dir}; run \`und identity init\` first`);
  let privateKey: KeyObject;
  try {
    privateKey = crypto.createPrivateKey({ key: JSON.parse(fs.readFileSync(keyFile, 'utf8')) as crypto.JsonWebKey, format: 'jwk' });
  } catch (err) {
    throw new IdentityError(`could not read ${keyFile}: ${(err as Error).message}`, { cause: err });
  }
  const publicJwk = publicJwkOf(privateKey);
  let meta: IdentityMetadata = { keyid: publicJwk.kid!, createdAt: '' };
  const metaFile = path.join(dir, METADATA_FILE);
  if (fs.existsSync(metaFile)) {
    try {
      meta = { ...meta, ...(JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Partial<IdentityMetadata>), keyid: publicJwk.kid! };
    } catch (err) {
      throw new IdentityError(`could not parse ${metaFile}: ${(err as Error).message}`, { cause: err });
    }
  }
  return { dir, privateKey, publicKey: crypto.createPublicKey(privateKey), publicJwk, meta };
}
