#!/usr/bin/env node
// Routing measurement for docs/engines.md: each configuration runs N passes over the 30 bench
// scenarios in one browser (warm processes). Time = page.goto + full snapshot. A pass means
// every manifest `expect` string is present and no `expectNot` string is (same check as run.mjs).
//
//   npm run build
//   node bench/scripts/routing.mjs [--port 4900] [--passes 3] [--configs lite,obscura,chromium,before,after] [--out file.json]
//
// Configurations:
//   lite | obscura | lightpanda | chromium   engine forced, no router memory
//   before   auto with the fast engines disabled (lite -> chromium), no memory
//   after    auto with every available engine and per-route memory (fresh memory file)
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { createCorpusServer } from '../server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i === -1 ? d : argv[i + 1]; };
const port = Number(opt('port', 4900));
const passes = Number(opt('passes', 3));
const configs = String(opt('configs', 'lite,obscura,chromium,before,after')).split(',');
const outFile = opt('out', null);

const { createBrowser, Policy } = await import(pathToFileURL(path.join(root, 'dist', 'index.js')).href);
const manifest = JSON.parse(await readFile(path.join(here, '..', 'sites', 'manifest.json'), 'utf8'));
const norm = (s) => s.replace(/\s+/g, ' ');
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const server = createCorpusServer({ port, quiet: true });
await server.start();
const base = server.origin;
const memDir = await mkdtemp(path.join(os.tmpdir(), 'und-routing-'));

function browserOptions(name) {
  const policy = new Policy({ allowPrivateNetwork: true });
  if (name === 'before') return { engine: 'auto', memory: false, disableEngines: ['obscura', 'lightpanda'], policy };
  if (name === 'after') return { engine: 'auto', memory: path.join(memDir, 'router-memory.json'), policy };
  return { engine: name, memory: false, policy };
}

const report = { timestamp: new Date().toISOString(), machine: { platform: `${process.platform} ${os.release()}`, cpu: os.cpus()[0]?.model, node: process.version }, passes, configs: {} };
for (const name of configs) {
  let browser;
  try {
    browser = await createBrowser(browserOptions(name));
  } catch (e) {
    console.log(`${name}: skipped (${e.message})`);
    continue;
  }
  const cfg = { passes: [], scenarios: {} };
  try {
    for (let p = 0; p < passes; p++) {
      const times = [];
      let ok = 0;
      const servedBy = {};
      for (const sc of manifest.scenarios) {
        const page = await browser.newPage();
        const t0 = performance.now();
        let pass = false;
        let engine = 'error';
        try {
          await page.goto(base + sc.path, { timeoutMs: 30_000 });
          const snap = await page.snapshot({ mode: 'full' });
          const c = norm(snap.text);
          pass = (sc.expect ?? []).every((s) => c.includes(norm(s))) && !(sc.expectNot ?? []).some((s) => c.includes(norm(s)));
          engine = page.lastDecision?.engine ?? snap.engine;
        } catch (e) {
          engine = `error: ${e.code ?? e.message}`;
        } finally {
          await page.close().catch(() => {});
        }
        const ms = Math.round(performance.now() - t0);
        times.push(ms);
        if (pass) ok++;
        servedBy[engine] = (servedBy[engine] ?? 0) + 1;
        (cfg.scenarios[sc.id] ??= []).push({ ms, pass, engine });
      }
      const total = times.reduce((a, b) => a + b, 0);
      cfg.passes.push({ ok, median: median(times), total, servedBy });
      console.log(`${name} pass ${p}: ${ok}/${manifest.scenarios.length} ok, median ${median(times)} ms, total ${total} ms, served by ${JSON.stringify(servedBy)}`);
    }
    cfg.routerStats = browser.router?.stats?.() ?? null;
  } finally {
    await browser.close();
  }
  report.configs[name] = cfg;
}
await server.stop();
if (outFile) await writeFile(outFile, JSON.stringify(report, null, 2));
process.exit(0);
