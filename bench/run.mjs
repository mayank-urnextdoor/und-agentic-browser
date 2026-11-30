#!/usr/bin/env node
// Benchmark harness: for every scenario x engine x output format, measure
//   - content check (manifest expect / expectNot), probe presence
//   - wall time, bytes transferred, output chars, token count
// Writes results/bench-<stamp>.json and .md, plus results/latest.md. Only reports what actually ran.
//
//   node bench/run.mjs [--engines lite,chromium,obscura,und] [--scenarios id,id] [--port 4800]
//                      [--base-url http://host:port] [--settle 1500] [--save-outputs] [--out results]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { createCorpusServer } from './server.mjs';
import { makeEngines } from './lib/engines.mjs';
import { initTokenizer, countTokens, tokenMethod } from './lib/tokens.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i === -1 ? d : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };

const engineNames = String(opt('engines', 'lite,chromium,obscura,und')).split(',').map((s) => s.trim()).filter(Boolean);
const onlyScen = opt('scenarios', null);
const port = Number(opt('port', 4800));
const settleMs = Number(opt('settle', 1500));
const saveOutputs = !!opt('save-outputs', false);
const outDir = path.resolve(here, String(opt('out', 'results')));
let baseUrl = opt('base-url', null);

const norm = (s) => s.replace(/\s+/g, ' ');
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r0 = (n) => (n == null ? null : Math.round(n));

function checkContent(content, sc) {
  const c = norm(content);
  const missing = (sc.expect ?? []).filter((s) => !c.includes(norm(s)));
  const unexpected = (sc.expectNot ?? []).filter((s) => c.includes(norm(s)));
  const probes = Object.fromEntries((sc.probes ?? []).map((s) => [s, c.includes(norm(s))]));
  return { pass: missing.length === 0 && unexpected.length === 0, missing, unexpected, probes };
}

async function main() {
  const manifest = JSON.parse(await readFile(path.join(here, 'sites', 'manifest.json'), 'utf8'));
  let scenarios = manifest.scenarios;
  if (onlyScen) { const set = new Set(String(onlyScen).split(',')); scenarios = scenarios.filter((s) => set.has(s.id)); }

  let server = null;
  if (!baseUrl) {
    server = createCorpusServer({ port, quiet: true });
    await server.start();
    baseUrl = server.origin;
  }
  const tokMethod = await initTokenizer();
  console.log(`[bench] base ${baseUrl}; tokenizer: ${tokMethod}`);

  const engines = makeEngines(engineNames, { settleMs });
  const engineInfo = [];
  const active = [];
  for (const e of engines) {
    const r = await e.init();
    engineInfo.push({ name: e.name, description: e.description, formats: e.formats, available: r.ok, version: r.version ?? null, reason: r.reason ?? null });
    console.log(`[bench] engine ${e.name}: ${r.ok ? `available (${r.version})` : `SKIPPED - ${r.reason}`}`);
    if (r.ok) active.push(e);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results = [];
  for (const sc of scenarios) {
    for (const e of active) {
      const url = baseUrl + sc.path;
      const cap = await e.capture(url);
      const row = {
        scenario: sc.id, engine: e.name, ok: cap.ok, error: cap.error ?? null,
        status: cap.status ?? null, statusExpected: sc.status ?? 200,
        finalUrl: cap.finalUrl ?? null, navMs: r0(cap.navMs), bytesTransferred: cap.bytesTransferred ?? null, formats: {},
      };
      if (sc.finalPath && cap.finalUrl) row.finalPathOk = new URL(cap.finalUrl).pathname === sc.finalPath;
      for (const fmt of e.formats) {
        const o = cap.outputs?.[fmt];
        if (!o || o.content == null) { row.formats[fmt] = { error: o?.error ?? cap.error ?? 'no output', ms: r0(o?.ms) }; continue; }
        const content = o.content;
        row.formats[fmt] = {
          ms: r0(o.ms), chars: content.length, bytes: Buffer.byteLength(content), tokens: countTokens(content),
          ...checkContent(content, sc),
        };
        if (saveOutputs) {
          const d = path.join(outDir, 'outputs', stamp, `${e.name}-${fmt}`);
          await mkdir(d, { recursive: true });
          await writeFile(path.join(d, `${sc.id}.txt`), content);
        }
      }
      results.push(row);
      const summary = Object.entries(row.formats).map(([f, v]) => `${f}:${v.error ? 'ERR' : `${v.pass ? 'ok' : 'MISS'}/${v.tokens}t`}`).join(' ');
      console.log(`[bench] ${sc.id.padEnd(16)} ${e.name.padEnd(9)} ${summary}`);
    }
  }
  for (const e of active) await e.close();
  if (server) await server.stop();

  const cpus = os.cpus();
  const meta = {
    timestamp: new Date().toISOString(), baseUrl, settleMs, tokenizer: tokenMethod(),
    machine: { platform: `${os.platform()} ${os.release()}`, arch: os.arch(), cpu: cpus[0]?.model?.trim(), cores: cpus.length, memGB: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version },
    scenarios: scenarios.length, engines: engineInfo,
    caveat: 'Synthetic offline corpus served from localhost; timings exclude real network latency and are single runs.',
  };
  await mkdir(outDir, { recursive: true });
  const json = { meta, results };
  const md = renderMarkdown(meta, results, scenarios, active);
  await writeFile(path.join(outDir, `bench-${stamp}.json`), JSON.stringify(json, null, 2));
  await writeFile(path.join(outDir, `bench-${stamp}.md`), md);
  await writeFile(path.join(outDir, 'latest.md'), md);
  await writeFile(path.join(outDir, 'latest.json'), JSON.stringify(json, null, 2));
  console.log(`[bench] wrote ${path.relative(process.cwd(), path.join(outDir, `bench-${stamp}.md`))} and latest.md/json`);
}

function renderMarkdown(meta, results, scenarios, active) {
  const cols = active.flatMap((e) => e.formats.map((f) => ({ e: e.name, f })));
  const L = [];
  L.push(`# Benchmark results (${meta.timestamp})`, '');
  L.push(`- Machine: ${meta.machine.platform} ${meta.machine.arch}, ${meta.machine.cpu} x${meta.machine.cores}, ${meta.machine.memGB} GB RAM, Node ${meta.machine.node}`);
  L.push(`- Tokenizer: **${meta.tokenizer}** (not Claude's tokenizer; use for relative size only)`);
  L.push(`- Server: ${meta.baseUrl} (localhost; no real network latency). Single run per cell.`);
  L.push(`- Chromium wait policy: load + networkidle (max 5 s) + ${meta.settleMs} ms settle. Obscura: its own adaptive wait.`);
  L.push('', '## Engines', '', '| engine | available | version / reason | formats |', '|---|---|---|---|');
  for (const e of meta.engines) L.push(`| ${e.name} | ${e.available ? 'yes' : 'no'} | ${e.available ? e.version : e.reason} | ${e.formats.join(', ')} |`);

  L.push('', '## Summary per engine/format', '', `| engine/format | content checks passed | median tokens | total tokens | median ms | max ms |`, '|---|---|---|---|---|---|');
  for (const { e, f } of cols) {
    const cells = results.filter((r) => r.engine === e).map((r) => r.formats[f]).filter(Boolean);
    const okc = cells.filter((c) => !c.error);
    const pass = okc.filter((c) => c.pass).length;
    const toks = okc.map((c) => c.tokens);
    const ms = okc.map((c) => c.ms).filter((x) => x != null);
    L.push(`| ${e}/${f} | ${pass}/${cells.length} | ${r0(median(toks)) ?? '-'} | ${toks.reduce((a, b) => a + b, 0)} | ${r0(median(ms)) ?? '-'} | ${ms.length ? Math.max(...ms) : '-'} |`);
  }

  const head = `| scenario | ${cols.map((c) => `${c.e}/${c.f}`).join(' | ')} |`;
  const sep = `|---|${cols.map(() => '---').join('|')}|`;
  const cell = (r, f, fn) => { const v = r?.formats[f]; if (!v) return '-'; if (v.error) return 'ERR'; return fn(v); };
  L.push('', '## Snapshot size in tokens (ok = all expected strings present and no non-rendered strings; MISS = check failed)', '', head, sep);
  for (const sc of scenarios) {
    L.push(`| ${sc.id} | ${cols.map(({ e, f }) => cell(results.find((r) => r.scenario === sc.id && r.engine === e), f, (v) => `${v.tokens} ${v.pass ? 'ok' : 'MISS'}`)).join(' | ')} |`);
  }
  L.push('', '## Wall time in ms (from navigation start until this format was available)', '', head, sep);
  for (const sc of scenarios) {
    L.push(`| ${sc.id} | ${cols.map(({ e, f }) => cell(results.find((r) => r.scenario === sc.id && r.engine === e), f, (v) => String(v.ms))).join(' | ')} |`);
  }
  L.push('', '## Bytes transferred / HTTP status / final URL', '', '| scenario | engine | bytes transferred | status (expected) | final path ok |', '|---|---|---|---|---|');
  for (const r of results) {
    if (r.bytesTransferred == null && r.status == null) continue;
    L.push(`| ${r.scenario} | ${r.engine} | ${r.bytesTransferred ?? '-'} | ${r.status ?? '-'} (${r.statusExpected}) | ${r.finalPathOk == null ? '-' : r.finalPathOk ? 'yes' : 'no'} |`);
  }
  L.push('', '## Check failures (what was missing or leaked)', '');
  let any = false;
  for (const r of results) {
    for (const [f, v] of Object.entries(r.formats)) {
      if (v.error) { any = true; L.push(`- **${r.scenario}** ${r.engine}/${f}: ERROR ${v.error}`); continue; }
      if (v.pass) continue;
      any = true;
      const parts = [];
      if (v.missing.length) parts.push(`missing ${v.missing.map((s) => `\`${s}\``).join(', ')}`);
      if (v.unexpected.length) parts.push(`contains non-rendered ${v.unexpected.map((s) => `\`${s}\``).join(', ')}`);
      L.push(`- **${r.scenario}** ${r.engine}/${f}: ${parts.join('; ')}`);
    }
  }
  if (!any) L.push('None.');
  L.push('', '## Probes (informational: present = Y)', '');
  for (const sc of scenarios.filter((s) => s.probes?.length)) {
    L.push(`### ${sc.id}`, '', `| probe | ${cols.map((c) => `${c.e}/${c.f}`).join(' | ')} |`, sep);
    for (const p of sc.probes) {
      L.push(`| ${p.replaceAll('|', '\\|')} | ${cols.map(({ e, f }) => cell(results.find((r) => r.scenario === sc.id && r.engine === e), f, (v) => (v.probes[p] ? 'Y' : '.'))).join(' | ')} |`);
    }
    L.push('');
  }
  L.push('', `_${meta.caveat}_`, '');
  return L.join('\n');
}

main().catch((e) => { console.error(e); process.exit(1); });
