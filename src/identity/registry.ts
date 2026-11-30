/**
 * Which requests get signed. A signer is attached to a Policy (the object every engine
 * of a page shares), with an optional process-wide default for the CLI. Engines call
 * `signatureHeaders(policy, method, url)` for each request they are about to send.
 */
import type { Policy } from '../policy/policy.js';
import { loadIdentity } from './keys.js';
import type { RequestSigner, WebBotAuthSignerOptions } from './signer.js';
import { WebBotAuthSigner } from './signer.js';

const attached = new WeakMap<Policy, RequestSigner>();
let defaultSigner: RequestSigner | undefined;

/** Sign every request made under this policy (all engines of the pages that use it). */
export function attachSigner(policy: Policy, signer: RequestSigner | undefined): void {
  if (signer) attached.set(policy, signer);
  else attached.delete(policy);
}

/** Process-wide fallback for policies without their own signer (used by the CLI). */
export function setDefaultSigner(signer: RequestSigner | undefined): void {
  defaultSigner = signer;
}

export function signerFor(policy: Policy): RequestSigner | undefined {
  return attached.get(policy) ?? defaultSigner;
}

/** Headers to add to a request, or an empty object when signing is off for it. */
export function signatureHeaders(policy: Policy, method: string, url: string): Record<string, string> {
  const s = signerFor(policy);
  if (!s) return {};
  try {
    return s.headersFor(method, url) ?? {};
  } catch {
    return {};
  }
}

/**
 * Build a signer from the identity on disk (`und identity init`).
 * Throws if there is no identity or it has no Signature-Agent URL.
 */
export function signerFromIdentity(
  dir?: string,
  overrides: Partial<Omit<WebBotAuthSignerOptions, 'privateKey'>> = {},
): WebBotAuthSigner {
  const id = loadIdentity(dir);
  const agent = overrides.signatureAgent ?? id.meta.signatureAgent;
  if (!agent) throw new Error(`identity at ${id.dir} has no Signature-Agent URL; run \`und identity init --signature-agent https://your.host\``);
  return new WebBotAuthSigner({ format: id.meta.format, ...overrides, privateKey: id.privateKey, signatureAgent: agent });
}

/** `UND_WEB_BOT_AUTH=1` (or a path to an identity directory) enables signing for the CLI. */
export function signerFromEnv(env: NodeJS.ProcessEnv = process.env): WebBotAuthSigner | undefined {
  const v = env.UND_WEB_BOT_AUTH?.trim();
  if (!v || /^(0|false|no|off)$/i.test(v)) return undefined;
  const dir = /^(1|true|yes|on)$/i.test(v) ? undefined : v;
  const hosts = env.UND_WEB_BOT_AUTH_HOSTS?.split(',').map((s) => s.trim()).filter(Boolean);
  return signerFromIdentity(dir, hosts?.length ? { hosts } : {});
}
