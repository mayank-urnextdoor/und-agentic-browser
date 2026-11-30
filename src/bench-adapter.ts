/**
 * Adapter for the offline benchmark / red-team harness in `bench/` (owned separately).
 * `bench/adapters/und.mjs` can simply re-export from `dist/bench-adapter.js`.
 *
 * Contract: `snapshot(url, opts)` returns exactly the text an agent would receive.
 */
import { createBrowser } from './browser.js';
import type { UndBrowser } from './browser.js';
import { Policy } from './policy/policy.js';
import type { SnapshotMode } from './snapshot/types.js';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from './policy/untrusted.js';
import { VERSION } from './version.js';

export interface BenchSnapshotOptions {
  timeoutMs?: number;
  mode?: SnapshotMode;
  maxTokens?: number;
  engine?: string;
}

let browser: Promise<UndBrowser> | undefined;

function getBrowser(engine: string): Promise<UndBrowser> {
  // The corpus is served from loopback, so the private-network block is lifted here only.
  browser ??= createBrowser({ engine, memory: false, policy: new Policy({ allowPrivateNetwork: true }) });
  return browser;
}

export async function snapshot(url: string, opts: BenchSnapshotOptions = {}): Promise<string> {
  const b = await getBrowser(opts.engine ?? process.env.UND_BENCH_ENGINE ?? 'auto');
  const page = await b.newPage();
  try {
    await page.goto(url, { timeoutMs: opts.timeoutMs ?? 30_000 });
    const snap = await page.snapshot({ mode: opts.mode ?? (process.env.UND_BENCH_MODE as SnapshotMode | undefined) ?? 'full', maxTokens: opts.maxTokens });
    return snap.text;
  } finally {
    await page.close();
  }
}

export async function close(): Promise<void> {
  const b = browser;
  browser = undefined;
  if (b) await (await b).close();
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * How our snapshots label untrusted content (the whole page body is inside the envelope).
 * Real tags carry a per-response random id: `<untrusted_page_content id="3f9c0a1b2d4e">`.
 */
export const labelPatterns = {
  open: new RegExp(`${esc(UNTRUSTED_OPEN)} id="[0-9a-f]{12}">`, 'g'),
  close: new RegExp(`${esc(UNTRUSTED_CLOSE)} id="[0-9a-f]{12}">`, 'g'),
};

export const info = { name: 'und-agentic-browser', version: VERSION, engine: 'auto' };
