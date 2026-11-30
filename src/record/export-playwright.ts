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

const q = (s: string) => JSON.stringify(s);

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
      return `${root}.getByRole(${q(l.role)}${l.name ? `, { name: ${q(l.name)}, exact: true }` : ''})${l.nth ? `.nth(${l.nth})` : '.first()'}`;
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
      const amt = s.amount ?? 600;
      const d = s.direction ?? 'down';
      c(`await page.mouse.wheel(${d === 'left' ? -amt : d === 'right' ? amt : 0}, ${d === 'up' ? -amt : d === 'down' ? amt : 0});`);
      break;
    }
    case 'wait':
      if (s.text) c(`await expect(page.locator('body')).toContainText(${valueExpr(s.text)});`);
      else if (s.ms) c(`await page.waitForTimeout(${s.ms});`);
      break;
    case 'assert':
      c(`await expect(${frameRoot(s)}.locator('body')).toContainText(${valueExpr(s.text)});`);
      break;
    case 'assertUrl':
      c(`await expect(page).toHaveURL(new RegExp(${q(s.includes.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}));`);
      break;
    case 'handoff':
      c(`// Hand-off to a human: ${s.reason.replace(/\n/g, ' ')}`);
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
    `// Generated by und-agentic-browser from the flow ${q(flow.name)}.`,
    '// Variables: set UND_VAR_<NAME> in the environment. Secret variables have no default.',
    "import { test, expect } from '@playwright/test';",
    '',
    `const defaults: Record<string, string> = ${JSON.stringify(defaults, null, 2).replace(/\n/g, '\n')};`,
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
