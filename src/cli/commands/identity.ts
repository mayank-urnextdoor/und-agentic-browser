/**
 * `und identity` — Web Bot Auth signing identity.
 *
 *   und identity init [--signature-agent https://bot.example] [--format dictionary|string] [--force]
 *   und identity show [--json]
 *   und identity set --signature-agent <url> [--format dictionary|string]
 *   und identity directory [--authority bot.example]
 *   und identity sign <url> [--method GET]
 */
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { CliIO } from '../run.js';
import type { SignatureAgentFormat } from '../../identity/keys.js';
import { defaultIdentityDir, initIdentity, loadIdentity, permissionProblems, PRIVATE_KEY_FILE, updateIdentityMetadata } from '../../identity/keys.js';
import { DIRECTORY_MEDIA_TYPE, DIRECTORY_PATH, directoryResponse, signatureAgentValue } from '../../identity/signer.js';
import { signerFromIdentity } from '../../identity/registry.js';
import { UndError } from '../../errors.js';

const HELP = `und identity — Web Bot Auth (HTTP Message Signatures for automated traffic)

  und identity init [--signature-agent <https-url>] [--format dictionary|string] [--force]
      Generate an Ed25519 key pair. The private key is stored owner-only in the identity
      directory (${'$'}UND_IDENTITY_DIR or the per-user config dir). --signature-agent is the
      https URL (or origin) where you will host the public key directory.
  und identity show [--json]
      Print the key id (JWK thumbprint), public key and Signature-Agent URL.
  und identity set --signature-agent <https-url> [--format dictionary|string]
      Change the public metadata without touching the key.
  und identity directory [--authority <host>]
      Print the JWKS key directory to host at ${DIRECTORY_PATH}
      (Content-Type: ${DIRECTORY_MEDIA_TYPE}). With --authority, also print the signed
      response headers (possession proof; valid 24 h, regenerate daily).
  und identity sign <url> [--method GET]
      Print the signature headers for one request (for testing with curl).

Options: --dir <path> (identity directory), --format: dictionary = IETF draft
(draft-ietf-webbotauth-httpsig-protocol-01, default), string = legacy form Cloudflare accepts today.
Enable signing: und fetch/scrape --sign, or UND_WEB_BOT_AUTH=1 (UND_WEB_BOT_AUTH_HOSTS to limit hosts).
`;

const FORMATS = ['dictionary', 'string'];

export async function runIdentity(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        'signature-agent': { type: 'string' },
        format: { type: 'string' },
        force: { type: 'boolean' },
        dir: { type: 'string' },
        json: { type: 'boolean' },
        authority: { type: 'string' },
        method: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    io.stderr.write(`und identity: ${(err as Error).message}\n\n${HELP}`);
    return 2;
  }
  const v = parsed.values;
  const [sub, ...rest] = parsed.positionals;
  if (v.help || !sub) {
    io.stdout.write(HELP);
    return v.help ? 0 : 2;
  }
  if (v.format !== undefined && !FORMATS.includes(v.format)) {
    io.stderr.write(`und identity: --format must be one of: ${FORMATS.join(', ')}\n`);
    return 2;
  }
  const format = v.format as SignatureAgentFormat | undefined;
  const dir = v.dir ?? defaultIdentityDir();
  try {
    switch (sub) {
      case 'init': {
        const id = initIdentity({ dir, signatureAgent: v['signature-agent'], format, force: v.force });
        io.stdout.write(`created Ed25519 identity\n  key id   ${id.meta.keyid}\n  private  ${path.join(dir, PRIVATE_KEY_FILE)} (owner-only; never share it)\n`);
        if (id.meta.signatureAgent) io.stdout.write(`  agent    ${id.meta.signatureAgent}\n`);
        io.stdout.write(`next: host the output of \`und identity directory\` at https://<your host>${DIRECTORY_PATH}\n`);
        if (!id.meta.signatureAgent) io.stdout.write('      then run `und identity set --signature-agent https://<your host>`\n');
        return 0;
      }
      case 'show': {
        const id = loadIdentity(dir);
        const fmt = id.meta.format ?? 'dictionary';
        const info = {
          dir: id.dir,
          keyid: id.meta.keyid,
          publicJwk: id.publicJwk,
          signatureAgent: id.meta.signatureAgent ?? null,
          signatureAgentHeaderValue: id.meta.signatureAgent ? signatureAgentValue(id.meta.signatureAgent, fmt) : null,
          format: fmt,
          createdAt: id.meta.createdAt,
          warnings: permissionProblems(dir),
        };
        if (v.json) io.stdout.write(JSON.stringify(info, null, 2) + '\n');
        else {
          io.stdout.write(`key id          ${info.keyid}\npublic key (x)  ${info.publicJwk.x}\nsignature agent ${info.signatureAgent ?? '(not set)'}\nformat          ${fmt}\ndirectory       ${info.dir}\n`);
          for (const w of info.warnings) io.stdout.write(`warning: ${w}\n`);
        }
        return 0;
      }
      case 'set': {
        if (!v['signature-agent'] && !format) throw new UsageError('usage: und identity set --signature-agent <https-url> [--format dictionary|string]');
        const meta = updateIdentityMetadata(dir, { signatureAgent: v['signature-agent'], format });
        io.stdout.write(`updated: signature agent ${meta.signatureAgent ?? '(not set)'}, format ${meta.format ?? 'dictionary'}\n`);
        return 0;
      }
      case 'directory': {
        const id = loadIdentity(dir);
        const res = directoryResponse([id.privateKey], { authority: v.authority });
        if (v.authority) {
          for (const [k, val] of Object.entries(res.headers)) io.stdout.write(`${k}: ${val}\n`);
          io.stdout.write('\n');
        }
        io.stdout.write(res.body);
        return 0;
      }
      case 'sign': {
        const url = rest[0];
        if (!url) throw new UsageError('usage: und identity sign <url> [--method GET]');
        const signer = signerFromIdentity(dir, format ? { format } : {});
        const h = signer.headersFor(v.method ?? 'GET', url);
        if (!h) throw new UsageError(`not signing ${url} (only http/https URLs are signed)`);
        for (const [k, val] of Object.entries(h)) io.stdout.write(`${k}: ${val}\n`);
        return 0;
      }
      default:
        throw new UsageError(`unknown identity command "${sub}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`und identity: ${err.message}\n`);
      return 2;
    }
    const code = err instanceof UndError ? ` [${err.code}]` : '';
    io.stderr.write(`und identity: error${code}: ${(err as Error).message}\n`);
    return 1;
  }
}

class UsageError extends Error {}
