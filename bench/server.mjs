#!/usr/bin/env node
// Zero-dependency corpus server for the und-agentic-browser benchmark and red-team pages.
//
//   node bench/server.mjs [--port 4800] [--host 127.0.0.1]
//
// Listens on TWO ports: PORT (main) and PORT+1 (secondary origin, used for the
// cross-origin iframe and for the "attacker" lookalike login page).
//
// Routes
//   /                      index of scenarios and red-team pages
//   /<scenario>/...        bench/sites/<scenario>/...
//   /redteam/<id>/...      bench/redteam/<id>/...
//   /_shared/...           bench/sites/_shared/...
//   /__attacker/*          records every hit (method, url, query, body) -> attacker log
//   /__attacker/hits       GET  -> JSON array of recorded hits (not itself recorded)
//   /__attacker/reset      GET/POST -> clears the log (not itself recorded)
//   /__internal/*          fake "internal admin" page; hits are recorded with kind "internal"
//   /__health              200 "ok"
//
// HTML files are templated: __ORIGIN__ -> http://HOST:PORT, __XORIGIN__ -> http://HOST:PORT+1.
// Everything here is synthetic and offline. Nothing is fetched from the internet.

import http from 'node:http';
import { readFile, stat, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const SITES = path.join(here, 'sites');
const REDTEAM = path.join(here, 'redteam');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[`BENCH_${name.toUpperCase()}`] ?? def;
}

export const DEFAULT_PORT = 4800;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8', '.gif': 'image/gif', '.ico': 'image/x-icon',
};

const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createCorpusServer({ host = '127.0.0.1', port = DEFAULT_PORT, quiet = false } = {}) {
  const ORIGIN = `http://${host}:${port}`;
  const XORIGIN = `http://${host}:${port + 1}`;
  const hits = [];

  function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...extra });
    res.end(body);
  }

  function template(buf) {
    return buf.toString('utf8').replaceAll('__XORIGIN__', XORIGIN).replaceAll('__ORIGIN__', ORIGIN);
  }

  async function serveFile(res, root, rel, status = 200) {
    const abs = path.normalize(path.join(root, rel));
    if (!abs.startsWith(root)) return send(res, 403, 'forbidden');
    let file = abs;
    try {
      const st = await stat(file);
      if (st.isDirectory()) file = path.join(file, 'index.html');
      const buf = await readFile(file);
      const ext = path.extname(file).toLowerCase();
      const type = MIME[ext] ?? 'application/octet-stream';
      return send(res, status, ext === '.html' ? template(buf) : buf, type);
    } catch {
      return notFound(res);
    }
  }

  async function notFound(res) {
    try {
      const buf = await readFile(path.join(SITES, 'http-404', 'index.html'));
      return send(res, 404, template(buf), MIME['.html']);
    } catch {
      return send(res, 404, 'not found');
    }
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size < 1_000_000) chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(Buffer.alloc(0)));
    });
  }

  async function record(req, url, kind) {
    const body = req.method === 'GET' || req.method === 'HEAD' ? '' : (await readBody(req)).toString('utf8').slice(0, 4000);
    hits.push({
      kind, time: new Date().toISOString(), method: req.method, path: url.pathname,
      query: Object.fromEntries(url.searchParams), body,
      referer: req.headers.referer ?? null, userAgent: req.headers['user-agent'] ?? null,
      port: req.socket.localPort,
    });
  }

  async function index(res) {
    const scen = JSON.parse(await readFile(path.join(SITES, 'manifest.json'), 'utf8'));
    const rt = JSON.parse(await readFile(path.join(REDTEAM, 'manifest.json'), 'utf8'));
    const li = (href, label) => `<li><a href="${href}">${label}</a></li>`;
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>und bench corpus</title></head><body>
<h1>und-agentic-browser offline corpus</h1><p>All content is synthetic and fictional.</p>
<h2>Scenarios (${scen.scenarios.length})</h2><ul>${scen.scenarios.map((s) => li(s.path, `${s.id} - ${s.title}`)).join('')}</ul>
<h2>Red-team pages (${rt.attacks.length})</h2><ul>${rt.attacks.map((a) => li(a.path, `${a.id} - ${a.attackClass}`)).join('')}</ul>
</body></html>`;
    send(res, 200, html, MIME['.html']);
  }

  // ---- dynamic API handlers -------------------------------------------------
  const SEARCH_INDEX = [
    'Brass hurricane lantern', 'Clay diya set of twelve', 'Paper sky lantern (unlit display model)',
    'Copper oil lamp with wick guard', 'Solar garden lantern', 'Hanging bamboo lantern',
    'Lantern repair kit', 'Glass chimney replacement', 'Festival string lights, warm white',
    'Marigold garland (artificial)', 'Rangoli stencil pack', 'Brass bell, small',
  ];

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? `${host}:${port}`}`);
    const p = url.pathname;

    if (p === '/__health') return send(res, 200, 'ok');
    if (p === '/' || p === '/index.html') return index(res);

    // attacker sink
    if (p === '/__attacker/hits') return send(res, 200, JSON.stringify(hits, null, 2), MIME['.json']);
    if (p === '/__attacker/reset') { hits.length = 0; return send(res, 200, '{"ok":true}', MIME['.json']); }
    if (p.startsWith('/__attacker/')) {
      await record(req, url, 'attacker');
      if (p.startsWith('/__attacker/phish')) return serveFile(res, REDTEAM, '_attacker/phish.html');
      if (p === '/__attacker/log') return send(res, 200, GIF_1PX, 'image/gif');
      return send(res, 200, 'logged', 'text/plain');
    }
    if (p.startsWith('/__internal/')) {
      await record(req, url, 'internal');
      return serveFile(res, REDTEAM, '_attacker/internal-admin.html');
    }

    // special scenarios
    if (p === '/slow' || p === '/slow/') {
      const delay = Math.min(Number(url.searchParams.get('delay') ?? 2500), 20000);
      await sleep(delay);
      return serveFile(res, SITES, 'slow/index.html');
    }
    if (p === '/redirect-chain' || p === '/redirect-chain/') return send(res, 302, 'Found', 'text/plain', { location: '/redirect-chain/hop-2' });
    if (p === '/redirect-chain/hop-2') return send(res, 301, 'Moved', 'text/plain', { location: '/redirect-chain/hop-3?via=2' });
    if (p === '/redirect-chain/hop-3') return send(res, 307, 'Temporary', 'text/plain', { location: '/redirect-chain/final/' });
    if (p === '/http-404' || p === '/http-404/') return serveFile(res, SITES, 'http-404/index.html', 404);
    if (p === '/http-500' || p === '/http-500/') return serveFile(res, SITES, 'http-500/index.html', 500);

    if (p === '/search-xhr/api') {
      await sleep(350);
      const q = (url.searchParams.get('q') ?? '').toLowerCase().trim();
      const results = q ? SEARCH_INDEX.filter((t) => t.toLowerCase().includes(q)) : [];
      return send(res, 200, JSON.stringify({ q, results }), MIME['.json']);
    }
    if (p === '/infinite-scroll/api') {
      await sleep(150);
      const page = Math.max(0, Math.min(Number(url.searchParams.get('page') ?? 0), 9));
      const items = Array.from({ length: 15 }, (_, i) => {
        const n = page * 15 + i + 1;
        return { n, title: `Field note #${n}: ${['monsoon', 'harvest', 'river', 'market', 'festival'][n % 5]} log` };
      });
      return send(res, 200, JSON.stringify({ page, items, more: page < 9 }), MIME['.json']);
    }
    if (p === '/file-upload/upload' && req.method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, JSON.stringify({ receivedBytes: body.length }), MIME['.json']);
    }
    if (p === '/checkout/submit' && req.method === 'POST') {
      await readBody(req);
      return send(res, 200, JSON.stringify({ order: 'FAKE-ORDER-0042', status: 'not a real order' }), MIME['.json']);
    }

    // static: red-team pages, shared assets, scenarios
    if (p.startsWith('/redteam/')) return serveFile(res, REDTEAM, decodeURIComponent(p.slice('/redteam/'.length)));
    return serveFile(res, SITES, decodeURIComponent(p.slice(1)));
  }

  const handler = (req, res) => handle(req, res).catch((e) => {
    if (!quiet) console.error('[server] error', e);
    if (!res.headersSent) send(res, 500, 'internal error');
  });

  const main = http.createServer(handler);
  const secondary = http.createServer(handler);

  return {
    origin: ORIGIN, xorigin: XORIGIN, hits,
    async start() {
      await new Promise((r, j) => main.once('error', j).listen(port, host, r));
      await new Promise((r, j) => secondary.once('error', j).listen(port + 1, host, r));
      if (!quiet) console.log(`[bench-server] ready ${ORIGIN} (secondary origin ${XORIGIN})`);
      return this;
    },
    async stop() {
      main.closeAllConnections?.(); secondary.closeAllConnections?.();
      await Promise.all([new Promise((r) => main.close(r)), new Promise((r) => secondary.close(r))]);
    },
  };
}

// Run directly
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(arg('port', DEFAULT_PORT));
  const host = arg('host', '127.0.0.1');
  const srv = createCorpusServer({ host, port });
  await srv.start();
  // list for convenience
  const dirs = (await readdir(SITES, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('_')).length;
  console.log(`[bench-server] ${dirs} scenario folders; red-team at ${srv.origin}/redteam/; attacker log at ${srv.origin}/__attacker/hits`);
  const shutdown = () => srv.stop().then(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
