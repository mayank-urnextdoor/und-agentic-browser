/**
 * Web Bot Auth request signing: HTTP Message Signatures (RFC 9421) with Ed25519, as
 * profiled for automated clients by draft-ietf-webbotauth-httpsig-protocol-01
 * (https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/).
 *
 * Every signed request carries three headers:
 *
 *   Signature-Agent: sig1="https://bot.example/.well-known/http-message-signatures-directory"
 *   Signature-Input: sig1=("@authority" "signature-agent";key="sig1");created=…;expires=…;
 *                    keyid="<JWK thumbprint>";alg="ed25519";nonce="…";tag="web-bot-auth"
 *   Signature:       sig1=:<base64 Ed25519 signature>:
 *
 * `format: 'string'` emits the legacy bare-string `Signature-Agent: "https://bot.example"`
 * covered as `"signature-agent"`, which is what Cloudflare's verifier accepts today
 * (it implements draft-meunier-http-message-signatures-directory-03).
 */
import crypto from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { hostMatches } from '../policy/policy.js';
import type { SignatureAgentFormat } from './keys.js';
import { jwkThumbprint, publicJwkOf } from './keys.js';

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
export const DIRECTORY_TAG = 'http-message-signatures-directory';
export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';

export type DerivedComponent = '@authority' | '@method' | '@path' | '@target-uri' | '@query';

/** Structured Field (RFC 9651) string serialization. */
export function sfString(s: string): string {
  if (!/^[\x20-\x7e]*$/.test(s)) throw new Error(`not representable as a structured-field string: ${JSON.stringify(s)}`);
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

type ParamValue = string | number | boolean;

/** Serialize parameters in order: `;name=value` (`;name` for boolean true). */
export function sfParams(params: [string, ParamValue][]): string {
  return params
    .map(([k, v]) => {
      if (v === true) return `;${k}`;
      if (typeof v === 'number') return `;${k}=${Math.trunc(v)}`;
      if (typeof v === 'boolean') return `;${k}=?0`;
      return `;${k}=${sfString(v)}`;
    })
    .join('');
}

/** A covered component: its identifier (name + parameters) and the value it contributes to the base. */
export interface CoveredComponent {
  name: string;
  params?: [string, ParamValue][];
  value: string;
}

export function componentId(c: Pick<CoveredComponent, 'name' | 'params'>): string {
  return sfString(c.name) + sfParams(c.params ?? []);
}

/** `@signature-params` value: inner list of component ids followed by signature parameters. */
export function signatureParamsValue(components: Pick<CoveredComponent, 'name' | 'params'>[], params: [string, ParamValue][]): string {
  return `(${components.map(componentId).join(' ')})${sfParams(params)}`;
}

/** RFC 9421 §2.5 signature base. */
export function signatureBase(components: CoveredComponent[], paramsValue: string): string {
  const lines = components.map((c) => `${componentId(c)}: ${c.value}`);
  lines.push(`"@signature-params": ${paramsValue}`);
  return lines.join('\n');
}

/** Values of RFC 9421 derived components for a request URL. */
export function derivedValue(name: DerivedComponent, method: string, url: URL): string {
  switch (name) {
    case '@authority':
      return url.host.toLowerCase(); // URL drops default ports and lowercases the host
    case '@method':
      return method.toUpperCase();
    case '@path':
      return url.pathname || '/';
    case '@target-uri':
      return url.href;
    case '@query':
      return url.search || '?';
  }
}

/**
 * Normalise the configured Signature-Agent URL for a header format. The IETF draft's
 * dictionary form points straight at the JWK Set; the legacy string form points at the
 * origin that serves the well-known directory.
 */
export function signatureAgentValue(configured: string, format: SignatureAgentFormat): string {
  const u = new URL(configured);
  if (format === 'dictionary') return u.pathname === '/' && !u.search ? `${u.origin}${DIRECTORY_PATH}` : u.href;
  return u.pathname === DIRECTORY_PATH || u.pathname === '/' ? u.origin : u.href;
}

export interface WebBotAuthSignerOptions {
  privateKey: KeyObject;
  /** https URL of the key directory (or its origin). */
  signatureAgent: string;
  /** Default `dictionary` (IETF WG draft). `string` = legacy form accepted by Cloudflare today. */
  format?: SignatureAgentFormat;
  /** Signature label. Default `sig1`. */
  label?: string;
  /** Validity window in seconds (`expires - created`). Default 300; the draft recommends at most 24 h. */
  validitySec?: number;
  /** Extra derived components to cover besides `@authority` and `signature-agent`. */
  extraComponents?: Exclude<DerivedComponent, '@authority'>[];
  /** Add a random nonce (default true). */
  nonce?: boolean;
  /** Only sign requests to these hosts (`example.com`, `*.example.com`). Default: every host. */
  hosts?: string[];
  /** Clock override for tests (unix seconds). */
  now?: () => number;
}

/** Something that can add signature headers to an outgoing request. */
export interface RequestSigner {
  /** Headers to add (lower-case names), or undefined when this request should not be signed. */
  headersFor(method: string, url: string): Record<string, string> | undefined;
}

export class WebBotAuthSigner implements RequestSigner {
  readonly keyid: string;
  readonly format: SignatureAgentFormat;
  readonly label: string;
  readonly agent: string;
  private readonly opts: WebBotAuthSignerOptions;

  constructor(opts: WebBotAuthSignerOptions) {
    const agent = new URL(opts.signatureAgent);
    if (agent.protocol !== 'https:') throw new Error('Signature-Agent must be an https URL');
    this.opts = opts;
    this.format = opts.format ?? 'dictionary';
    this.label = opts.label ?? 'sig1';
    if (!/^[a-z*][a-z0-9_\-.*]*$/.test(this.label)) throw new Error(`invalid signature label: ${this.label}`);
    this.keyid = jwkThumbprint(publicJwkOf(opts.privateKey));
    this.agent = signatureAgentValue(opts.signatureAgent, this.format);
  }

  shouldSign(url: URL): boolean {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const hosts = this.opts.hosts;
    if (!hosts || !hosts.length) return true;
    return hosts.some((h) => h === '*' || hostMatches(h, url.hostname));
  }

  headersFor(method: string, rawUrl: string): Record<string, string> | undefined {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return undefined;
    }
    if (!this.shouldSign(url)) return undefined;
    return this.sign(method, url);
  }

  /** Produce Signature-Agent, Signature-Input and Signature for one request. */
  sign(method: string, url: URL): Record<string, string> {
    const created = Math.floor(this.opts.now?.() ?? Date.now() / 1000);
    const expires = created + (this.opts.validitySec ?? 300);
    const agentSf = sfString(this.agent);
    const components: CoveredComponent[] = [{ name: '@authority', value: derivedValue('@authority', method, url) }];
    for (const c of this.opts.extraComponents ?? []) components.push({ name: c, value: derivedValue(c, method, url) });
    components.push(
      this.format === 'dictionary'
        ? { name: 'signature-agent', params: [['key', this.label]], value: agentSf }
        : { name: 'signature-agent', value: agentSf },
    );
    const params: [string, ParamValue][] = [
      ['created', created],
      ['expires', expires],
      ['keyid', this.keyid],
      ['alg', 'ed25519'],
    ];
    if (this.opts.nonce !== false) params.push(['nonce', crypto.randomBytes(32).toString('base64url')]);
    params.push(['tag', WEB_BOT_AUTH_TAG]);
    const paramsValue = signatureParamsValue(components, params);
    const sig = crypto.sign(null, Buffer.from(signatureBase(components, paramsValue), 'utf8'), this.opts.privateKey);
    return {
      'signature-agent': this.format === 'dictionary' ? `${this.label}=${agentSf}` : agentSf,
      'signature-input': `${this.label}=${paramsValue}`,
      signature: `${this.label}=:${sig.toString('base64')}:`,
    };
  }
}

/** RFC 9530 Content-Digest (sha-256). */
export function contentDigest(body: string | Uint8Array): string {
  return `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`;
}

export interface DirectoryResponse {
  body: string;
  headers: Record<string, string>;
}

/**
 * The key directory a host serves at `/.well-known/http-message-signatures-directory`,
 * with the RECOMMENDED possession proof (draft Appendix B): one signature per key over
 * `("@authority";req "content-digest")`, tag `http-message-signatures-directory`.
 * Signatures expire, so regenerate the headers before `expires` (default 24 h).
 */
export function directoryResponse(
  keys: KeyObject[],
  opts: { authority?: string; validitySec?: number; now?: () => number; maxAgeSec?: number } = {},
): DirectoryResponse {
  const jwks = { keys: keys.map((k) => publicJwkOf(k)) };
  const body = JSON.stringify(jwks, null, 2) + '\n';
  const headers: Record<string, string> = {
    'content-type': DIRECTORY_MEDIA_TYPE,
    'cache-control': `max-age=${opts.maxAgeSec ?? 86400}`,
  };
  if (!opts.authority) return { body, headers };
  const digest = contentDigest(body);
  headers['content-digest'] = digest;
  const created = Math.floor(opts.now?.() ?? Date.now() / 1000);
  const expires = created + (opts.validitySec ?? 86400);
  const inputs: string[] = [];
  const sigs: string[] = [];
  keys.forEach((k, i) => {
    const label = `binding${i}`;
    const kid = jwkThumbprint(publicJwkOf(k));
    const components: CoveredComponent[] = [
      { name: '@authority', params: [['req', true]], value: opts.authority!.toLowerCase() },
      { name: 'content-digest', value: digest },
    ];
    const paramsValue = signatureParamsValue(components, [
      ['created', created],
      ['expires', expires],
      ['keyid', kid],
      ['alg', 'ed25519'],
      ['tag', DIRECTORY_TAG],
    ]);
    const sig = crypto.sign(null, Buffer.from(signatureBase(components, paramsValue), 'utf8'), k);
    inputs.push(`${label}=${paramsValue}`);
    sigs.push(`${label}=:${sig.toString('base64')}:`);
  });
  headers['signature-input'] = inputs.join(', ');
  headers.signature = sigs.join(', ');
  return { body, headers };
}
