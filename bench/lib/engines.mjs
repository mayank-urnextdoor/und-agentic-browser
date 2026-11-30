// Engines/tools the bench can drive. Each engine:
//   name, description, formats[]
//   init()  -> { ok, reason?, version? }     (checks availability; never throws)
//   capture(url) -> { ok, error?, status?, finalUrl?, navMs?, bytesTransferred?, outputs: { [format]: { content, ms } } }
//   close()
// A format's `ms` is the wall time from start of capture until that format's text was available
// (for Chromium: navigation + settle + extraction of that format; for CLI tools: the whole process run).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadOptional, versionOf } from './deps.mjs';

const now = () => performance.now();

// ------------------------------------------------------------------ lite (HTTP + naive parser)
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', mdash: '—', rarr: '→', larr: '←', deg: '°', times: '×', lsaquo: '‹', rsaquo: '›' };
export function naiveHtmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer|\/table|\/pre|\/blockquote|\/figure)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\r]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}

export function liteEngine() {
  return {
    name: 'lite',
    description: 'Node fetch + naive tag-strip (stand-in for a lite HTTP+parser engine; no JS, no CSS)',
    formats: ['html', 'text'],
    async init() { return { ok: true, version: `node ${process.version}` }; },
    async capture(url) {
      const t0 = now();
      try {
        const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'und-bench-lite/0.1' } });
        const buf = Buffer.from(await res.arrayBuffer());
        const html = buf.toString('utf8');
        const tHtml = now() - t0;
        const text = naiveHtmlToText(html);
        const tText = now() - t0;
        return {
          ok: true, status: res.status, finalUrl: res.url, navMs: tHtml, bytesTransferred: buf.length,
          outputs: { html: { content: html, ms: tHtml }, text: { content: text, ms: tText } },
        };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e), outputs: {} };
      }
    },
    async close() {},
  };
}

// ------------------------------------------------------------------ chromium via playwright-core
export function chromiumEngine({ settleMs = 1500, navTimeoutMs = 30000 } = {}) {
  let browser = null;
  let pw = null;
  return {
    name: 'chromium',
    description: `Playwright Chromium headless; wait = load + networkidle(<=5s) + ${settleMs} ms settle`,
    formats: ['html', 'text', 'aria', 'aria-ai'],
    settleMs,
    async init() {
      const found = await loadOptional('playwright-core') ?? await loadOptional('playwright');
      if (!found) return { ok: false, reason: 'playwright-core not found (npm i playwright-core, or set BENCH_DEPS; see README)' };
      pw = found.mod.chromium ?? found.mod.default?.chromium;
      try {
        browser = await pw.launch({ headless: true });
      } catch (e) {
        return { ok: false, reason: `chromium launch failed: ${String(e.message).split('\n')[0]} (run: npx playwright-core install chromium-headless-shell)` };
      }
      return { ok: true, version: `playwright-core ${versionOf('playwright-core')}, Chromium ${browser.version()}` };
    },
    async capture(url) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      let bytes = 0;
      const pending = [];
      page.on('response', (r) => { pending.push(r.body().then((b) => { bytes += b.length; }).catch(() => {})); });
      const t0 = now();
      try {
        const resp = await page.goto(url, { waitUntil: 'load', timeout: navTimeoutMs });
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        if (settleMs) await page.waitForTimeout(settleMs);
        const navMs = now() - t0;
        const outputs = {};
        let t = now();
        outputs.html = { content: await page.content(), ms: navMs + (now() - t) };
        t = now();
        outputs.text = { content: await page.evaluate(() => document.body?.innerText ?? ''), ms: navMs + (now() - t) };
        t = now();
        try { outputs.aria = { content: await page.ariaSnapshot(), ms: navMs + (now() - t) }; } catch (e) { outputs.aria = { error: String(e.message).split('\n')[0] }; }
        t = now();
        try { outputs['aria-ai'] = { content: await page.ariaSnapshot({ mode: 'ai' }), ms: navMs + (now() - t) }; } catch (e) { outputs['aria-ai'] = { error: String(e.message).split('\n')[0] }; }
        await Promise.all(pending);
        return { ok: true, status: resp?.status() ?? null, finalUrl: page.url(), navMs, bytesTransferred: bytes, outputs };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e).split('\n')[0], outputs: {} };
      } finally {
        await ctx.close().catch(() => {});
      }
    },
    async close() { await browser?.close().catch(() => {}); },
  };
}

// ------------------------------------------------------------------ obscura CLI
export function findObscura() {
  const cands = [];
  if (process.env.OBSCURA_BIN) cands.push(process.env.OBSCURA_BIN);
  cands.push('obscura');
  if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'obscura', 'obscura.exe'));
  for (const c of cands) {
    if (c !== 'obscura' && !existsSync(c)) continue;
    const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0) return { bin: c, version: r.stdout.trim() };
  }
  return null;
}

function runProc(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = now();
    const p = spawn(bin, args, { windowsHide: true });
    const out = [];
    const err = [];
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), ms: now() - t0 });
    });
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout: '', stderr: String(e), ms: now() - t0 }); });
  });
}

export function obscuraEngine({ timeoutMs = 40000 } = {}) {
  let bin = null;
  return {
    name: 'obscura',
    description: 'Obscura CLI `fetch --dump html|text` (one process per format; built-in adaptive wait, 5 s cap)',
    formats: ['html', 'text'],
    async init() {
      const found = findObscura();
      if (!found) return { ok: false, reason: 'obscura binary not found (set OBSCURA_BIN or put it on PATH)' };
      bin = found.bin;
      // report only the binary name, not the full path (avoids leaking local user directories into results)
      return { ok: true, version: `${found.version} (${path.basename(bin)})` };
    },
    async capture(url) {
      const outputs = {};
      let anyOk = false;
      let lastErr = null;
      for (const fmt of ['html', 'text']) {
        const r = await runProc(bin, ['--allow-private-network', 'fetch', url, '--dump', fmt, '--quiet'], timeoutMs);
        if (r.code === 0) { outputs[fmt] = { content: r.stdout, ms: r.ms }; anyOk = true; }
        else { lastErr = `exit ${r.code}: ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`; outputs[fmt] = { error: lastErr, ms: r.ms }; }
      }
      return { ok: anyOk, error: anyOk ? undefined : lastErr, navMs: null, bytesTransferred: null, outputs };
    },
    async close() {},
  };
}

// ------------------------------------------------------------------ und (pluggable adapter)
export function undEngine() {
  let mod = null;
  return {
    name: 'und',
    description: 'und-agentic-browser snapshot via bench/adapters/und.mjs',
    formats: ['und'],
    get labelPatterns() { return mod?.labelPatterns; },
    async init() {
      // UND_ADAPTER=/path/to/adapter.mjs overrides the default adapter location
      const spec = process.env.UND_ADAPTER ? pathToFileURL(path.resolve(process.env.UND_ADAPTER)).href : '../adapters/und.mjs';
      try {
        mod = await import(spec);
      } catch (e) {
        return { ok: false, reason: `cannot import ${spec}: ${e.message}` };
      }
      // probe once so a stub is reported as unavailable instead of failing every scenario
      try {
        await mod.snapshot('about:blank#probe');
      } catch (e) {
        if (e?.code === 'NOT_IMPLEMENTED') return { ok: false, reason: 'adapter is still the stub (NOT_IMPLEMENTED)' };
      }
      return { ok: true, version: `${mod.info?.name ?? 'und'} ${mod.info?.version ?? ''}`.trim() };
    },
    async capture(url) {
      const t0 = now();
      try {
        const content = await mod.snapshot(url);
        return { ok: true, outputs: { und: { content: String(content ?? ''), ms: now() - t0 } } };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e), outputs: {} };
      }
    },
    async close() { await mod?.close?.(); },
  };
}

export function makeEngines(names, opts = {}) {
  const all = {
    lite: () => liteEngine(),
    chromium: () => chromiumEngine(opts),
    obscura: () => obscuraEngine(opts),
    und: () => undEngine(),
  };
  return names.map((n) => {
    if (!all[n]) throw new Error(`unknown engine "${n}" (known: ${Object.keys(all).join(', ')})`);
    return all[n]();
  });
}
