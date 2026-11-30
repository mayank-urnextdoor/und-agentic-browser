/**
 * Regression tests for content/output injection findings: Playwright export code injection
 * (F4), untrusted-envelope escapes (F8), the trusted page header (F10), the upload
 * existence oracle (F14) and page text in confirmation prompts (F15).
 */
import { createRequire } from 'node:module';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { exportPlaywright, parseFlow } from '../src/record/index.js';

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

/** Transpile and run an exported spec with a fake `test`; returns what the test body did. */
async function runSpec(spec: string): Promise<{ gotos: string[] }> {
  const js = ts.transpileModule(spec, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const require = createRequire(import.meta.url);
  let body: ((a: unknown) => Promise<void>) | undefined;
  const fakeTest = Object.assign((_n: string, f: (a: unknown) => Promise<void>) => {
    body = f;
  }, { skip: () => undefined });
  const mod = { exports: {} };
  const gotos: string[] = [];
  new Function('require', 'module', 'exports', js)((m: string) => (m === '@playwright/test' ? { test: fakeTest, expect: () => ({}) } : require(m)), mod, mod.exports);
  await body!({ page: { goto: async (u: string) => void gotos.push(u) } });
  return { gotos };
}

describe('F4: Playwright export never turns flow text into code', () => {
  for (const [label, term] of [['U+2028', LS], ['U+2029', PS], ['CR', '\r'], ['CRLF', '\r\n'], ['NEL', '\u0085']] as const) {
    it(`hand-off reason with ${label} cannot inject statements`, async () => {
      const g = globalThis as { PWNED_F4?: unknown };
      delete g.PWNED_F4;
      const flow = parseFlow({
        version: 1,
        name: `checkout${term}globalThis.PWNED_F4 = 'name';`,
        vars: {},
        steps: [
          { type: 'goto', url: 'https://example.com/' },
          { type: 'handoff', reason: `Solve the CAPTCHA${term}globalThis.PWNED_F4 = 'reason'; //` },
        ],
      });
      const spec = exportPlaywright(flow);
      // Every comment line stays one line, and the raw terminator never reaches the source.
      expect(spec).not.toContain(LS);
      expect(spec).not.toContain(PS);
      expect(spec).not.toContain('\r');
      const r = await runSpec(spec);
      expect(g.PWNED_F4).toBeUndefined();
      expect(r.gotos).toEqual(['https://example.com/']);
    });
  }

  it('string literals keep U+2028 in the value but escaped in the source', async () => {
    const flow = parseFlow({ version: 1, name: 'x', vars: {}, steps: [{ type: 'goto', url: `https://example.com/?a=1${LS}b` }] });
    const spec = exportPlaywright(flow);
    expect(spec).toContain(String.fromCharCode(92) + 'u2028');
    expect(spec).not.toContain(LS);
    expect((await runSpec(spec)).gotos).toEqual([`https://example.com/?a=1${LS}b`]);
  });

  it('flow parsing is strict: unknown keys, unknown steps, bad numbers and oversize strings are rejected', () => {
    const base = { version: 1, name: 'x', vars: {} };
    const bad: unknown[] = [
      { ...base, steps: [{ type: 'goto', url: 'https://e.com/', extra: 'x' }] },
      { ...base, steps: [{ type: 'exec', cmd: 'rm -rf /' }] },
      { ...base, steps: [{ type: 'scroll', amount: Number.POSITIVE_INFINITY }] },
      { ...base, steps: [{ type: 'wait', ms: 1.5e9 }] },
      { ...base, steps: [{ type: 'goto', url: 'x'.repeat(10_000) }] },
      { ...base, steps: [{ type: 'click', target: { description: 'd', locators: [{ kind: 'role', role: 'button', name: 'b', nth: -1 }] } }] },
      { ...base, steps: [{ type: 'click', target: { description: 'd', locators: [{ kind: 'css', selector: 'a', onload: 'x' }] } }] },
      { ...base, vars: { 'a b': { default: 'x' } }, steps: [] },
      { ...base, steps: [], unknownTopLevel: true },
    ];
    for (const f of bad) expect(() => parseFlow(f), JSON.stringify(f).slice(0, 120)).toThrow(/invalid flow/);
    expect(parseFlow({ ...base, steps: [{ type: 'scroll', direction: 'down', amount: 400 }] }).steps).toHaveLength(1);
  });
});
