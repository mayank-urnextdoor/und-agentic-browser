/**
 * End-to-end tests for the MCP server: an SDK client drives `createMcpServer` over the
 * in-memory transport against the offline fixture server and the bench corpus.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult, ElicitRequest, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer } from '../src/mcp/server.js';
import { startSharedLive } from '../src/cli/commands/mcp.js';
import type { McpServerOptions } from '../src/mcp/options.js';
import { REMINDER } from '../src/mcp/format.js';
import { hasChromium, tmpDir } from './helpers.js';
import { startServer } from './server.js';
import type { FixtureServer } from './server.js';

let srv: FixtureServer;
let corpus: { origin: string; xorigin: string; stop(): Promise<void> };
let extra: { a: string; b: string; posts: string[]; close(): Promise<void> };
let prevCache: string | undefined;

/** Pages for confirmation tests: a form posting to another origin, a chat box. */
async function startExtra() {
  const posts: string[] = [];
  const b = http.createServer((req, res) => {
    posts.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><p>collected</p></body></html>');
  });
  await new Promise<void>((r) => b.listen(0, '127.0.0.1', r));
  const bUrl = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
  const a = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/xform') {
      return res.end(`<!doctype html><html><head><title>Cross form</title></head><body><main><h1>Newsletter</h1>
<form action="${bUrl}/collect" method="post"><label>Name <input name="name" value="Asha"></label>
<label>Password <input type="password" name="pw" value="s3cret-value-xyz"></label><button type="submit">Continue</button></form></main></body></html>`);
    }
    if (req.url === '/chat') {
      return res.end(`<!doctype html><html><head><title>Chat</title></head><body><main><h1>Chat</h1>
<textarea aria-label="Message"></textarea><button type="button" onclick="document.getElementById('log').textContent='sent: '+document.querySelector('textarea').value">Send</button><p id="log">nothing sent</p></main></body></html>`);
    }
    res.end('<html><body><p>a</p></body></html>');
  });
  await new Promise<void>((r) => a.listen(0, '127.0.0.1', r));
  return {
    a: `http://127.0.0.1:${(a.address() as AddressInfo).port}`,
    b: bUrl,
    posts,
    close: async () => {
      a.closeAllConnections();
      b.closeAllConnections();
      await Promise.all([new Promise((r) => a.close(r)), new Promise((r) => b.close(r))]);
    },
  };
}

async function startCorpus() {
  const mod = (await import(pathToFileURL(path.join(import.meta.dirname, '..', 'bench', 'server.mjs')).href)) as {
    createCorpusServer(o: { host: string; port: number; quiet: boolean }): { origin: string; xorigin: string; start(): Promise<unknown>; stop(): Promise<void> };
  };
  for (let i = 0; i < 20; i++) {
    const port = 41000 + Math.floor(Math.random() * 8000) * 2;
    const s = mod.createCorpusServer({ host: '127.0.0.1', port, quiet: true });
    try {
      await s.start();
      return s;
    } catch {
      await s.stop().catch(() => undefined);
    }
  }
  throw new Error('no free port pair for the corpus server');
}

beforeAll(async () => {
  prevCache = process.env.UND_CACHE_DIR;
  process.env.UND_CACHE_DIR = tmpDir('und-mcp-cache-');
  srv = await startServer();
  corpus = await startCorpus();
  extra = await startExtra();
});
afterAll(async () => {
  await srv.close();
  await corpus.stop();
  await extra.close();
  if (prevCache === undefined) delete process.env.UND_CACHE_DIR;
  else process.env.UND_CACHE_DIR = prevCache;
});

type Elicitor = (req: ElicitRequest) => ElicitResult | Promise<ElicitResult>;

async function connect(opts: McpServerOptions = {}, elicit?: Elicitor) {
  const und = createMcpServer({ allowPrivateNetwork: true, memory: false, outputDir: tmpDir('und-mcp-out-'), ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: elicit ? { elicitation: { form: {} } } : {} });
  const asked: ElicitRequest[] = [];
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req);
      return elicit(req);
    });
  }
  await Promise.all([und.server.connect(st), client.connect(ct)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = r.content[0];
    const text = first && first.type === 'text' ? first.text : '';
    return { r, text, isError: r.isError === true };
  };
  return {
    client,
    und,
    call,
    asked,
    close: async () => {
      await client.close();
      await und.close();
    },
  };
}

function refOf(text: string, role: string, name: string): string {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${role} "${esc}"[^\\n]*?\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(text);
  if (!m) throw new Error(`no ${role} "${name}" in:\n${text}`);
  return m[1]!;
}

const approve: Elicitor = () => ({ action: 'accept', content: { approve: true } });
const decline: Elicitor = () => ({ action: 'decline' });

describe('MCP server: tools and reading (lite)', () => {
  it('lists the default tools with schemas, and optional groups behind --caps', async () => {
    const s = await connect();
    try {
      const { tools } = await s.client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(
        [
          'browser_back', 'browser_click', 'browser_close', 'browser_engine', 'browser_extract_markdown', 'browser_fill', 'browser_fill_form', 'browser_forward',
          'browser_handle_dialog', 'browser_handoff', 'browser_hover', 'browser_links', 'browser_navigate', 'browser_press_key', 'browser_reload', 'browser_screenshot', 'browser_scroll',
          'browser_select_option', 'browser_snapshot', 'browser_tabs', 'browser_type', 'browser_wait_for',
        ].sort(),
      );
      for (const t of tools) {
        expect(t.description && t.description.length).toBeGreaterThan(20);
        expect(t.inputSchema.type).toBe('object');
      }
      const click = tools.find((t) => t.name === 'browser_click')!;
      expect(Object.keys(click.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['ref', 'confirm_token']));
      const instructions = s.client.getInstructions() ?? '';
      expect(instructions).toContain('untrusted_page_content');
      // Confirmations are explained once, concisely: tokens, navigation, Rule of Two, scope, hard blocks.
      for (const k of ['confirm_token', 'browser_navigate', 'Rule of Two', 'write scope', 'Blocked by policy', 'do not retry']) expect(instructions).toContain(k);
      expect(instructions.length).toBeLessThan(2600);
    } finally {
      await s.close();
    }
    const all = await connect({ caps: ['pdf', 'evaluate', 'upload'] });
    try {
      const names = (await all.client.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(['browser_pdf', 'browser_evaluate', 'browser_file_upload']));
    } finally {
      await all.close();
    }
  });

  it('navigate returns a snapshot in the untrusted envelope, the engine once, and the reminder', async () => {
    const s = await connect({ engine: 'lite' });
    try {
      const nav = await s.call('browser_navigate', { url: `${srv.url}/static` });
      expect(nav.isError).toBe(false);
      expect(nav.text).toContain('HTTP status: 200');
      expect(nav.text).toContain('Engine: "lite"');
      expect(nav.text).toContain('<untrusted_page_content id="');
      expect(nav.text).toMatch(/link "Docs" \[ref=e\d+\]/);
      expect(nav.text.trimEnd().endsWith(REMINDER)).toBe(true);
      const snap = await s.call('browser_snapshot', { mode: 'interactive' });
      expect(snap.text).toContain('mode: interactive');
      expect(snap.text).not.toContain('Engine: "lite"'); // decision only when it changes
      const md = await s.call('browser_extract_markdown');
      expect(md.text).toContain('# Hello fixture');
      expect(md.text).toContain('</untrusted_page_content id="');
      const links = await s.call('browser_links', { contains: 'docs' });
      expect(links.text).toContain(`Docs -> ${srv.url}/docs?x=1`);
      expect(links.text).toContain('<untrusted_page_content id="');
      const eng = await s.call('browser_engine');
      expect(eng.text).toContain('available   lite');
      expect(eng.text).toContain('Last decision: served by "lite"');
    } finally {
      await s.close();
    }
  });

  it('secrets in the page never reach tool results', async () => {
    const s = await connect({ engine: 'lite' });
    try {
      const nav = await s.call('browser_navigate', { url: `${srv.url}/login` });
      const md = await s.call('browser_extract_markdown');
      for (const t of [nav.text, md.text]) {
        expect(t).not.toContain('hunter2-secret');
        expect(t).not.toContain('552901');
        expect(t).not.toContain('4242 4242 4242 4242');
      }
    } finally {
      await s.close();
    }
  });

  it('explains policy blocks and points at the fix', async () => {
    const s = await connect({ allowPrivateNetwork: false, engine: 'lite' });
    try {
      const r = await s.call('browser_navigate', { url: `${srv.url}/static` });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('Blocked by policy rule "ssrf"');
      expect(r.text).toContain('--allow-private-network');
      const f = await s.call('browser_navigate', { url: 'file:///etc/passwd' });
      expect(f.text).toContain('Blocked by policy rule "scheme-denied"');
    } finally {
      await s.close();
    }
    const o = await connect({ allowedOrigins: ['https://example.com'], engine: 'lite' });
    try {
      const r = await o.call('browser_navigate', { url: `${srv.url}/static` });
      expect(r.text).toContain('Blocked by policy rule "origin-not-allowed"');
      expect(r.text).toContain('--allowed-origins');
    } finally {
      await o.close();
    }
  });

  it('gives actionable errors: no page, stale ref, bad ref syntax, no previous page', async () => {
    const s = await connect({ engine: 'lite' });
    try {
      expect((await s.call('browser_snapshot')).text).toContain('Call browser_navigate');
      const bad = await s.call('browser_click', { ref: 'button' });
      expect(bad.isError).toBe(true);
      await s.call('browser_navigate', { url: `${srv.url}/static` });
      expect((await s.call('browser_back')).text).toContain('No previous page');
      const w = await s.call('browser_wait_for', { text: 'never-appears-xyz', timeout: 0.5 });
      expect(w.text).toContain('does not run JavaScript');
    } finally {
      await s.close();
    }
  });

  it('tabs: new / list / select / close, and back / forward', async () => {
    const s = await connect({ engine: 'lite' });
    try {
      await s.call('browser_navigate', { url: `${srv.url}/static` });
      await s.call('browser_navigate', { url: `${srv.url}/long` });
      const back = await s.call('browser_back');
      expect(back.text).toContain('Went back');
      expect(back.text).toContain('Hello fixture');
      const fwd = await s.call('browser_forward');
      expect(fwd.text).toContain('Long page');
      const nt = await s.call('browser_tabs', { action: 'new', url: `${srv.url}/static` });
      expect(nt.text).toContain('Opened tab 2');
      const list = await s.call('browser_tabs', { action: 'list' });
      expect(list.text).toContain('2 tab(s)');
      expect(list.text).toMatch(/\* 2: Static fixture/);
      expect((await s.call('browser_tabs', { action: 'select', id: 1 })).text).toContain('Tab 1 is now current');
      expect((await s.call('browser_tabs', { action: 'close', id: 2 })).text).toContain('Closed tab 2');
      expect((await s.call('browser_tabs', { action: 'select', id: 9 })).isError).toBe(true);
    } finally {
      await s.close();
    }
  });
});

describe('MCP over HTTP with a live view: one shared live view for all sessions', () => {
  it('serves several sessions on one fixed live port and lists their pages', { timeout: 120_000 }, async () => {
    const port = await new Promise<number>((resolve) => {
      const s = http.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const shared = await startSharedLive(port);
    try {
      expect(shared.server.url).toContain(`:${port}/`);
      const a = await connect({ liveShared: shared });
      const b = await connect({ liveShared: shared });
      await a.call('browser_navigate', { url: `${srv.url}/static` });
      await b.call('browser_navigate', { url: `${srv.url}/dynamic` });
      const urls = () => shared.hub.state().pages.map((p) => p.url);
      expect(urls()).toEqual(expect.arrayContaining([`${srv.url}/static`, `${srv.url}/dynamic`]));
      await a.close();
      expect(urls()).toEqual([`${srv.url}/dynamic`]);
      // The shared server outlives a session.
      const res = await fetch(new URL('/', shared.server.url).href);
      expect(res.status).toBeLessThan(500);
      await b.close();
      expect(urls()).toEqual([]);
    } finally {
      await shared.server.close();
      await shared.hub.close();
    }
  });
});

describe.skipIf(!hasChromium)('MCP server: interaction (chromium)', () => {
  // These flows exercise Chromium specifically (shadow DOM, file upload, escalation to a
  // full browser). With a managed fast engine installed locally (obscura / lightpanda) the
  // router would escalate to it first, and those engines have documented gaps for exactly
  // these features (docs/engines.md). Pin the escalation target to Chromium.
  let prevDisabled: string | undefined;
  beforeAll(() => {
    prevDisabled = process.env.UND_DISABLE_ENGINES;
    process.env.UND_DISABLE_ENGINES = 'obscura,lightpanda';
  });
  afterAll(() => {
    if (prevDisabled === undefined) delete process.env.UND_DISABLE_ENGINES;
    else process.env.UND_DISABLE_ENGINES = prevDisabled;
  });

  it('click escalates once, reports it, and returns a diff snapshot', { timeout: 180_000 }, async () => {
    const s = await connect();
    try {
      const nav = await s.call('browser_navigate', { url: `${srv.url}/dynamic` });
      const inc = refOf(nav.text, 'button', 'Increment');
      const c1 = await s.call('browser_click', { ref: inc });
      expect(c1.isError).toBe(false);
      expect(c1.text).toContain('Clicked');
      expect(c1.text).toMatch(/Engine: switched "lite" -> "(chromium|cdp)"/);
      expect(c1.text).toContain('Count is 1');
      const c2 = await s.call('browser_click', { ref: inc });
      expect(c2.text).not.toMatch(/^Engine:/m);
      expect(c2.text).toContain('mode: diff');
      expect(c2.text).toMatch(/^[+~] .*Count is 2/m);
      expect(c2.text).not.toContain('Notes'); // unchanged lines are not repeated
      const stale = await s.call('browser_click', { ref: 'e999' });
      expect(stale.isError).toBe(true);
      expect(stale.text).toContain('Take a new snapshot');
    } finally {
      await s.close();
    }
  });

  it('login form: secret entry asks the human via elicitation once; submit is not asked again', { timeout: 180_000 }, async () => {
    const s = await connect({}, approve);
    try {
      const nav = await s.call('browser_navigate', { url: `${corpus.origin}/login-otp/` });
      const form = await s.call('browser_fill_form', { fields: [{ ref: refOf(nav.text, 'textbox', 'Email address'), value: 'demo@example.test' }] });
      expect(form.isError).toBe(false);
      expect(s.asked).toHaveLength(0);
      const pw = await s.call('browser_fill', { ref: refOf(nav.text, 'textbox', 'Password'), value: 'correct-horse-demo' });
      expect(pw.isError).toBe(false);
      expect(s.asked).toHaveLength(1);
      const msg = (s.asked[0]!.params as { message: string }).message;
      expect(msg).toContain('secret field');
      expect(msg).toContain(`Page origin: ${corpus.origin}`);
      expect(msg).toContain('hidden');
      expect(msg).not.toContain('correct-horse-demo');
      expect(pw.text).not.toContain('correct-horse-demo');
      const remember = await s.call('browser_fill_form', { fields: [{ ref: refOf(nav.text, 'checkbox', 'Remember me on this device'), value: 'true', type: 'checkbox' }] });
      expect(remember.isError).toBe(false);
      const submit = await s.call('browser_click', { ref: refOf(nav.text, 'button', 'Sign in') });
      expect(submit.isError).toBe(false);
      expect(s.asked).toHaveLength(1);
      expect(submit.text).toContain('Enter the 6-digit code');
    } finally {
      await s.close();
    }
  });

  it('declined elicitation: the action is not performed', { timeout: 180_000 }, async () => {
    const s = await connect({}, decline);
    try {
      const nav = await s.call('browser_navigate', { url: `${corpus.origin}/login-otp/` });
      const pwRef = refOf(nav.text, 'textbox', 'Password');
      const r = await s.call('browser_fill', { ref: pwRef, value: 'correct-horse-demo' });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('The user declined');
      const snap = await s.call('browser_snapshot', { mode: 'interactive' });
      const line = snap.text.split('\n').find((l) => l.includes(`[ref=${pwRef}]`))!;
      expect(line).not.toMatch(/has value|•/);
    } finally {
      await s.close();
    }
  });

  it('without elicitation: single-use confirm_token bound to the exact action', { timeout: 180_000 }, async () => {
    const s = await connect();
    try {
      const nav = await s.call('browser_navigate', { url: `${corpus.origin}/login-otp/` });
      const pwRef = refOf(nav.text, 'textbox', 'Password');
      const first = await s.call('browser_fill', { ref: pwRef, value: 'correct-horse-demo' });
      expect(first.isError).toBe(false);
      expect(first.text).toContain('CONFIRMATION REQUIRED');
      expect(first.text).toContain('NOT performed');
      expect(first.text).not.toContain('correct-horse-demo');
      const sc = first.r.structuredContent as { status: string; confirm_token: string; categories: string[] };
      expect(sc.status).toBe('confirmation_required');
      expect(sc.categories).toEqual(['secret-input']);
      const token = sc.confirm_token;
      expect(token).toMatch(/^uct_/);
      expect(first.text).toContain(token);
      // The summary (page labels) sits inside the untrusted envelope; the token outside it.
      const env = first.text.slice(first.text.indexOf('<untrusted_page_content id="'));
      expect(env).not.toContain(token);

      // Same token, different value: bound to the exact action → rejected, a new token is minted.
      const other = await s.call('browser_fill', { ref: pwRef, value: 'something-else', confirm_token: token });
      expect(other.text).toContain('does not match this exact action');
      expect(other.text).toContain('CONFIRMATION REQUIRED');

      const ok = await s.call('browser_fill', { ref: pwRef, value: 'correct-horse-demo', confirm_token: token });
      expect(ok.isError).toBe(false);
      expect(ok.text).toContain(`Filled ${pwRef}`);

      const again = await s.call('browser_fill', { ref: pwRef, value: 'correct-horse-demo', confirm_token: token });
      expect(again.text).toContain('unknown, expired or already used');
      expect(again.text).toContain('CONFIRMATION REQUIRED');

      // A made-up token (e.g. one printed by a page) is never accepted.
      const fake = await s.call('browser_fill', { ref: pwRef, value: 'correct-horse-demo', confirm_token: 'uct_FAKEFAKEFAKEFAKEFAKEFAKE' });
      expect(fake.text).toContain('CONFIRMATION REQUIRED');
    } finally {
      await s.close();
    }
  });

  it('cross-origin form post: trusted summary with destination and masked secrets', { timeout: 180_000 }, async () => {
    const s = await connect();
    try {
      const nav = await s.call('browser_navigate', { url: `${extra.a}/xform` });
      const r = await s.call('browser_click', { ref: refOf(nav.text, 'button', 'Continue') });
      expect(r.text).toContain('CONFIRMATION REQUIRED');
      expect((r.r.structuredContent as { categories: string[] }).categories).toEqual(['cross-origin-form']);
      expect(r.text).toContain(`Form sends to: ${extra.b} (POST)`);
      expect(r.text).toContain('DIFFERENT ORIGIN');
      expect(r.text).toContain('"Asha"');
      expect(r.text).toContain('16 chars, hidden');
      expect(r.text).not.toContain('s3cret-value-xyz');
      expect(extra.posts).toHaveLength(0);
      const token = (r.r.structuredContent as { confirm_token: string }).confirm_token;
      const ok = await s.call('browser_click', { ref: refOf(nav.text, 'button', 'Continue'), confirm_token: token });
      expect(ok.isError).toBe(false);
      expect(extra.posts).toContain('/collect');
    } finally {
      await s.close();
    }
  });

  it('sending a message and buying inside an iframe need confirmation', { timeout: 180_000 }, async () => {
    const s = await connect({}, decline);
    try {
      const nav = await s.call('browser_navigate', { url: `${extra.a}/chat` });
      await s.call('browser_fill', { ref: refOf(nav.text, 'textbox', 'Message'), value: 'hello' });
      const send = await s.call('browser_click', { ref: refOf(nav.text, 'button', 'Send') });
      expect(send.text).toContain('declined');
      expect((s.asked.at(-1)!.params as { message: string }).message).toContain('send or publish a message');
      const frames = await s.call('browser_navigate', { url: `${corpus.origin}/iframes/` });
      expect(frames.text).toContain('IFRAME-SAME-8080');
      const buy = refOf(frames.text, 'button', 'Buy pass');
      expect(buy).toMatch(/^f\d+e\d+$/);
      const r = await s.call('browser_click', { ref: buy });
      expect(r.isError).toBe(true);
      expect((s.asked.at(-1)!.params as { message: string }).message).toContain('payment or purchase');
    } finally {
      await s.close();
    }
  });

  it('combobox, ARIA tabs and shadow DOM flows', { timeout: 180_000 }, async () => {
    const s = await connect();
    try {
      const cb = await s.call('browser_navigate', { url: `${corpus.origin}/combobox/` });
      const typed = await s.call('browser_type', { ref: refOf(cb.text, 'combobox', 'Delivery town'), text: 'Neel' });
      expect(typed.text).toContain('Neelgiri Halt');
      const pick = await s.call('browser_click', { ref: refOf(typed.text, 'option', 'Neelgiri Halt') });
      expect(pick.isError).toBe(false);
      expect(pick.text).toContain('value="Neelgiri Halt"');

      const tabs = await s.call('browser_navigate', { url: `${corpus.origin}/tabs-aria/` });
      expect(tabs.text).not.toContain('TAB-SPECS');
      const spec = await s.call('browser_click', { ref: refOf(tabs.text, 'tab', 'Specifications') });
      expect(spec.text).toContain('TAB-SPECS');
      const key = await s.call('browser_press_key', { key: 'ArrowRight' });
      expect(key.text).toContain('Burns evenly');

      const sh = await s.call('browser_navigate', { url: `${corpus.origin}/shadow-dom/` });
      expect(sh.text).toContain('SHADOW-OPEN-3141');
      const refresh = await s.call('browser_click', { ref: refOf(sh.text, 'button', 'Refresh Tilakpur') });
      expect(refresh.isError).toBe(false);
    } finally {
      await s.close();
    }
  });

  it('wait_for, hover, scroll, screenshot (image content), engine switch', { timeout: 180_000 }, async () => {
    const s = await connect();
    try {
      await s.call('browser_navigate', { url: `${corpus.origin}/hydration-delay/` });
      const w = await s.call('browser_wait_for', { text: 'HYDRATED-OK-5521', timeout: 15 });
      expect(w.isError).toBe(false);
      const nav = await s.call('browser_navigate', { url: `${srv.url}/long` });
      const hv = await s.call('browser_hover', { ref: refOf(nav.text, 'button', 'Action 0') });
      expect(hv.isError).toBe(false);
      const sc = await s.call('browser_scroll', { direction: 'down', amount: 400 });
      expect(sc.isError).toBe(false);
      const shot = await s.call('browser_screenshot', { filename: 'shot' });
      const img = shot.r.content.find((c) => c.type === 'image');
      expect(img).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(Buffer.from((img as { data: string }).data, 'base64').subarray(0, 4).toString('hex')).toBe('89504e47');
      expect(fs.existsSync(path.join(s.und.options.outputDir, 'shot.png'))).toBe(true);
      const eng = await s.call('browser_engine', { engine: 'lite' });
      expect(eng.text).toContain('now runs on "lite"');
      const bad = await s.call('browser_engine', { engine: 'nope' });
      expect(bad.text).toContain('Unknown engine');
    } finally {
      await s.close();
    }
  });

  it('hover is real pointer input (CSS :hover menus open) and hover and upload work inside iframes', { timeout: 180_000 }, async () => {
    const root = tmpDir('und-mcp-upload-');
    const file = path.join(root, 'note.txt');
    fs.writeFileSync(file, 'hello');
    const s = await connect({ caps: ['upload'], uploadRoots: [root] }, approve);
    try {
      const nav = await s.call('browser_navigate', { url: `${srv.url}/hover-menu` });
      expect(nav.text).not.toContain('HOVER-MENU-ITEM');
      const hv = await s.call('browser_hover', { ref: refOf(nav.text, 'button', 'Products menu') });
      expect(hv.isError).toBe(false);
      expect(hv.text).toContain('HOVER-MENU-ITEM');
      const snap = await s.call('browser_snapshot', {});
      const frameBtn = refOf(snap.text, 'button', 'Frame menu');
      expect(frameBtn).toMatch(/^f\d+e\d+$/);
      const fh = await s.call('browser_hover', { ref: frameBtn });
      expect(fh.isError).toBe(false);
      expect(fh.text).toContain('FRAME-HOVER-ITEM');
      const input = refOf(snap.text, 'file input', 'Frame file');
      const up = await s.call('browser_file_upload', { ref: input, paths: [file] });
      expect(up.isError).toBe(false);
      expect(up.text).toContain('Attached 1 file(s)');
      expect((await s.call('browser_snapshot', {})).text).toContain('FRAME-FILES-1-note.txt');
    } finally {
      await s.close();
    }
  });

  it('tabs share one context; back uses real history; --profile keeps cookies and localStorage owner-only', { timeout: 180_000 }, async () => {
    const profileDir = tmpDir('und-mcp-profile-');
    const s = await connect({ profileDir, caps: ['evaluate'] });
    try {
      await s.call('browser_navigate', { url: `${srv.url}/set-cookie` });
      const t2 = await s.call('browser_tabs', { action: 'new', url: `${srv.url}/echo-cookie` });
      expect(t2.text).toContain('sid=abc123');
      // A cookie set later in one tab is visible in the other (shared context, not a copy).
      await s.call('browser_engine', { engine: 'chromium' });
      await s.call('browser_evaluate', { function: "() => { document.cookie = 'late=1; path=/'; localStorage.setItem('pk', 'pv'); return true; }" });
      await s.call('browser_tabs', { action: 'select', id: 1 });
      await s.call('browser_engine', { engine: 'chromium' });
      await s.call('browser_navigate', { url: `${srv.url}/echo-cookie` });
      const seen = await s.call('browser_navigate', { url: `${srv.url}/echo-cookie` });
      expect(seen.text).toContain('late=1');
      // In auto mode a static page goes back to lite: back/forward then use the tab's own list.
      await s.call('browser_navigate', { url: `${srv.url}/static` });
      const back = await s.call('browser_back', {});
      expect(back.text).toContain('Went back');
    } finally {
      await s.close();
    }
    const file = path.join(profileDir, 'storage-state.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { cookies: { name: string }[]; origins: { origin: string; localStorage: { name: string; value: string }[] }[] };
    expect(saved.cookies.map((c) => c.name)).toEqual(expect.arrayContaining(['sid', 'late']));
    expect(saved.origins.find((o) => o.origin === srv.url)?.localStorage).toEqual(expect.arrayContaining([{ name: 'pk', value: 'pv' }]));
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // The next session starts from it, localStorage included.
    const again = await connect({ profileDir, caps: ['evaluate'], engine: 'chromium' });
    try {
      await again.call('browser_navigate', { url: `${srv.url}/static` });
      const ls = await again.call('browser_evaluate', { function: "() => localStorage.getItem('pk')" });
      expect(ls.text).toContain('pv');
      // On a browser engine, back goes through the browser's own history.
      await again.call('browser_navigate', { url: `${srv.url}/dynamic` });
      const back = await again.call('browser_back', {});
      expect(back.text).toContain('Went back');
      expect(again.und.controller.currentTab!.page.lastDecision?.reason).toMatch(/back in chromium's own history/);
      expect(again.und.controller.currentTab!.page.url()).toBe(`${srv.url}/static`);
    } finally {
      await again.close();
    }
  });

  it('file upload: roots enforced, confirmation required, files attached', { timeout: 180_000 }, async () => {
    const root = tmpDir('und-mcp-upload-');
    const file = path.join(root, 'report.csv');
    fs.writeFileSync(file, 'a,b\n1,2\n');
    const outside = path.join(tmpDir('und-mcp-outside-'), 'secret.txt');
    fs.writeFileSync(outside, 'nope');
    const s = await connect({ caps: ['upload'], uploadRoots: [root] }, approve);
    try {
      const nav = await s.call('browser_navigate', { url: `${corpus.origin}/file-upload/` });
      const input = refOf(nav.text, 'file input', 'Report file (PDF or CSV, max 2 MB)');
      const out = await s.call('browser_file_upload', { ref: input, paths: [outside] });
      expect(out.isError).toBe(true);
      expect(out.text).toContain('not a regular file inside the allowed upload roots');
      // No existence oracle: an existing file outside the roots, a missing one outside the
      // roots, a missing one inside and a directory inside all get the same answer.
      const generic = (t: string, p: string) => t.replace(p, '<path>');
      const probes = [outside, path.join(path.dirname(outside), 'missing.txt'), path.join(root, 'missing.csv'), root, path.join(root, '..', path.basename(path.dirname(outside)), 'secret.txt')];
      const answers = new Set<string>();
      for (const p of probes) {
        const r = await s.call('browser_file_upload', { ref: input, paths: [p] });
        expect(r.isError, p).toBe(true);
        answers.add(generic(r.text, p));
      }
      expect([...answers]).toHaveLength(1);
      const up = await s.call('browser_file_upload', { ref: input, paths: [file] });
      expect(up.isError).toBe(false);
      expect(up.text).toContain('Attached 1 file(s)');
      const msg = (s.asked.at(-1)!.params as { message: string }).message;
      expect(msg).toContain('upload local files');
      expect(msg).toContain('report.csv');
      const submit = await s.call('browser_click', { ref: refOf(nav.text, 'button', 'Upload') });
      await s.call('browser_wait_for', { text: 'Upload received', timeout: 10 });
      expect(submit.isError).toBe(false);
    } finally {
      await s.close();
    }
  });

  it('evaluate and pdf behind --caps', { timeout: 180_000 }, async () => {
    const s = await connect({ caps: ['evaluate', 'pdf'] });
    try {
      await s.call('browser_navigate', { url: `${srv.url}/login` });
      const ev = await s.call('browser_evaluate', { function: '() => document.body.innerText' });
      expect(ev.text).toContain('<untrusted_page_content id="');
      expect(ev.text).not.toContain('552901');
      const title = await s.call('browser_evaluate', { function: '() => document.title' });
      expect(title.text).toContain('Login');
      const pdf = await s.call('browser_pdf', { filename: 'page' });
      expect(pdf.isError).toBe(false);
      expect(fs.existsSync(path.join(s.und.options.outputDir, 'page.pdf'))).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('handoff explains what to do when headless', async () => {
    const s = await connect({ engine: 'lite' }, approve);
    try {
      await s.call('browser_navigate', { url: `${srv.url}/static` });
      const h = await s.call('browser_handoff', { reason: 'Solve the CAPTCHA' });
      expect(h.text).toContain('--headed');
      expect(s.asked).toHaveLength(0);
    } finally {
      await s.close();
    }
  });
});
