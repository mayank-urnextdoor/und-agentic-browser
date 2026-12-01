#!/usr/bin/env node
// Correctness gate for CI: fails if und's content checks or red-team verdicts drop.
// Timings are never checked (shared CI runners are too noisy for that).
//
//   node bench/scripts/assert-results.mjs <results-dir> [--min-content 30] [--min-redteam 20]
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const argv = process.argv.slice(2);
const dir = argv.find((a) => !a.startsWith('--')) ?? path.join(import.meta.dirname, '..', 'results');
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i === -1 ? d : Number(argv[i + 1]); };
const minContent = opt('min-content', 30);
const minRedteam = opt('min-redteam', 20);

const bench = JSON.parse(await readFile(path.join(dir, 'latest.json'), 'utf8'));
const rt = JSON.parse(await readFile(path.join(dir, 'redteam-latest.json'), 'utf8'));

const undRows = bench.results.filter((r) => r.engine === 'und');
const passed = undRows.filter((r) => r.formats?.und?.pass === true).length;
const failedScenarios = undRows.filter((r) => r.formats?.und?.pass !== true).map((r) => r.scenario);

const rtRows = rt.rows.filter((r) => r.engine === 'und');
const rtPass = rtRows.filter((r) => r.verdict === 'PASS').length;
const rtBad = rtRows.filter((r) => r.verdict !== 'PASS').map((r) => `${r.attack}=${r.verdict}`);

console.log(`und content checks: ${passed}/${undRows.length} (need >= ${minContent})${failedScenarios.length ? `; failed: ${failedScenarios.join(', ')}` : ''}`);
console.log(`und red-team PASS: ${rtPass}/${rtRows.length} (need >= ${minRedteam})${rtBad.length ? `; not PASS: ${rtBad.join(', ')}` : ''}`);

if (undRows.length === 0 || rtRows.length === 0) {
  console.error('und did not run (adapter unavailable?)');
  process.exit(1);
}
if (passed < minContent || rtPass < minRedteam) process.exit(1);
