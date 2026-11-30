/**
 * Export a flow to a Playwright Test script (`@playwright/test`).
 *
 * Locators: role + name (`getByRole`) when recorded, otherwise the primary CSS locator, else
 * text. Elements inside iframes go through `frameLocator('iframe[title=...]')`. Variables are
 * read from `UND_VAR_<NAME>` environment variables, falling back to the recorded defaults;
 * secret variables have no default and fail fast when missing. Hand-off steps become a
 * `test.skip` guard unless `UND_HANDOFF_DONE=1` (a human has to do them).
 */
import type { Flow, FlowStep, FlowTarget, Locator } from './flow.js';
import { varsIn } from './flow.js';

/**
 * Every value in a flow is untrusted text (page labels, URLs, hand-off reasons). It only ever
 * reaches the generated code as a JSON string literal, with the JS line terminators U+2028 /
 * U+2029 escaped too (JSON.stringify leaves them raw; inside a `//` comment they would end it),
 * or as a comment passed through `comment()`, which removes every line terminator.
 */
export const q = (s: string): string => JSON.stringify(String(s)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/** Text for a `//` comment: no line terminators (\n, \r, U+2028, U+2029) or other control/format characters. */
export function comment(s: string): string {
  return String(s)
    .replace(/[\r\n\u2028\u2029\u0085]+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .slice(0, 300);
}

/** A finite number literal (flows are validated, but never trust it here either). */
const n = (x: number | undefined, fallback: number): string => String(Number.isFinite(x) ? Number(x) : fallback);

/** Roles Playwright's getByRole accepts (ARIA roles). Anything else falls back to CSS/text. */
const PW_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary',
  'contentinfo', 'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
  'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'marquee', 'math', 'meter', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation',
  'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox',
  'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer',
  'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
]);

function locatorExpr(root: string, l: Locator): string | null {
  switch (l.kind) {
    case 'role':
      if (!PW_ROLES.has(l.role)) return null;
      return `${root}.getByRole(${q(l.role)}${l.name ? `, { name: ${q(l.name)}, exact: true }` : ''})${l.nth ? `.nth(${n(l.nth, 0)})` : '.first()'}`;
    case 'css':
    case 'path':
      return `${root}.locator(${q(l.selector)})`;
    case 'text':
      return `${root}.getByText(${q(l.text)}, { exact: true }).first()`;
  }
}

function frameRoot(t: { frame?: { title?: string } }): string {
  return t.frame?.title ? `page.frameLocator(${q(`iframe[title=${JSON.stringify(t.frame.title)}]`)})` : 'page';
}

function targetExpr(t: FlowTarget): string {
  const root = frameRoot(t);
  const role = t.locators.find((l) => l.kind === 'role');
  const order = role ? [role, ...t.locators.filter((l) => l !== role)] : t.locators;
  for (const l of order) {
    const e = locatorExpr(root, l);
    if (e) return e;
  }
  throw new Error(`no exportable locator for ${t.description}`);
}

function valueExpr(s: string): string {
  if (!varsIn(s).length) return q(s);
  const parts = s.split(/(\{\{\s*[A-Za-z_]\w*\s*\}\})/).filter((p) => p !== '');
  return parts.map((p) => {
    const m = /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(p);
    return m ? `v(${q(m[1]!)})` : q(p);
  }).join(' + ');
}

function stepLines(s: FlowStep, indent: string): string[] {
  const out: string[] = [];
  const c = (line: string) => out.push(indent + line);
  switch (s.type) {
    case 'goto':
      c(`await page.goto(${valueExpr(s.url)});`);
      break;
    case 'click':
      c(`await ${targetExpr(s.target)}.click();`);
      break;
    case 'fill':
      c(`await ${targetExpr(s.target)}.fill(${valueExpr(s.value)});`);
      break;
    case 'type':
      c(`await ${targetExpr(s.target)}.pressSequentially(${valueExpr(s.value)});`);
      break;
    case 'select':
      c(`await ${targetExpr(s.target)}.selectOption([${s.values.map(valueExpr).join(', ')}].map((label) => ({ label })));`);
      break;
    case 'press':
      c(s.target ? `await ${targetExpr(s.target)}.press(${q(s.key)});` : `await page.keyboard.press(${q(s.key)});`);
      break;
    case 'scroll': {
      const amt = Number(n(s.amount, 600));
      const d = s.direction ?? 'down';
      c(`await page.mouse.wheel(${d === 'left' ? -amt : d === 'right' ? amt : 0}, ${d === 'up' ? -amt : d === 'down' ? amt : 0});`);
      break;
    }
    case 'wait':
      if (s.text) c(`await expect(page.locator('body')).toContainText(${valueExpr(s.text)});`);
      else if (s.ms) c(`await page.waitForTimeout(${n(s.ms, 0)});`);
      break;
    case 'assert':
      c(`await expect(${frameRoot(s)}.locator('body')).toContainText(${valueExpr(s.text)});`);
      break;
    case 'assertUrl':
      c(`await expect(page).toHaveURL(new RegExp(${q(s.includes.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}));`);
      break;
    case 'handoff':
      c(`// Hand-off to a human: ${comment(s.reason)}`);
      c(`test.skip(process.env.UND_HANDOFF_DONE !== '1', ${q(`needs a human: ${s.reason}`)});`);
      break;
  }
  return out;
}

export interface PlaywrightExportOptions {
  /** Test title. Default: the flow name. */
  title?: string;
}

/** Generate a Playwright Test spec (TypeScript) for a flow. */
export function exportPlaywright(flow: Flow, opts: PlaywrightExportOptions = {}): string {
  const usedVars = new Set<string>();
  for (const s of flow.steps) {
    if (s.type === 'goto') varsIn(s.url).forEach((v) => usedVars.add(v));
    if (s.type === 'fill' || s.type === 'type') varsIn(s.value).forEach((v) => usedVars.add(v));
    if (s.type === 'select') s.values.forEach((x) => varsIn(x).forEach((v) => usedVars.add(v)));
    if (s.type === 'assert' || (s.type === 'wait' && s.text)) varsIn((s as { text: string }).text).forEach((v) => usedVars.add(v));
  }
  const defaults = Object.fromEntries(
    [...usedVars].filter((n) => !flow.vars[n]?.secret && flow.vars[n]?.default !== undefined).map((n) => [n, flow.vars[n]!.default!]),
  );
  const lines = [
    `// Generated by und-agentic-browser from the flow ${comment(q(flow.name))}.`,
    '// Variables: set UND_VAR_<NAME> in the environment. Secret variables have no default.',
    "import { test, expect } from '@playwright/test';",
    '',
    `const defaults: Record<string, string> = ${JSON.stringify(defaults, null, 2).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')};`,
    '',
    'function v(name: string): string {',
    '  const value = process.env[`UND_VAR_${name.toUpperCase()}`] ?? defaults[name];',
    '  if (value === undefined) throw new Error(`missing variable ${name}: set UND_VAR_${name.toUpperCase()}`);',
    '  return value;',
    '}',
    '',
    `test(${q(opts.title ?? flow.name)}, async ({ page }) => {`,
  ];
  for (const s of flow.steps) lines.push(...stepLines(s, '  '));
  lines.push('});', '');
  return lines.join('\n');
}
