/**
 * `und fetch <url>` and `und scrape <urls...>`. Loaded on demand by run.ts (it pulls in the
 * browser layer and Playwright).
 */
import fs from 'node:fs';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import { createBrowser } from '../../browser.js';
import type { NavigationResult, UndBrowser, UndPage } from '../../browser.js';
import { readEnvConfig } from '../../config.js';
import { liteContentKind } from '../../engines/lite.js';
import type { WaitUntil } from '../../engines/types.js';
import { ConfirmationRequiredError, PolicyViolationError, RobotsDisallowedError } from '../../errors.js';
import { setDefaultSigner, signerFromEnv, signerFromIdentity } from '../../identity/registry.js';
import { userAgentToken } from '../../identity/user-agent.js';
import { safeFetch } from '../../net/http.js';
import { HostScheduler, parseRetryAfter } from '../../net/rate-limit.js';
import { RobotsCache } from '../../net/robots.js';
import { Policy } from '../../policy/policy.js';
import type { SnapshotMode } from '../../snapshot/types.js';
import type { CliIO, Values } from '../common.js';
import { EXIT, UsageError, engineFlag, formatDecision, normalizeUrl, num, oneOf, sanitizeDeepForTerminal, sanitizeForTerminal } from '../common.js';
import { safetyPolicyOptions } from '../safety-flags.js';

const DUMPS = ['text', 'html', 'markdown', 'links', 'snapshot', 'json'] as const;
type Dump = (typeof DUMPS)[number];
const WAITS = ['load', 'domcontentloaded', 'networkidle', 'commit'];
const MODES = ['full', 'viewport', 'interactive', 'diff'];

/** Dumps that are text for people (and models): control characters are removed from them. */
const TEXT_DUMPS: ReadonlySet<Dump> = new Set<Dump>(['text', 'markdown', 'links', 'snapshot']);

/**
 * JSON output: JSON.stringify escapes C0 controls but writes DEL and C1 (U+0080-U+009F, e.g.
 * the 8-bit CSI U+009B) as they are. Escaping them keeps the same JSON value, terminal-safe.
 */
function escapeJsonControls(json: string): string {
  return json.replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Snapshot warnings worth a line on stderr when the dump itself cannot show them. */
const STDERR_WARNINGS = new Set(['app-shell', 'page-truncated', 'prompt-injection-suspect']);

/** Output files with these extensions get the dump (text); anything else gets the raw bytes of a binary response. */
const TEXT_OUTPUT = /\.(md|markdown|txt|text|json|ndjson|html?|csv|log)$/i;

function makePolicy(v: Values): Policy {
  const env = readEnvConfig();
  return new Policy({ allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork, ...safetyPolicyOptions(v as Record<string, unknown>, env.auditLog) });
}

async function makeBrowser(v: Values, policy: Policy): Promise<UndBrowser> {
  const env = readEnvConfig();
  setDefaultSigner(v.sign ? signerFromIdentity() : signerFromEnv());
  return createBrowser({
    engine: engineFlag(v.engine, env.engine),
    escalate: !v['no-escalate'],
    cdpEndpoint: (v['cdp-endpoint'] as string | undefined) ?? env.cdpEndpoint,
    policy,
    timeoutMs: num('timeout', v.timeout, 30) * 1000,
    headless: v.headed || v.headful ? false : undefined,
  });
}

async function dumpPage(page: UndPage, dump: Dump, v: Values): Promise<unknown> {
  switch (dump) {
    case 'text':
      return page.text();
    case 'html':
      return page.content();
    case 'markdown':
      return page.markdown();
    case 'links':
      return page.links();
    case 'snapshot': {
      const opts = { mode: oneOf<SnapshotMode>('mode', v.mode, MODES, 'full'), maxTokens: v['max-tokens'] ? num('max-tokens', v['max-tokens'], 0) : undefined };
      return (await page.snapshot(opts)).text;
    }
    case 'json': {
      const snap = await page.snapshot({ mode: 'full' });
      return { title: snap.title, markdown: await page.markdown(), links: await page.links(), snapshotTokens: snap.tokens, warnings: snap.warnings };
    }
  }
}

function render(value: unknown): string {
  if (typeof value === 'string') return value.endsWith('\n') ? value : value + '\n';
  if (Array.isArray(value) && value.every((x) => x && typeof x === 'object' && 'href' in x)) {
    return (value as { text: string; href: string }[]).map((l) => `${l.href}\t${l.text}`).join('\n') + '\n';
  }
  return JSON.stringify(value, null, 2) + '\n';
}

function httpError(status: number | null): boolean {
  return status !== null && (status < 200 || status > 299);
}

function statusLine(status: number): string {
  return `HTTP ${status}${STATUS_CODES[status] ? ` ${STATUS_CODES[status]}` : ''}`;
}

/** Response bytes, fetched again with the page's policy (binary responses are not kept by the engines). */
async function rawBody(page: UndPage, url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const res = await safeFetch(url, { policy: page.policy, maxBytes: 200 * 1024 * 1024, destination: 'document' });
  return { bytes: res.raw, contentType: res.contentType };
}

const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'application/zip': 'zip' };

export async function cmdFetch(args: string[], v: Values, io: CliIO): Promise<number> {
  if (args.length !== 1) throw new UsageError('usage: und fetch <url> [options]');
  const url = normalizeUrl(args[0]!);
  const dump = oneOf<Dump>('dump', v.dump, DUMPS, 'markdown');
  const waitUntil = oneOf<WaitUntil>('wait-until', v['wait-until'], WAITS, 'load');
  if (v.mode !== undefined && dump !== 'snapshot') io.stderr.write('und: warning: --mode only applies to --dump snapshot; ignored\n');
  const policy = makePolicy(v);
  const browser = await makeBrowser(v, policy);
  let page: UndPage | undefined;
  try {
    page = await browser.newPage();
    const nav = await page.goto(url, { waitUntil, timeoutMs: num('timeout', v.timeout, 30) * 1000 });
    const kind = nav.contentType ? liteContentKind(nav.contentType) : 'html';
    const ct = (nav.contentType ?? '').split(';')[0]!.trim();
    if ((kind === 'pdf' || kind === 'binary') && v.eval === undefined && !v.screenshot && !v.pdf) {
      // Binary response: save the bytes on request, never print them.
      if (typeof v.output === 'string' && !TEXT_OUTPUT.test(v.output)) {
        const raw = await rawBody(page, nav.finalUrl);
        fs.writeFileSync(v.output, raw.bytes);
        io.stderr.write(`und: saved ${raw.bytes.byteLength} bytes (${raw.contentType || ct}) to ${v.output}\n`);
        return httpFailure(nav, io);
      }
      if (kind === 'binary') {
        const raw = /octet-stream/.test(ct) ? await rawBody(page, nav.finalUrl).catch(() => undefined) : undefined;
        if (!raw || liteContentKind(raw.contentType, raw.bytes) === 'binary') {
          io.stderr.write(`und: ${ct || 'binary'} response is binary and is not printed; use --output file.${EXT[ct] ?? 'bin'} to save it\n`);
          return httpError(nav.status) ? EXIT.HTTP : EXIT.ERROR;
        }
      }
    }
    let out: unknown;
    if (v.eval !== undefined) out = await page.evaluate(v.eval as string);
    else if (dump === 'json') out = { url: nav.url, finalUrl: nav.finalUrl, status: nav.status, engine: page.engine, decision: page.lastDecision, ...((await dumpPage(page, dump, v)) as object) };
    else if (kind === 'text' && (dump === 'markdown' || dump === 'text')) out = (await plainText(page)) ?? (await dumpPage(page, dump, v));
    else out = await dumpPage(page, dump, v);
    if (kind === 'pdf' && v.eval === undefined && dump !== 'json' && typeof out === 'string' && !out.trim()) {
      io.stderr.write(`und: application/pdf response has no extractable text (scanned images, encrypted, or unsupported fonts); use --output file.pdf to save it\n`);
      return httpError(nav.status) ? EXIT.HTTP : EXIT.ERROR;
    }
    // Markdown / text / links / HTML carry no warnings of their own: say on stderr when the page
    // is an unrendered app shell, was truncated, or looks like a prompt-injection attempt.
    if (v.eval === undefined && kind === 'html' && dump !== 'snapshot' && dump !== 'json') {
      const snap = await page.snapshot({ mode: 'interactive' }).catch(() => undefined);
      for (const w of snap?.warnings ?? []) if (STDERR_WARNINGS.has(w.kind)) io.stderr.write(`und: warning: ${w.message}
`);
    }
    if (v.screenshot) await page.screenshot({ path: path.resolve(v.screenshot as string), fullPage: true });
    if (v.pdf) await page.pdf({ path: path.resolve(v.pdf as string) });
    let text = v.eval !== undefined && typeof out !== 'string' ? JSON.stringify(out, null, 2) + '\n' : render(out);
    // Text renderings never carry meaningful control characters: strip them always (also in
    // files). HTML and --eval output stay raw unless they go to a terminal (run.ts cleans that).
    if (v.eval === undefined && TEXT_DUMPS.has(dump)) text = sanitizeForTerminal(text);
    else if (v.eval === undefined && dump === 'json') text = escapeJsonControls(text);
    if (typeof v.output === 'string') fs.writeFileSync(v.output, text);
    else io.stdout.write(text);
    return httpFailure(nav, io);
  } finally {
    // After the dump: it includes escalations the dump or --eval caused.
    if (v.explain && page?.lastDecision) io.stderr.write(formatDecision(page.lastDecision));
    await browser.close();
  }
}

/**
 * A text/plain body exactly as served (engines show it as one <pre>; the page's own text
 * and markdown renderings would collapse its whitespace). Secrets are already redacted by
 * `content()`.
 */
async function plainText(page: UndPage): Promise<string | undefined> {
  const html = await page.content();
  const m = /<pre[^>]*>([\s\S]*)<\/pre>/i.exec(html);
  if (!m) return undefined;
  return m[1]!
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** HTTP error statuses: the body was printed (it is often useful); say so on stderr and exit 4. */
function httpFailure(nav: NavigationResult, io: CliIO): number {
  if (!httpError(nav.status)) return EXIT.OK;
  io.stderr.write(`und: ${statusLine(nav.status!)} for ${nav.finalUrl}\n`);
  return EXIT.HTTP;
}

interface ScrapeRecord {
  url: string;
  ok: boolean;
  status?: number | null;
  finalUrl?: string;
  engine?: string;
  data?: unknown;
  error?: string;
  /** Why the URL was not loaded: `robots` (robots.txt disallows it) or `policy` (SSRF, scope, blocklist...). */
  skipped?: 'robots' | 'policy';
  /** Policy rule that refused the URL (with `skipped: 'policy'`). */
  rule?: string;
  retries?: number;
  /** robots.txt AI preference signals (Content-Usage / Content-Signal); informational, not enforced. */
  aiPreferences?: { contentUsage: Record<string, string>; contentSignal: Record<string, string> };
}

type Failure = 'http' | 'policy' | 'error';

export async function cmdScrape(urlsIn: string[], v: Values, io: CliIO): Promise<number> {
  if (!urlsIn.length) throw new UsageError('usage: und scrape <urls...> [options]');
  const urls = urlsIn.map(normalizeUrl);
  const dump = oneOf<Dump>('dump', v.dump, DUMPS, 'markdown');
  const format = oneOf<'json' | 'ndjson'>('format', v.format, ['json', 'ndjson'], 'ndjson');
  const waitUntil = oneOf<WaitUntil>('wait-until', v['wait-until'], WAITS, 'load');
  const concurrency = Math.max(1, Math.floor(num('concurrency', v.concurrency, 4)));
  for (const flag of ['screenshot', 'pdf']) {
    if (v[flag] !== undefined) io.stderr.write(`und: warning: --${flag} is not supported by scrape (use und fetch per page); ignored\n`);
  }
  if (v.mode !== undefined && dump !== 'snapshot') io.stderr.write('und: warning: --mode only applies to --dump snapshot; ignored\n');
  const scheduler = new HostScheduler({
    intervalMs: num('rate-limit-ms', v['rate-limit-ms'], 1000),
    perHostConcurrency: num('per-host-concurrency', v['per-host-concurrency'], 1),
  });
  const maxRetries = Math.floor(num('max-retries', v['max-retries'], 2));
  const respectRobots = !v['ignore-robots'];
  if (!respectRobots) io.stderr.write('warning: --ignore-robots set; robots.txt will not be checked\n');
  // One Policy for pages and robots.txt: the same SSRF protection, scope, blocklist and hints.
  const policy = makePolicy(v);
  const browser = await makeBrowser(v, policy);
  const robots = new RobotsCache(policy, { userAgent: userAgentToken() });
  const results: ScrapeRecord[] = new Array(urls.length);
  const failures: Failure[] = [];
  const out = typeof v.output === 'string' ? fs.createWriteStream(v.output) : undefined;
  const emit = (s: string) => (out ? out.write(s) : io.stdout.write(s));
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      const url = urls[i]!;
      const rec: ScrapeRecord = { url, ok: false };
      let failure: Failure = 'error';
      try {
        const host = new URL(url).host;
        // The policy first: a URL it refuses is reported as such, not as a robots.txt block.
        const d = await policy.checkUrl(url, 'navigation');
        if (!d.allowed) {
          if (d.network) throw new Error(d.reason);
          rec.skipped = 'policy';
          rec.rule = d.rule;
          rec.error = `blocked by policy (${d.rule}): ${d.reason}`;
          failure = 'policy';
        }
        if (respectRobots && !rec.skipped) {
          const r = await robots.get(url);
          if (r.crawlDelaySec) scheduler.limiter.setHostInterval(host, r.crawlDelaySec * 1000);
          const prefs = r.aiPreferences(url);
          if (Object.keys(prefs.contentUsage).length || Object.keys(prefs.contentSignal).length) rec.aiPreferences = prefs;
          if (!r.isAllowed(url)) {
            rec.skipped = 'robots';
            rec.error = r.unavailableReason ? `not loaded: ${r.unavailableReason} (treated as disallow all)` : 'disallowed by robots.txt';
            failure = 'policy';
          }
        }
        for (let attempt = 0; !rec.skipped; attempt++) {
          const release = await scheduler.acquire(host);
          const page = await browser.newPage();
          try {
            const nav = await page.goto(url, { waitUntil });
            rec.status = nav.status;
            rec.finalUrl = nav.finalUrl;
            rec.engine = nav.engine;
            if (v.explain && page.lastDecision) io.stderr.write(`${url}\n${formatDecision(page.lastDecision)}`);
            if (nav.status === 429 || nav.status === 503) {
              // Back off this host for Retry-After (or exponentially), then retry.
              const wait = parseRetryAfter(nav.retryAfter) ?? scheduler.limiter.hostInterval(host) * 2 ** (attempt + 1);
              if (attempt < maxRetries && wait <= 120_000) {
                scheduler.limiter.backoff(host, wait);
                rec.retries = attempt + 1;
                continue;
              }
              rec.error = `${statusLine(nav.status)}${nav.retryAfter ? ` (Retry-After: ${nav.retryAfter})` : ''}; gave up after ${attempt} retr${attempt === 1 ? 'y' : 'ies'}`;
              failure = 'http';
              break;
            }
            rec.data = v.eval !== undefined ? await page.evaluate(v.eval as string) : await dumpPage(page, dump, v);
            if (httpError(nav.status)) {
              // The body is kept (error pages are often useful), but the record is not ok.
              rec.error = statusLine(nav.status!);
              failure = 'http';
            } else rec.ok = true;
            break;
          } finally {
            await page.close();
            release();
          }
        }
      } catch (err) {
        rec.error = err instanceof Error ? err.message : String(err);
        if (err instanceof PolicyViolationError || err instanceof ConfirmationRequiredError || err instanceof RobotsDisallowedError) failure = 'policy';
      }
      if (!rec.ok) failures.push(failure);
      // Text dumps lose control characters; JSON escapes the rest (DEL, C1) itself.
      if (v.eval === undefined && TEXT_DUMPS.has(dump) && rec.data !== undefined) rec.data = sanitizeDeepForTerminal(rec.data);
      if (rec.error) rec.error = sanitizeForTerminal(rec.error, { singleLine: true });
      results[i] = rec;
      if (format === 'ndjson') emit(escapeJsonControls(JSON.stringify(rec)) + '\n');
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
    if (format === 'json') emit(escapeJsonControls(JSON.stringify(results, null, 2)) + '\n');
  } finally {
    await browser.close();
    if (out) await new Promise((r) => out.end(r));
  }
  // Partial success is success (every record says what happened); when nothing worked,
  // the exit code says why if all failures agree.
  if (failures.length < urls.length) return EXIT.OK;
  if (failures.every((f) => f === 'http')) return EXIT.HTTP;
  if (failures.every((f) => f === 'policy')) return EXIT.POLICY;
  return EXIT.ERROR;
}

