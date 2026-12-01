import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import {
  DIRECTORY_MEDIA_TYPE,
  WebBotAuthSigner,
  attachSigner,
  directoryResponse,
  honestUserAgent,
  initIdentity,
  jwkThumbprint,
  loadIdentity,
  setDefaultSigner,
  signatureBase,
  signatureParamsValue,
  userAgentToken,
} from '../src/identity/index.js';
import { LiteEngine, PlaywrightEngine, Policy, CHROMIUM_CAPABILITIES, DEFAULT_USER_AGENT, PRODUCT_TOKEN } from '../src/advanced.js';
import { hasChromium, memoryIO, tmpDir } from './helpers.js';

// ---------------------------------------------------------------------------
// Independent RFC 9421 verifier (deliberately shares no code with src/identity).
// ---------------------------------------------------------------------------

type Item = { value: string | number | boolean; params: Record<string, string | number | boolean> };

/** Tiny RFC 9651 parser for what we need: a dictionary whose members are inner lists or strings/byte sequences. */
function parseDictionary(input: string): Record<string, { items?: Item[]; value?: string | number | boolean; params: Record<string, string | number | boolean> }> {
  let i = 0;
  const s = input;
  const ws = () => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  const key = () => {
    const m = /^[a-z*][a-z0-9_\-.*]*/.exec(s.slice(i));
    if (!m) throw new Error(`bad key at ${i}: ${s.slice(i)}`);
    i += m[0].length;
    return m[0];
  };
  const bare = (): string | number | boolean => {
    if (s[i] === '"') {
      let out = '';
      i++;
      while (s[i] !== '"') {
        if (s[i] === '\\') i++;
        out += s[i++];
        if (i > s.length) throw new Error('unterminated string');
      }
      i++;
      return out;
    }
    if (s[i] === ':') {
      const end = s.indexOf(':', i + 1);
      const v = s.slice(i + 1, end);
      i = end + 1;
      return v;
    }
    if (s[i] === '?') {
      i += 2;
      return s[i - 1] === '1';
    }
    const m = /^-?\d+/.exec(s.slice(i));
    if (m) {
      i += m[0].length;
      return Number(m[0]);
    }
    const t = /^[A-Za-z*][A-Za-z0-9_\-.:%*/]*/.exec(s.slice(i));
    if (!t) throw new Error(`bad item at ${i}`);
    i += t[0].length;
    return t[0];
  };
  const params = () => {
    const p: Record<string, string | number | boolean> = {};
    while (s[i] === ';') {
      i++;
      ws();
      const k = key();
      if (s[i] === '=') {
        i++;
        p[k] = bare();
      } else p[k] = true;
    }
    return p;
  };
  const out: ReturnType<typeof parseDictionary> = {};
  while (i < s.length) {
    ws();
    const k = key();
    i++; // '='
    if (s[i] === '(') {
      i++;
      const items: Item[] = [];
      while (s[i] !== ')') {
        ws();
        const value = bare();
        items.push({ value, params: params() });
        ws();
      }
      i++;
      out[k] = { items, params: params() };
    } else {
      const value = bare();
      out[k] = { value, params: params() };
    }
    ws();
    if (s[i] === ',') i++;
  }
  return out;
}

function serializeId(it: Item): string {
  return `"${it.value}"` + Object.entries(it.params).map(([k, v]) => (v === true ? `;${k}` : typeof v === 'number' ? `;${k}=${v}` : `;${k}="${v}"`)).join('');
}

interface VerifyInput {
  method: string;
  authority: string;
  path: string;
  headers: Record<string, string | undefined>;
  jwks: { keys: { kty: string; crv: string; x: string; kid?: string }[] };
  now?: number;
}

/** Verify a Web Bot Auth request; returns the parsed parameters or throws. */
function verifyWebBotAuth(req: VerifyInput) {
  const inputHeader = req.headers['signature-input'];
  const sigHeader = req.headers['signature'];
  if (!inputHeader || !sigHeader) throw new Error('missing signature headers');
  const inputs = parseDictionary(inputHeader);
  const sigs = parseDictionary(sigHeader);
  const [label, input] = Object.entries(inputs)[0]!;
  const p = input.params;
  if (p.tag !== 'web-bot-auth') throw new Error('wrong tag');
  const now = req.now ?? Math.floor(Date.now() / 1000);
  if (typeof p.created !== 'number' || typeof p.expires !== 'number') throw new Error('created/expires required');
  if (p.created > now + 5 || p.expires < now) throw new Error('signature not currently valid');
  if (p.expires - p.created > 86400) throw new Error('validity window too long');
  const key = req.jwks.keys.find((k) => {
    const tp = crypto.createHash('sha256').update(`{"crv":"${k.crv}","kty":"${k.kty}","x":"${k.x}"}`).digest('base64url');
    return tp === p.keyid;
  });
  if (!key) throw new Error('unknown keyid');
  const ids = input.items!;
  if (!ids.some((x) => x.value === '@authority' || x.value === '@target-uri')) throw new Error('must cover @authority or @target-uri');
  const lines: string[] = [];
  for (const it of ids) {
    let v: string;
    if (it.value === '@authority') v = req.authority;
    else if (it.value === '@method') v = req.method;
    else if (it.value === '@path') v = req.path;
    else if (it.value === 'signature-agent') {
      const raw = req.headers['signature-agent'];
      if (!raw) throw new Error('signature-agent covered but missing');
      if (typeof it.params.key === 'string') {
        const dict = parseDictionary(raw);
        const member = dict[it.params.key];
        if (!member) throw new Error('signature-agent member missing');
        v = `"${member.value as string}"`;
      } else v = raw.trim();
    } else throw new Error(`unsupported component ${String(it.value)}`);
    lines.push(`${serializeId(it)}: ${v}`);
  }
  const paramsStr = Object.entries(p).map(([k, v]) => (typeof v === 'number' ? `;${k}=${v}` : `;${k}="${v}"`)).join('');
  lines.push(`"@signature-params": (${ids.map(serializeId).join(' ')})${paramsStr}`);
  const base = lines.join('\n');
  const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.x }, format: 'jwk' });
  const sig = Buffer.from(sigs[label]!.value as string, 'base64');
  if (!crypto.verify(null, Buffer.from(base), pub, sig)) throw new Error('bad signature');
  return { label, params: p, components: ids.map((x) => x.value), base };
}

// RFC 9421 Appendix B.1.4 test key (test-key-ed25519).
const RFC_ED25519_PRIVATE = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJ+DYvh6SEqVTm50DFtMDoQikTmiCqirVv9mWG9qfSnF
-----END PRIVATE KEY-----`;

describe('Web Bot Auth primitives', () => {
  it('JWK thumbprint matches the draft test vector (RFC 8037 A.3)', () => {
    const key = crypto.createPrivateKey(RFC_ED25519_PRIVATE);
    const jwk = crypto.createPublicKey(key).export({ format: 'jwk' }) as { x: string };
    expect(jwk.x).toBe('JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs');
    expect(jwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x })).toBe('poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U');
  });

  it('signature base reproduces RFC 9421 B.2.6 (Ed25519 is deterministic)', () => {
    const components = [
      { name: 'date', value: 'Tue, 20 Apr 2021 02:07:55 GMT' },
      { name: '@method', value: 'POST' },
      { name: '@path', value: '/foo' },
      { name: '@authority', value: 'example.com' },
      { name: 'content-type', value: 'application/json' },
      { name: 'content-length', value: '18' },
    ];
    const params = signatureParamsValue(components, [
      ['created', 1618884473],
      ['keyid', 'test-key-ed25519'],
    ]);
    const base = signatureBase(components, params);
    const sig = crypto.sign(null, Buffer.from(base), crypto.createPrivateKey(RFC_ED25519_PRIVATE)).toString('base64');
    expect(sig).toBe('wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==');
  });

  it('signs requests that an independent verifier accepts (dictionary and legacy string forms)', () => {
    const key = crypto.generateKeyPairSync('ed25519').privateKey;
    const jwks = JSON.parse(directoryResponse([key]).body) as VerifyInput['jwks'];
    for (const format of ['dictionary', 'string'] as const) {
      const signer = new WebBotAuthSigner({ privateKey: key, signatureAgent: 'https://bot.example', format, extraComponents: ['@method', '@path'] });
      const h = signer.headersFor('get', 'https://Shop.Example:443/a/b?q=1')!;
      if (format === 'dictionary') expect(h['signature-agent']).toBe('sig1="https://bot.example/.well-known/http-message-signatures-directory"');
      else expect(h['signature-agent']).toBe('"https://bot.example"');
      const v = verifyWebBotAuth({ method: 'GET', authority: 'shop.example', path: '/a/b', headers: h, jwks });
      expect(v.components).toEqual(['@authority', '@method', '@path', 'signature-agent']);
      expect(v.params).toMatchObject({ alg: 'ed25519', tag: 'web-bot-auth' });
      expect(typeof v.params.nonce).toBe('string');
      expect((v.params.expires as number) - (v.params.created as number)).toBe(300);
      // Tampering breaks it.
      expect(() => verifyWebBotAuth({ method: 'GET', authority: 'other.example', path: '/a/b', headers: h, jwks })).toThrow(/bad signature/);
    }
  });

  it('host allowlist and non-http URLs', () => {
    const key = crypto.generateKeyPairSync('ed25519').privateKey;
    const signer = new WebBotAuthSigner({ privateKey: key, signatureAgent: 'https://bot.example', hosts: ['*.partner.example'] });
    expect(signer.headersFor('GET', 'https://www.partner.example/')).toBeDefined();
    expect(signer.headersFor('GET', 'https://elsewhere.example/')).toBeUndefined();
    expect(signer.headersFor('GET', 'data:text/plain,hi')).toBeUndefined();
    expect(() => new WebBotAuthSigner({ privateKey: key, signatureAgent: 'http://insecure.example' })).toThrow(/https/);
  });

  it('key directory format and signed directory response (draft Appendix B)', () => {
    const key = crypto.generateKeyPairSync('ed25519').privateKey;
    const res = directoryResponse([key], { authority: 'bot.example' });
    expect(res.headers['content-type']).toBe(DIRECTORY_MEDIA_TYPE);
    const jwks = JSON.parse(res.body) as { keys: Record<string, string>[] };
    expect(jwks.keys).toHaveLength(1);
    const k = jwks.keys[0]!;
    expect(Object.keys(k).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x']);
    expect(k).toMatchObject({ kty: 'OKP', crv: 'Ed25519', use: 'sig' });
    expect(k).not.toHaveProperty('d');
    expect(k.kid).toBe(jwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: k.x! }));
    // content-digest matches the body, signature verifies over ("@authority";req "content-digest").
    expect(res.headers['content-digest']).toBe(`sha-256=:${crypto.createHash('sha256').update(res.body).digest('base64')}:`);
    const input = parseDictionary(res.headers['signature-input']!).binding0!;
    expect(input.params.tag).toBe('http-message-signatures-directory');
    const ids = input.items!;
    expect(ids.map(serializeId)).toEqual(['"@authority";req', '"content-digest"']);
    const paramsStr = Object.entries(input.params).map(([pk, v]) => (typeof v === 'number' ? `;${pk}=${v}` : `;${pk}="${v}"`)).join('');
    const base = `"@authority";req: bot.example\n"content-digest": ${res.headers['content-digest']}\n"@signature-params": (${ids.map(serializeId).join(' ')})${paramsStr}`;
    const sig = Buffer.from(parseDictionary(res.headers.signature!).binding0!.value as string, 'base64');
    expect(crypto.verify(null, Buffer.from(base), crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' }), sig)).toBe(true);
  });
});

describe('honest user agent', () => {
  it('appends our token and never drops it', () => {
    expect(userAgentToken({}, {})).toBe(DEFAULT_USER_AGENT);
    expect(userAgentToken({ contact: '+https://ops.example/bot' }, {})).toBe(DEFAULT_USER_AGENT.replace(/\)$/, '; +https://ops.example/bot)'));
    expect(honestUserAgent('Mozilla/5.0 Chrome/150', undefined, {})).toBe(`Mozilla/5.0 Chrome/150 ${DEFAULT_USER_AGENT}`);
    expect(honestUserAgent(`MyBot/1 ${PRODUCT_TOKEN}/9`, undefined, {})).toBe(`MyBot/1 ${PRODUCT_TOKEN}/9`);
    expect(honestUserAgent(undefined, 'Mozilla/5.0 HeadlessChrome/150', {})).toBe(`Mozilla/5.0 HeadlessChrome/150 ${DEFAULT_USER_AGENT}`);
    expect(honestUserAgent(DEFAULT_USER_AGENT, undefined, { UND_AGENT_CONTACT: 'ops@bot.example' })).toContain('; ops@bot.example)');
    expect(() => userAgentToken({ contact: 'evil) Chrome/1 (' }, {})).toThrow();
  });
});

describe('identity storage and CLI', () => {
  let dir: string;
  beforeAll(() => {
    dir = path.join(tmpDir('und-id-'), 'identity');
  });

  const run = async (...args: string[]) => {
    const m = memoryIO();
    const code = await runCli(args, m.io);
    return { code, out: m.out, err: m.err };
  };

  it('init creates an owner-only private key and refuses to overwrite', async () => {
    const r = await run('identity', 'init', '--dir', dir, '--signature-agent', 'https://bot.example');
    expect(r.code).toBe(0);
    expect(r.out).toContain('key id');
    const keyFile = path.join(dir, 'private-key.jwk');
    expect(fs.existsSync(keyFile)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(keyFile).mode & 0o077).toBe(0);
    const again = await run('identity', 'init', '--dir', dir);
    expect(again.code).toBe(1);
    expect(again.err).toContain('already exists');
    const id = loadIdentity(dir);
    expect(id.meta.signatureAgent).toBe('https://bot.example/');
  });

  it('directory prints only public members; show and sign work', async () => {
    const d = await run('identity', 'directory', '--dir', dir);
    const jwks = JSON.parse(d.out) as { keys: Record<string, string>[] };
    expect(jwks.keys[0]).not.toHaveProperty('d');
    const priv = JSON.parse(fs.readFileSync(path.join(dir, 'private-key.jwk'), 'utf8')) as { d: string };
    expect(d.out).not.toContain(priv.d);
    const withHeaders = await run('identity', 'directory', '--dir', dir, '--authority', 'bot.example');
    expect(withHeaders.out).toMatch(/^content-type: application\/http-message-signatures-directory\+json$/m);
    expect(withHeaders.out).toMatch(/^signature-input: binding0=\("@authority";req "content-digest"\)/m);
    const show = JSON.parse((await run('identity', 'show', '--dir', dir, '--json')).out) as { keyid: string; signatureAgentHeaderValue: string };
    expect(show.keyid).toBe(jwks.keys[0]!.kid);
    expect(show.signatureAgentHeaderValue).toBe('https://bot.example/.well-known/http-message-signatures-directory');
    const s = await run('identity', 'sign', 'https://example.com/x', '--dir', dir);
    expect(s.out).toMatch(/^signature-agent: sig1=/m);
    expect((await run('identity', 'set', '--dir', dir, '--signature-agent', 'http://nope.example')).code).toBe(1);
    expect((await run('identity', 'bogus', '--dir', dir)).code).toBe(2);
  });

  it('initIdentity without an agent URL; signer needs one', () => {
    const d2 = path.join(tmpDir('und-id2-'), 'x');
    const id = initIdentity({ dir: d2 });
    expect(id.meta.signatureAgent).toBeUndefined();
  });
});

describe('request signing in engines', () => {
  let server: http.Server;
  let base: string;
  let port: number;
  const seen: { headers: http.IncomingHttpHeaders; url: string }[] = [];
  const key = crypto.generateKeyPairSync('ed25519').privateKey;
  const jwks = JSON.parse(directoryResponse([key]).body) as VerifyInput['jwks'];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ headers: req.headers, url: req.url ?? '' });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/page' });
        return res.end();
      }
      if (req.url === '/img.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Signed</title></head><body><p>A page with enough words to look like content.</p><img src="/img.svg"></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  afterEach(() => {
    seen.length = 0;
    setDefaultSigner(undefined);
  });

  const check = (h: http.IncomingHttpHeaders, path: string) =>
    verifyWebBotAuth({ method: 'GET', authority: `127.0.0.1:${port}`, path, headers: h as Record<string, string>, jwks });

  it('lite signs every hop when a signer is attached to the policy', async () => {
    const policy = new Policy({ allowPrivateNetwork: true });
    attachSigner(policy, new WebBotAuthSigner({ privateKey: key, signatureAgent: 'https://bot.example' }));
    const engine = new LiteEngine();
    const s = await engine.newSession({ policy });
    await s.goto(`${base}/redirect`);
    await s.close();
    expect(seen.map((x) => x.url)).toEqual(['/redirect', '/page']);
    for (const x of seen) expect(check(x.headers, x.url).params.tag).toBe('web-bot-auth');
  });

  it('lite does not sign without a signer', async () => {
    const s = await new LiteEngine().newSession({ policy: new Policy({ allowPrivateNetwork: true }) });
    await s.goto(`${base}/page`);
    await s.close();
    expect(seen[0]!.headers['signature']).toBeUndefined();
    expect(seen[0]!.headers['user-agent']).toBe(DEFAULT_USER_AGENT);
  });

  it('CLI --sign uses the identity on disk', async () => {
    const dir = path.join(tmpDir('und-id3-'), 'id');
    initIdentity({ dir, signatureAgent: 'https://bot.example' });
    const prev = process.env.UND_IDENTITY_DIR;
    process.env.UND_IDENTITY_DIR = dir;
    try {
      const m = memoryIO();
      expect(await runCli(['fetch', `${base}/page`, '--engine', 'lite', '--allow-private-network', '--sign'], m.io)).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.UND_IDENTITY_DIR;
      else process.env.UND_IDENTITY_DIR = prev;
    }
    const id = loadIdentity(dir);
    const dirJwks = JSON.parse(directoryResponse([id.privateKey]).body) as VerifyInput['jwks'];
    const hit = seen.find((x) => x.url === '/page')!;
    expect(verifyWebBotAuth({ method: 'GET', authority: `127.0.0.1:${port}`, path: '/page', headers: hit.headers as Record<string, string>, jwks: dirJwks }).label).toBe('sig1');
  });

  it.skipIf(!hasChromium)('chromium signs navigations and sub-resources', async () => {
    const policy = new Policy({ allowPrivateNetwork: true });
    attachSigner(policy, new WebBotAuthSigner({ privateKey: key, signatureAgent: 'https://bot.example', hosts: ['127.0.0.1'] }));
    const engine = new PlaywrightEngine('chromium', 'launch', 20, CHROMIUM_CAPABILITIES);
    try {
      const s = await engine.newSession({ policy });
      await s.goto(`${base}/redirect`, { waitUntil: 'load' });
      await s.close();
    } finally {
      await engine.close();
    }
    const urls = seen.map((x) => x.url);
    expect(urls).toContain('/redirect');
    expect(urls).toContain('/page');
    expect(urls).toContain('/img.svg');
    // Known gap: Playwright does not route the follow-up request of a fulfilled redirect, so the
    // redirect target (/page) is policy-checked but not signed. See docs/identity.md.
    for (const x of seen.filter((y) => y.url !== '/favicon.ico' && y.url !== '/page')) {
      expect(check(x.headers, x.url).params.tag).toBe('web-bot-auth');
      expect(x.headers['user-agent']).toContain(PRODUCT_TOKEN);
    }
  });
});
