/**
 * `lite` engine: HTTP fetch + HTML parser (linkedom). No JavaScript, no layout.
 * Cheapest engine: milliseconds per page and no browser process. Supports navigation,
 * content, snapshot, markdown, links, text and cookies; interaction throws
 * EngineCapabilityError so the router can escalate.
 */
import { effectiveTimeout } from '../config.js';
import { parseHTML } from 'linkedom';
import { Cookie as ToughCookie, CookieJar } from 'tough-cookie';
import { PolicyViolationError } from '../errors.js';
import { redactHtml } from '../policy/redact.js';
import type { AgentCommand, AgentState } from '../snapshot/page-agent.js';
import type { RawNode, RawSnapshot } from '../snapshot/types.js';
import { createAgentState, pageAgent } from '../snapshot/page-agent.js';
import { safeFetch } from '../net/http.js';
import type { PdfText } from '../net/pdf-text.js';
import { isPdf, truncationNote } from '../net/pdf-text.js';
import { extractPdfTextIsolated } from '../net/pdf-worker.js';
import { DEFAULT_USER_AGENT } from '../version.js';
import { BaseSession } from './base-session.js';
import type {
  Cookie,
  Engine,
  EngineCapabilities,
  EngineFactory,
  GotoOptions,
  GotoResult,
  Session,
  SessionOptions,
  StorageState,
} from './types.js';

export const LITE_CAPABILITIES: EngineCapabilities = { js: false, layout: false, screenshot: false, pdf: false, cdp: false };

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** How the lite engine renders a response, by Content-Type (and a sniff for unlabelled bodies). */
export type LiteContentKind = 'html' | 'text' | 'json' | 'pdf' | 'binary';

const TEXT_TYPES = /^(text\/|application\/(javascript|ecmascript|x-javascript|x-sh|csv|sql|graphql|yaml|x-yaml|toml)\b)/;
const OCTET = new Set(['application/octet-stream', 'binary/octet-stream']);

export function liteContentKind(contentType: string, raw?: Uint8Array): LiteContentKind {
  const ct = contentType.toLowerCase().split(';')[0]!.trim();
  if (ct === 'application/pdf' || (raw && (ct === '' || OCTET.has(ct)) && isPdf(raw))) return 'pdf';
  if (ct === '' || ct.includes('html') || ct.endsWith('/xml') || ct.endsWith('+xml')) return 'html';
  if (ct === 'application/json' || ct.endsWith('+json') || ct === 'text/json') return 'json';
  if (TEXT_TYPES.test(ct)) return 'text';
  if (raw && OCTET.has(ct) && looksLikeText(raw)) return 'text';
  return 'binary';
}

/** No NUL bytes and valid UTF-8 in the first 4 KB. */
function looksLikeText(raw: Uint8Array): boolean {
  const head = raw.subarray(0, 4096);
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4)));
    return true;
  } catch {
    return false;
  }
}

function htmlPage(title: string, body: string): string {
  return `<html><head><title>${escapeHtml(title)}</title></head><body>${body}</body></html>`;
}

/** HTML for a non-HTML response, so every dump (markdown, text, snapshot) reads it sensibly. */
function nonHtmlDocument(kind: Exclude<LiteContentKind, 'html'>, body: string, raw: Uint8Array, contentType: string, url: string, pdfText?: PdfText): string {
  let name = url;
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || url;
  } catch {
    /* keep the URL */
  }
  switch (kind) {
    case 'json': {
      let pretty = body;
      try {
        pretty = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        /* not valid JSON: show it as received */
      }
      return htmlPage('', `<pre><code class="language-json">${escapeHtml(pretty)}</code></pre>`);
    }
    case 'text':
      return htmlPage('', `<pre>${escapeHtml(body)}</pre>`);
    case 'pdf': {
      const pdf = pdfText ?? { pages: [], encrypted: false };
      const pages = pdf.pages.filter((t) => t.trim());
      const title = pdf.title ?? name;
      // A hostile or huge file stops early: say so, so nobody mistakes the cut for the end.
      const note = pdf.truncated ? `<p>${escapeHtml(truncationNote(pdf.truncated))}</p>` : '';
      if (!pages.length) return htmlPage(title, note);
      const paras = pages.map((t) => t.split(/\n{2,}/).map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>')}</p>`).join('')).join('<hr>');
      return htmlPage(title, `<main>${paras}${note}</main>`);
    }
    case 'binary':
      return htmlPage(name, `<p>${escapeHtml(contentType || 'binary')} response (${raw.byteLength} bytes) not shown.</p>`);
  }
}

interface LiteFrame {
  prefix: string;
  url: string;
  doc: Document;
  state: AgentState;
}

/**
 * Parse HTML into a linkedom Document. linkedom does not implement the HTML5 tree builder's
 * implied tags: with `<head>`, `<body>` or `<html>` omitted (valid HTML5) it leaves the content
 * outside `<body>` and the page reads as empty. Such documents are rebuilt with explicit tags
 * first (see `withExplicitStructure`); well-formed documents are parsed as they are.
 */
export function parseDocument(html: string): Document {
  let doc = parseHTML(html).document as unknown as Document;
  if (!wellFormed(doc)) doc = parseHTML(withExplicitStructure(html)).document as unknown as Document;
  insertImpliedTbody(doc);
  return doc;
}

/**
 * HTML5 tree-builder rule linkedom skips: `<tr>` directly inside `<table>` goes into an implied
 * `<tbody>`. Browsers always build that `<tbody>`, so without it the DOM shapes (and the
 * structural paths refs are carried across engines with) would differ on every table page.
 */
export function insertImpliedTbody(doc: Document): void {
  const tables = doc.querySelectorAll('table');
  for (let i = 0; i < tables.length; i++) {
    const table = tables[i]!;
    let body: Element | null = null;
    for (let n = table.firstChild; n;) {
      const next = n.nextSibling;
      if (n.nodeType === 1) {
        if ((n as Element).tagName.toLowerCase() === 'tr') {
          if (!body) {
            body = doc.createElement('tbody');
            table.insertBefore(body, n);
          }
          body.appendChild(n);
        } else body = null;
      } else if (body && n.nodeType === 3) {
        body.appendChild(n);
      }
      n = next;
    }
  }
}

/** `<html>` with exactly one `<head>` and one `<body>` element child, in that order. */
function wellFormed(doc: Document): boolean {
  const root = doc.documentElement;
  if (!root || root.tagName.toUpperCase() !== 'HTML') return false;
  const kids = Array.from(root.children);
  return kids.length === 2 && kids[0]!.tagName.toUpperCase() === 'HEAD' && kids[1]!.tagName.toUpperCase() === 'BODY';
}

/** Leading content that belongs in `<head>` when the tag is omitted (whitespace, comments, metadata elements). */
const HEAD_ITEM = /^(?:\s+|<!--[\s\S]*?-->|<(?:meta|link|base)\b[^>]*>|<(title|style|script|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>)/i;

/**
 * Apply the HTML5 implied-tag rules that matter for reading a page: one `<html>` (keeping its
 * attributes), a `<head>` holding the explicit head content or the leading metadata elements,
 * and a `<body>` (keeping its attributes) holding everything else.
 */
export function withExplicitStructure(html: string): string {
  let s = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(s);
  if (doctype) s = s.slice(doctype[0].length);
  const htmlAttrs = /<html(\s[^>]*)?>/i.exec(s)?.[1] ?? '';
  const bodyAttrs = /<body(\s[^>]*)?>/i.exec(s)?.[1] ?? '';
  s = s.replace(/<\/?html(?:\s[^>]*)?>/gi, '').replace(/<\/?body(?:\s[^>]*)?>/gi, '');
  let head = '';
  const explicit = /<head(?:\s[^>]*)?>([\s\S]*?)<\/head\s*>/i.exec(s);
  if (explicit) {
    head = explicit[1] ?? '';
    s = s.slice(0, explicit.index) + s.slice(explicit.index + explicit[0].length);
  } else {
    s = s.replace(/<\/?head(?:\s[^>]*)?>/gi, '');
  }
  for (let m = HEAD_ITEM.exec(s); m && m[0].length; m = HEAD_ITEM.exec(s)) {
    head += m[0];
    s = s.slice(m[0].length);
  }
  return `<!doctype html><html${htmlAttrs}><head>${head}</head><body${bodyAttrs}>${s}</body></html>`;
}

export class LiteSession extends BaseSession {
  readonly engine = 'lite';
  readonly capabilities = LITE_CAPABILITIES;
  private readonly jar: CookieJar;
  /** localStorage handed in by storageState: lite cannot use it, but passes it on (escalation). */
  private origins: StorageState['origins'] = [];
  private readonly userAgent: string;
  private currentUrl = '';
  private html = '';
  private doc: Document | undefined;
  private agentState: AgentState = createAgentState();

  constructor(opts: SessionOptions, jar: CookieJar = newJar()) {
    super(opts);
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.jar = jar;
  }

  static async create(opts: SessionOptions, jar?: CookieJar): Promise<LiteSession> {
    const s = new LiteSession(opts, jar);
    if (opts.storageState) {
      await s.setCookies(opts.storageState.cookies);
      s.origins = opts.storageState.origins ?? [];
    }
    return s;
  }

  url(): string {
    return this.currentUrl;
  }

  async goto(url: string, opts: GotoOptions = {}): Promise<GotoResult> {
    if (url === 'about:blank') {
      this.load('about:blank', '<html><head></head><body></body></html>');
      return { url, finalUrl: url, status: null, redirects: [] };
    }
    const res = await safeFetch(url, {
      policy: this.policy,
      userAgent: this.userAgent,
      timeoutMs: effectiveTimeout(opts.timeoutMs, this.timeoutMs),
      cookieJar: this.jar,
      destination: 'document',
      // Redirect hops of an agent navigation get the network-layer checks (taint on a hop to
      // another origin: a same-origin open redirect), like Chromium's intercepted hops.
      onRedirect: async (next) => {
        const d = await this.policy.authorizeRequest({ sessionId: this.id, url: next, method: 'GET', resourceType: 'document', document: true, topLevel: true, pageUrl: this.currentUrl, window: 'action', engine: this.engine });
        if (!d.allowed) throw new PolicyViolationError(d.rule, next, d.reason);
      },
    });
    const kind = liteContentKind(res.contentType, res.raw);
    // PDF text is read off the main thread (bounded in time and memory): a hostile file never stalls the process.
    const pdfText = kind === 'pdf' ? await extractPdfTextIsolated(res.raw) : undefined;
    const html = kind === 'html' ? res.body : nonHtmlDocument(kind, res.body, res.raw, res.contentType, res.finalUrl, pdfText);
    this.load(res.finalUrl, html);
    const retryAfter = res.headers.get('retry-after') ?? undefined;
    return { url, finalUrl: res.finalUrl, status: res.status, contentType: res.contentType, redirects: res.redirects, ...(retryAfter ? { retryAfter } : {}) };
  }

  private load(url: string, html: string): void {
    this.currentUrl = url;
    this.html = html;
    this.doc = parseDocument(html);
    this.agentState = createAgentState();
    this.frames = new Map();
    this.frameCounter = 0;
    this.onNavigated();
  }

  protected async runAgent<T>(cmd: AgentCommand): Promise<T> {
    if (!this.doc) this.load('about:blank', '<html><head></head><body></body></html>');
    return pageAgent(this.doc!, cmd, this.agentState) as T;
  }

  /** Child documents of the current page, keyed by the iframe's ref (fetched once per navigation). */
  private frames = new Map<string, Promise<LiteFrame | null>>();
  private frameCounter = 0;

  private loadFrame(iframe: Element): Promise<LiteFrame | null> {
    const prefix = `f${++this.frameCounter}`;
    const srcdoc = iframe.getAttribute('srcdoc');
    const src = iframe.getAttribute('src');
    const make = (url: string, html: string): LiteFrame => ({ prefix, url, doc: parseDocument(html), state: createAgentState() });
    if (srcdoc !== null) return Promise.resolve(make(this.currentUrl, srcdoc));
    if (!src) return Promise.resolve(null);
    let url: string;
    try {
      url = new URL(src, this.currentUrl).href;
    } catch {
      return Promise.resolve(null);
    }
    if (!/^https?:/i.test(url)) return Promise.resolve(null);
    // Same policy (scheme, origins, SSRF) and cookie jar as the top document.
    return safeFetch(url, { policy: this.policy, userAgent: this.userAgent, timeoutMs: Math.min(this.timeoutMs, 10_000), cookieJar: this.jar, kind: 'request', destination: 'iframe', maxBytes: 2 * 1024 * 1024 })
      .then((res) => (/html|xml/i.test(res.contentType) || res.contentType === '' ? make(res.finalUrl, res.body) : null))
      .catch(() => null);
  }

  /** Lite has no frames of its own, so it fetches iframe documents (one level, max 10) and stitches them in like chromium does. */
  protected override async collectRaw(cmd: Extract<AgentCommand, { cmd: 'snapshot' }>): Promise<RawSnapshot> {
    const main = await this.runAgent<RawSnapshot>(cmd);
    const hosts: RawNode[] = [];
    const find = (list: RawNode[]) => {
      for (const n of list) {
        if (n.role === 'iframe' && n.ref) hosts.push(n);
        if (n.children) find(n.children);
      }
    };
    find(main.nodes);
    for (const host of hosts.slice(0, 10)) {
      let p = this.frames.get(host.ref!);
      if (!p) {
        const el = pageAgent(this.doc!, { cmd: 'resolve', ref: host.ref! }, this.agentState) as Element | null;
        if (!el) continue;
        p = this.loadFrame(el);
        this.frames.set(host.ref!, p);
      }
      const frame = await p;
      if (!frame) continue;
      const sub = pageAgent(frame.doc, { ...cmd, prefix: frame.prefix, seed: this.seedFor(frame.prefix), baseUrl: frame.url }, frame.state) as RawSnapshot;
      host.children = [...(host.children ?? []), ...sub.nodes];
      if (!host.name && sub.title) host.name = sub.title;
      main.hiddenText.count += sub.hiddenText.count;
      main.hiddenText.samples.push(...sub.hiddenText.samples.slice(0, 5));
    }
    return main;
  }

  async content(): Promise<string> {
    return redactHtml(this.html).text;
  }

  async evaluate<T>(): Promise<T> {
    return this.unsupported('evaluate', 'js');
  }
  async click(): Promise<void> {
    this.unsupported('click', 'js');
  }
  async fill(): Promise<void> {
    this.unsupported('fill', 'js');
  }
  async type(): Promise<void> {
    this.unsupported('type', 'js');
  }
  async press(): Promise<void> {
    this.unsupported('press', 'js');
  }
  async select(): Promise<string[]> {
    return this.unsupported('select', 'js');
  }
  async scroll(): Promise<void> {
    this.unsupported('scroll', 'layout');
  }
  async screenshot(): Promise<Buffer> {
    return this.unsupported('screenshot', 'screenshot');
  }
  async pdf(): Promise<Buffer> {
    return this.unsupported('pdf', 'pdf');
  }

  async cookies(urls?: string[]): Promise<Cookie[]> {
    const ser = await this.jar.serialize();
    const all: Cookie[] = (ser?.cookies ?? []).map((c) => {
      const expires = c.expires && c.expires !== 'Infinity' ? Math.floor(new Date(String(c.expires)).getTime() / 1000) : -1;
      const ss = String(c.sameSite ?? 'lax').toLowerCase();
      return {
        name: String(c.key ?? ''),
        value: String(c.value ?? ''),
        domain: (c.hostOnly ? '' : '.') + String(c.domain ?? ''),
        path: String(c.path ?? '/'),
        expires,
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
        sameSite: ss === 'strict' ? 'Strict' : ss === 'none' ? 'None' : 'Lax',
      };
    });
    if (!urls || !urls.length) return all;
    const hosts = urls.map((u) => new URL(u).hostname);
    return all.filter((c) => hosts.some((h) => h === c.domain.replace(/^\./, '') || (c.domain.startsWith('.') && h.endsWith(c.domain))));
  }

  /**
   * Restore cookies (storageState, escalation, setCookies). Host-only cookies (no leading dot,
   * the Playwright convention) are stored without a Domain attribute, which is what they are:
   * tough-cookie would otherwise run its public-suffix check on the host and drop cookies for
   * hosts like `httpbin.org`. A domain cookie whose domain is refused is kept host-only for
   * that host. Nothing is dropped silently: refusals are reported with a process warning.
   */
  async setCookies(cookies: Cookie[]): Promise<void> {
    for (const c of cookies) {
      const domain = c.domain.replace(/^\./, '');
      const hostOnly = !c.domain.startsWith('.');
      const make = (withDomain: boolean) =>
        new ToughCookie({
          key: c.name,
          value: c.value,
          ...(withDomain ? { domain } : {}),
          path: c.path || '/',
          httpOnly: c.httpOnly,
          secure: c.secure,
          sameSite: c.sameSite.toLowerCase(),
          expires: c.expires > 0 ? new Date(c.expires * 1000) : 'Infinity',
        });
      const host = domain.includes(':') && !domain.startsWith('[') ? `[${domain}]` : domain;
      const url = `${c.secure ? 'https' : 'http'}://${host}${c.path?.startsWith('/') ? c.path : '/'}`;
      try {
        await this.jar.setCookie(make(!hostOnly), url);
      } catch (err) {
        const kept = !hostOnly && (await this.jar.setCookie(make(false), url).then(() => true, () => false));
        warnOnce(`lite: cookie "${c.name}" for ${c.domain} ${kept ? 'was restored as host-only' : 'could not be restored'}: ${(err as Error).message}`);
      }
    }
  }

  async storageState(): Promise<StorageState> {
    return { cookies: await this.cookies(), origins: this.origins };
  }

  async close(): Promise<void> {
    this.doc = undefined;
  }
}

/** Cookie jar with the rules a browser applies (special-use names like *.test and localhost allowed). */
function newJar(): CookieJar {
  return new CookieJar(undefined, { allowSpecialUseDomain: true, rejectPublicSuffixes: true });
}

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  if (warned.size > 200) warned.clear();
  warned.add(message);
  process.emitWarning(message, { code: 'UND_LITE_COOKIE' });
}

export class LiteEngine implements Engine {
  readonly name = 'lite';
  readonly cost = 0;
  readonly capabilities = LITE_CAPABILITIES;
  /** One cookie jar per context group (SessionOptions.contextGroup). */
  private readonly jars = new Map<string, CookieJar>();
  async launch(): Promise<void> {}
  async newSession(opts: SessionOptions): Promise<Session> {
    let jar: CookieJar | undefined;
    if (opts.contextGroup !== undefined) {
      jar = this.jars.get(opts.contextGroup) ?? newJar();
      this.jars.set(opts.contextGroup, jar);
    }
    return LiteSession.create(opts, jar);
  }
  async close(): Promise<void> {
    this.jars.clear();
  }
}

export const liteFactory: EngineFactory = {
  name: 'lite',
  cost: 0,
  capabilities: LITE_CAPABILITIES,
  description: 'HTTP fetch + HTML parser (linkedom). No JavaScript, no layout. Fastest.',
  // iframes are fetched and stitched one level deep; <frameset> documents (frames of frames) escalate.
  gaps: ['frameset'],
  knownGaps: ['no JavaScript, layout, screenshots or PDF', 'iframes are read one level deep; <frameset> pages escalate'],
  detect: async () => ({ available: true, detail: 'built in' }),
  create: () => new LiteEngine(),
};
