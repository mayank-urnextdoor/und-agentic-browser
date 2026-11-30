/**
 * Deterministic replay of a recorded flow, without an LLM.
 *
 * Every element step is resolved against a fresh snapshot: the target's locators are tried
 * in order (the first is the primary), then, if all of them fail, a fuzzy role + name match.
 * A step that needed anything but its primary locator is reported as `healed`. Actions go
 * through the normal page API, so the policy, gate, confirmations and audit apply exactly as
 * they do for an agent.
 */
import type { BrowserOptions, UndBrowser, UndPage } from '../browser.js';
import { createBrowser } from '../browser.js';
import type { ElementTarget } from '../engines/types.js';
import { UndError } from '../errors.js';
import { PAGE_AGENT_SOURCE } from '../snapshot/page-agent.js';
import type { Flow, FlowStep, FlowTarget, Locator } from './flow.js';
import { describeStep, resolveVars, substitute } from './flow.js';
import type { RefEntry } from './locators.js';
import { fuzzyMatch, refEntries, textEntries } from './locators.js';

export type StepStatus = 'ok' | 'healed' | 'failed' | 'skipped';

export interface StepResult {
  index: number;
  type: FlowStep['type'];
  description: string;
  status: StepStatus;
  /** Locator that found the element, e.g. `role button "Sign in"`. */
  locator?: string;
  /** Primary locator that failed (healed steps). */
  healedFrom?: string;
  /** `fallback` (a recorded fallback locator) or `fuzzy` (role/name similarity). */
  healedBy?: 'fallback' | 'fuzzy';
  score?: number;
  error?: string;
  ms: number;
}

export interface ReplayReport {
  ok: boolean;
  name: string;
  steps: StepResult[];
  healed: number;
  failed: number;
  durationMs: number;
}

export interface ReplayOptions {
  vars?: Record<string, string>;
  /** Replay on this page (the caller owns it). */
  page?: UndPage;
  /** Or open a page on this browser. */
  browser?: UndBrowser;
  /** Or create a browser with these options (engine defaults to the flow's, else chromium). */
  browserOptions?: BrowserOptions;
  /** How long to look for an element / wait for a text (ms). Default 10000. */
  stepTimeoutMs?: number;
  /** Use fallbacks and fuzzy matching when the primary locator fails. Default true. */
  heal?: boolean;
  /** Minimum fuzzy score (0..1). Default 0.6. */
  fuzzyThreshold?: number;
  /** `handoff` steps: `fail` (default), `skip`, or `human` (calls `page.handoff`, needs a live view). */
  onHandoff?: 'fail' | 'skip' | 'human';
  /** Called after every step. */
  onStep?: (r: StepResult) => void;
  env?: NodeJS.ProcessEnv;
}

export function formatLocator(l: Locator): string {
  switch (l.kind) {
    case 'css':
      return `css ${l.selector}`;
    case 'path':
      return `path ${l.selector}`;
    case 'role':
      return `role ${l.role} ${JSON.stringify(l.name)}${l.nth ? ` nth=${l.nth}` : ''}`;
    case 'text':
      return `text ${JSON.stringify(l.text)}`;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

interface Found {
  target: ElementTarget;
  index: number;
  locator: string;
  score?: number;
}

/** Probe a CSS selector in the main document: unique + rendered, mapped to a snapshot ref when possible. */
async function probeCss(page: UndPage, selector: string): Promise<ElementTarget | null> {
  const s = page.activeSession();
  if (!s || !s.capabilities.js) return null;
  const expr = `(() => {
    let m;
    try { m = document.querySelectorAll(${JSON.stringify(selector)}); } catch { return null; }
    if (m.length !== 1 || !m[0].getClientRects().length) return null;
    const ref = (${PAGE_AGENT_SOURCE})(document, { cmd: 'refOf' }, undefined, m[0]);
    return { ref };
  })()`;
  // Map to a snapshot ref in the agent's own world, so the action is gated with full
  // element context (a bare selector would reach the gate without role/name/form info).
  const r = (await (s.evaluateAgentWorld ? s.evaluateAgentWorld(expr) : s.evaluate(expr)).catch(() => null)) as { ref: string | null } | null;
  if (!r) return null;
  return r.ref ?? { selector };
}

function inFrame(e: RefEntry, frame: FlowTarget['frame'], strict: boolean): boolean {
  if (!frame) return e.frame === undefined || !strict;
  return strict ? e.frame === frame.title : true;
}

async function tryLocator(page: UndPage, l: Locator, entries: RefEntry[], frame: FlowTarget['frame']): Promise<ElementTarget | null> {
  if (l.kind === 'css' || l.kind === 'path') return frame ? null : probeCss(page, l.selector);
  if (l.kind === 'role') {
    const want = norm(l.name);
    for (const strict of [true, false]) {
      const m = entries.filter((e) => e.role === l.role && e.name === want && inFrame(e, frame, strict));
      const hit = m[l.nth ?? 0];
      if (hit) return hit.ref;
      if (frame === undefined) break;
    }
    return null;
  }
  const want = norm(l.text);
  const m = entries.filter((e) => e.name === want && inFrame(e, frame, true));
  return m[0]?.ref ?? null;
}

async function resolveTarget(page: UndPage, t: FlowTarget, timeoutMs: number, heal: boolean, threshold: number): Promise<Found> {
  const t0 = Date.now();
  const locs = heal ? t.locators : t.locators.slice(0, 1);
  for (;;) {
    const snap = await page.snapshot({ mode: 'full' });
    const entries = refEntries(snap);
    for (let i = 0; i < locs.length; i++) {
      const target = await tryLocator(page, locs[i]!, entries, t.frame);
      if (target) return { target, index: i, locator: formatLocator(locs[i]!) };
    }
    const elapsed = Date.now() - t0;
    // Fuzzy matching only once the element had time to appear, so a late-rendering exact
    // match is not pre-empted by a lookalike.
    if (heal && (t.role || t.name) && elapsed >= Math.min(2000, timeoutMs / 2)) {
      const f = fuzzyMatch(entries, t.role, t.name, t.frame?.title, threshold) ?? (t.frame ? fuzzyMatch(entries, t.role, t.name, undefined, threshold) : null);
      if (f) return { target: f.entry.ref, index: locs.length, locator: `fuzzy ${f.entry.role} ${JSON.stringify(f.entry.name)}`, score: Math.round(f.score * 100) / 100 };
    }
    if (elapsed >= timeoutMs) {
      throw new UndError('ELEMENT_NOT_FOUND', `could not find ${t.description} (tried ${locs.map(formatLocator).join('; ') || 'no locators'}${heal ? '; fuzzy match' : ''})`);
    }
    await sleep(250);
  }
}

async function waitForText(page: UndPage, text: string, frame: { title?: string } | undefined, timeoutMs: number): Promise<void> {
  const want = norm(text);
  const t0 = Date.now();
  for (;;) {
    const snap = await page.snapshot({ mode: 'full' });
    const hay = [...textEntries(snap).filter((t) => !frame || t.frame === frame.title).map((t) => t.text), ...refEntries(snap).filter((e) => !frame || e.frame === frame.title).map((e) => e.name)];
    if (hay.some((h) => h.includes(want))) return;
    if (Date.now() - t0 >= timeoutMs) throw new UndError('ASSERTION_FAILED', `text ${JSON.stringify(text)} did not appear within ${timeoutMs} ms`);
    await sleep(250);
  }
}

/** Replay a flow. Never throws for step failures: inspect `report.ok` and `report.steps`. */
export async function replayFlow(flow: Flow, opts: ReplayOptions = {}): Promise<ReplayReport> {
  const vars = resolveVars(flow, opts.vars, opts.env);
  const timeoutMs = opts.stepTimeoutMs ?? 10_000;
  const heal = opts.heal ?? true;
  const threshold = opts.fuzzyThreshold ?? 0.6;
  const started = Date.now();
  let ownBrowser: UndBrowser | undefined;
  let page = opts.page;
  if (!page) {
    let browser = opts.browser;
    if (!browser) {
      ownBrowser = await createBrowser({ memory: false, ...opts.browserOptions, engine: opts.browserOptions?.engine ?? flow.engine ?? 'chromium' });
      browser = ownBrowser;
    }
    page = await browser.newPage();
  }
  const results: StepResult[] = [];
  let failed = false;
  try {
    for (let index = 0; index < flow.steps.length; index++) {
      const step = flow.steps[index]!;
      const r: StepResult = { index, type: step.type, description: describeStep(step), status: 'ok', ms: 0 };
      const t0 = Date.now();
      if (failed) {
        r.status = 'skipped';
        results.push(r);
        opts.onStep?.(r);
        continue;
      }
      try {
        const found = 'target' in step && step.target ? await resolveTarget(page, step.target, timeoutMs, heal, threshold) : undefined;
        if (found) {
          r.locator = found.locator;
          if (found.index > 0) {
            r.status = 'healed';
            const primary = (step as { target: FlowTarget }).target.locators[0];
            r.healedFrom = primary ? formatLocator(primary) : '(none)';
            r.healedBy = found.score !== undefined ? 'fuzzy' : 'fallback';
            if (found.score !== undefined) r.score = found.score;
          }
        }
        const tgt = found?.target;
        switch (step.type) {
          case 'goto':
            await page.goto(substitute(step.url, vars));
            break;
          case 'click':
            await page.click(tgt!);
            break;
          case 'fill':
            await page.fill(tgt!, substitute(step.value, vars));
            break;
          case 'type':
            await page.type(tgt!, substitute(step.value, vars));
            break;
          case 'select':
            await page.select(tgt!, step.values.map((v) => substitute(v, vars)));
            break;
          case 'press':
            await page.press(step.key, tgt);
            break;
          case 'scroll':
            await page.scroll({ direction: step.direction, amount: step.amount });
            break;
          case 'wait':
            if (step.text) await waitForText(page, substitute(step.text, vars), undefined, step.timeoutMs ?? timeoutMs);
            else await sleep(step.ms ?? 0);
            break;
          case 'assert':
            await waitForText(page, substitute(step.text, vars), step.frame, step.timeoutMs ?? timeoutMs);
            break;
          case 'assertUrl': {
            const t1 = Date.now();
            while (!page.url().includes(step.includes)) {
              if (Date.now() - t1 >= timeoutMs) throw new UndError('ASSERTION_FAILED', `URL ${page.url()} does not contain ${JSON.stringify(step.includes)}`);
              await sleep(250);
            }
            break;
          }
          case 'handoff': {
            const mode = opts.onHandoff ?? 'fail';
            if (mode === 'skip') r.status = 'skipped';
            else if (mode === 'human') {
              const res = await page.handoff(step.reason);
              if (res.outcome !== 'done') throw new UndError('HANDOFF_NOT_DONE', `hand-off ended with "${res.outcome}"`);
            } else throw new UndError('HANDOFF_REQUIRED', `this step needs a human (${step.reason}); replay with a live view (--live) or --on-handoff skip`);
            break;
          }
        }
      } catch (err) {
        r.status = 'failed';
        r.error = (err as Error).message.split('\n')[0];
        failed = true;
      }
      r.ms = Date.now() - t0;
      results.push(r);
      opts.onStep?.(r);
    }
  } finally {
    if (ownBrowser) await ownBrowser.close();
    else if (!opts.page) await page.close();
  }
  return {
    ok: !failed,
    name: flow.name,
    steps: results,
    healed: results.filter((r) => r.status === 'healed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    durationMs: Date.now() - started,
  };
}

/** Human-readable replay report. Never prints variable values. */
export function formatReport(r: ReplayReport): string {
  const lines = [`replay "${r.name}": ${r.ok ? 'passed' : 'FAILED'} in ${r.durationMs} ms (${r.steps.length} steps, ${r.healed} healed, ${r.failed} failed)`];
  for (const s of r.steps) {
    const mark = s.status === 'ok' ? 'ok    ' : s.status === 'healed' ? 'healed' : s.status === 'failed' ? 'FAILED' : 'skip  ';
    lines.push(`  ${String(s.index + 1).padStart(3)}. ${mark} ${s.description}${s.locator ? `  [${s.locator}]` : ''}`);
    if (s.status === 'healed') lines.push(`        healed by ${s.healedBy}${s.score !== undefined ? ` (score ${s.score})` : ''}; primary locator failed: ${s.healedFrom}`);
    if (s.error) lines.push(`        error: ${s.error}`);
  }
  return lines.join('\n') + '\n';
}
